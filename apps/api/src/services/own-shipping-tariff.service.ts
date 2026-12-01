/**
 * The seller's own shipping tariff (A project PR-6a): a store's desi -> VAT-excluded
 * price table, kept for a store on OWN_CONTRACT.
 *
 * The table is versioned and append-only. Every change (upload, clear, rename) writes
 * a new version with a full copy of its rows; nothing is updated in place, so a later
 * pricing step can always rebuild which rows were in force at an instant. The current
 * version is the store's highest `version` number (all versions are effective at
 * creation); the reader is `loadCurrentOwnShippingTariff` in `@pazarsync/profit`,
 * shared with the order-less engine contexts.
 *
 * Every writer runs in its own transaction:
 *   1. lock the store row `FOR NO KEY UPDATE`, filtered by organization and store (no
 *      row: `NotFoundError`). Not `FOR UPDATE`: an order insert takes `FOR KEY SHARE`
 *      on its store for the foreign key check, which `FOR UPDATE` would block;
 *      `FOR NO KEY UPDATE` still serializes two writers of the same store.
 *   2. read the current version under the lock (number, title, rows), so a rename
 *      copies the rows a concurrent upload committed, never the ones it replaced;
 *   3. insert the version numbered current + 1 (1 when none); `effective_from` is
 *      left to the database (the transaction's start instant), never passed;
 *   4. insert its rows, the tenant columns copied from the inserted version.
 * Clear is a version with no rows, rename a version copying the current rows under the
 * new title; each is a no-op when it would change nothing.
 *
 * The input rows are already validated (T4 parses the Excel file). Money stays
 * `Prisma.Decimal`; nothing here converts a price to a JavaScript number.
 */

import { mapPrismaError } from '@pazarsync/sync-core';

import type { Prisma, PrismaClient } from '@pazarsync/db';
import { loadCurrentOwnShippingTariff, type CurrentOwnShippingTariff } from '@pazarsync/profit';

import { NotFoundError } from '../lib/errors';

export interface OwnTariffScope {
  readonly organizationId: string;
  readonly storeId: string;
}

export interface OwnTariffRowInput {
  readonly desi: number;
  readonly priceNet: Prisma.Decimal;
}

/** The new version a writer appends: its title, its rows and who wrote it. */
interface OwnTariffVersionDraft {
  readonly title: string | null;
  readonly rows: ReadonlyArray<OwnTariffRowInput>;
  readonly userId: string;
}

/** The store's current own tariff (version and rows), scoped to organization and store. */
export async function getCurrentOwnTariff(
  db: Prisma.TransactionClient,
  scope: OwnTariffScope,
): Promise<CurrentOwnShippingTariff> {
  return loadCurrentOwnShippingTariff(db, scope);
}

/**
 * Locks the store row `FOR NO KEY UPDATE` for the rest of the transaction, or throws
 * `NotFoundError` when the organization has no such store.
 */
async function lockStoreRow(tx: Prisma.TransactionClient, scope: OwnTariffScope): Promise<void> {
  const locked = await tx.$queryRaw<unknown[]>`
    SELECT id FROM stores
     WHERE id = ${scope.storeId}::uuid
       AND organization_id = ${scope.organizationId}::uuid
     FOR NO KEY UPDATE`;
  if (locked.length === 0) {
    throw new NotFoundError('Store', scope.storeId);
  }
}

/**
 * Appends the version after `current` with the draft's title and rows, then reads the
 * store's current tariff back (the new version). Runs under the store row lock.
 */
async function appendVersion(
  tx: Prisma.TransactionClient,
  scope: OwnTariffScope,
  current: CurrentOwnShippingTariff,
  draft: OwnTariffVersionDraft,
): Promise<CurrentOwnShippingTariff> {
  const created = await tx.ownShippingTariffVersion.create({
    data: {
      organizationId: scope.organizationId,
      storeId: scope.storeId,
      version: (current.version?.version ?? 0) + 1,
      title: draft.title,
      createdBy: draft.userId,
    },
    select: { id: true, organizationId: true, storeId: true },
  });
  if (draft.rows.length > 0) {
    await tx.ownShippingTariffRow.createMany({
      data: draft.rows.map((row) => ({
        organizationId: created.organizationId,
        storeId: created.storeId,
        versionId: created.id,
        desi: row.desi,
        priceNet: row.priceNet,
      })),
    });
  }
  return loadCurrentOwnShippingTariff(tx, scope);
}

/**
 * Runs `work` in one transaction after locking the store row and reading the current
 * tariff under the lock. Prisma errors are mapped to domain errors.
 */
async function withLockedCurrent<T>(
  db: PrismaClient,
  scope: OwnTariffScope,
  work: (tx: Prisma.TransactionClient, current: CurrentOwnShippingTariff) => Promise<T>,
): Promise<T> {
  try {
    return await db.$transaction(async (tx) => {
      await lockStoreRow(tx, scope);
      const current = await loadCurrentOwnShippingTariff(tx, scope);
      return work(tx, current);
    });
  } catch (err) {
    mapPrismaError(err);
  }
}

/**
 * Replaces the store's own tariff: a new version holding exactly `rows` under `title`.
 * Returns the new current tariff.
 */
export async function replaceOwnTariff(
  db: PrismaClient,
  input: OwnTariffScope & {
    readonly userId: string;
    readonly title: string | null;
    readonly rows: ReadonlyArray<OwnTariffRowInput>;
  },
): Promise<CurrentOwnShippingTariff> {
  const scope = { organizationId: input.organizationId, storeId: input.storeId };
  return withLockedCurrent(db, scope, (tx, current) =>
    appendVersion(tx, scope, current, {
      title: input.title,
      rows: input.rows,
      userId: input.userId,
    }),
  );
}

/**
 * Clears the store's own tariff: a new version with no rows that keeps the current
 * title. Returns the new current tariff, or null (nothing written) when the store has
 * no version or its current version is already empty.
 */
export async function clearOwnTariff(
  db: PrismaClient,
  input: OwnTariffScope & { readonly userId: string },
): Promise<CurrentOwnShippingTariff | null> {
  const scope = { organizationId: input.organizationId, storeId: input.storeId };
  return withLockedCurrent(db, scope, async (tx, current) => {
    if (current.version === null || current.rows.length === 0) {
      return null;
    }
    return appendVersion(tx, scope, current, {
      title: current.version.title,
      rows: [],
      userId: input.userId,
    });
  });
}

/**
 * Renames the store's own tariff: a new version copying the current rows under
 * `title`; with no version yet, an empty version carrying the title. Writes nothing
 * when the title is the current one (with no version, when it is null). Returns the
 * current tariff after the call.
 */
export async function renameOwnTariff(
  db: PrismaClient,
  input: OwnTariffScope & { readonly userId: string; readonly title: string | null },
): Promise<CurrentOwnShippingTariff> {
  const scope = { organizationId: input.organizationId, storeId: input.storeId };
  return withLockedCurrent(db, scope, async (tx, current) => {
    const currentTitle = current.version?.title ?? null;
    if (input.title === currentTitle) {
      return current;
    }
    return appendVersion(tx, scope, current, {
      title: input.title,
      rows: current.rows.map((row) => ({ desi: row.desi, priceNet: row.priceNet })),
      userId: input.userId,
    });
  });
}
