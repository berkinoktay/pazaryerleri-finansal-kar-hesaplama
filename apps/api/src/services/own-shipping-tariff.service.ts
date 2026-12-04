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
 * Every writer runs in its own transaction (`IMPORT_TX_OPTIONS`, like the workbook imports):
 *   1. lock the store row `FOR NO KEY UPDATE`, filtered by organization and store (no
 *      row: `NotFoundError`). Not `FOR UPDATE`: an order insert takes `FOR KEY SHARE`
 *      on its store for the foreign key check, which `FOR UPDATE` would block;
 *      `FOR NO KEY UPDATE` still serializes two writers of the same store. The wait is
 *      bounded on the server (`lock_timeout`, `STORE_QUOTA_LOCK_TIMEOUT_MS` by default);
 *      past it the writer answers the retryable 503 IMPORT_BUSY;
 *   2. read the current version under the lock (number, title, rows), so a rename
 *      copies the rows a concurrent upload committed, never the ones it replaced;
 *   3. insert the version numbered current + 1 (1 when none); `effective_from` is
 *      left to the database (the transaction's start instant), never passed;
 *   4. insert its rows, the tenant columns copied from the inserted version;
 *   5. enqueue the store's seller-agreement orders the version can move
 *      (`enqueueOwnTariffAffectedOrders`, PR-6b D8), from the version's database-written
 *      `effective_from`. A rename moves no price but is enqueued too: an order's shipping
 *      line records the version that priced it. Its queue row lock waits are bounded by
 *      the same `lock_timeout` as step 1.
 * Clear is a version with no rows, rename a version copying the current rows under the
 * new title; each is a no-op when it would change nothing (no version, nothing queued).
 * A replace given `KEEP_CURRENT_TITLE` copies the title of the version read under the lock.
 * A failed transaction goes through `mapLockConflictTransactionError`: a lock wait past
 * its bound (55P03), a deadlock (40P01), a transaction or pool timeout are a retryable 503
 * IMPORT_BUSY, every other Prisma error is mapped by `mapPrismaError`, and a domain error
 * passes through untouched.
 *
 * The input rows are already validated (T4 parses the Excel file). Money stays
 * `Prisma.Decimal`; nothing here converts a price to a JavaScript number.
 */

import { Decimal } from 'decimal.js';

import type { Platform, Prisma, PrismaClient } from '@pazarsync/db';
import { OrderFeeType } from '@pazarsync/db/enums';
import {
  enqueueOwnTariffAffectedOrders,
  findFeeDefinition,
  grossFromNet,
  loadCurrentOwnShippingTariff,
  type CurrentOwnShippingTariff,
} from '@pazarsync/profit';
import { syncLog } from '@pazarsync/sync-core';

import {
  IMPORT_BUSY_RETRY_AFTER_SECONDS,
  IMPORT_TX_OPTIONS,
  STORE_QUOTA_LOCK_TIMEOUT_MS,
} from '../config/workbook-limits';
import { ImportBusyError, NotFoundError } from '../lib/errors';
import { mapLockConflictTransactionError } from '../lib/map-transaction-error';
import { LOCK_NOT_AVAILABLE_SQLSTATE, postgresSqlState } from '../lib/postgres-sql-state';
import type { OwnShippingTariffResponse } from '../validators/shipping-config.validator';

export interface OwnTariffScope {
  readonly organizationId: string;
  readonly storeId: string;
}

export interface OwnTariffRowInput {
  readonly desi: number;
  readonly priceNet: Prisma.Decimal;
}

/**
 * The title a replace gives its version when the caller sent none: the current
 * version's title, read under the store row lock (null when the store has no version).
 */
export const KEEP_CURRENT_TITLE: unique symbol = Symbol('keep-current-title');

/** A replace's title: the text to store, null to clear it, or `KEEP_CURRENT_TITLE`. */
export type OwnTariffReplaceTitle = string | null | typeof KEEP_CURRENT_TITLE;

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
 *
 * The wait is bounded on the server, like the workbook import's store quota lock
 * (`acquireStoreQuotaLock`): `lock_timeout` is `lockTimeoutMs` for the lock statement only
 * (`set_config(..., true)`, local to the transaction), then back to its default, so the
 * writes that follow keep their own lock waits. Prisma's transaction timeout could not bound
 * it: it cancels no statement already running, so a waiter would hold its pooled connection
 * until the holder ended. A wait past the bound answers the retryable 503 `IMPORT_BUSY`.
 */
async function lockStoreRow(
  tx: Prisma.TransactionClient,
  scope: OwnTariffScope,
  lockTimeoutMs: number,
): Promise<void> {
  // A unitless lock_timeout is milliseconds.
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${String(lockTimeoutMs)}, true)`;
  let locked: unknown[];
  try {
    locked = await tx.$queryRaw<unknown[]>`
      SELECT id FROM stores
       WHERE id = ${scope.storeId}::uuid
         AND organization_id = ${scope.organizationId}::uuid
       FOR NO KEY UPDATE`;
  } catch (err) {
    if (postgresSqlState(err) !== LOCK_NOT_AVAILABLE_SQLSTATE) throw err;
    syncLog.warn('own-shipping-tariff.store-lock-timeout', { lockTimeoutMs });
    throw new ImportBusyError(IMPORT_BUSY_RETRY_AFTER_SECONDS);
  }
  await tx.$executeRaw`SET LOCAL lock_timeout TO DEFAULT`;
  if (locked.length === 0) {
    throw new NotFoundError('Store', scope.storeId);
  }
}

/**
 * Appends the version after `current` with the draft's title and rows, enqueues the
 * orders it can move, then reads the store's current tariff back (the new version).
 * Runs under the store row lock.
 *
 * The enqueue upserts queue rows another producer may hold (a settlement batch, a claims
 * sync, the drain), and it runs while this transaction holds the store row lock, so its
 * lock waits are bounded like the store row lock's: `lock_timeout` is `lockTimeoutMs` for
 * that statement only, then back to its default. Not reset in a `finally`: a statement
 * that fails aborts the transaction, and a reset after it would replace its SQLSTATE.
 * The wait past the bound (55P03), or a deadlock with a producer that locks the same
 * rows in another order (40P01), is mapped by `withLockedCurrent`.
 */
async function appendVersion(
  tx: Prisma.TransactionClient,
  scope: OwnTariffScope,
  current: CurrentOwnShippingTariff,
  draft: OwnTariffVersionDraft,
  lockTimeoutMs: number,
): Promise<CurrentOwnShippingTariff> {
  const version = await tx.ownShippingTariffVersion.create({
    data: {
      organizationId: scope.organizationId,
      storeId: scope.storeId,
      version: (current.version?.version ?? 0) + 1,
      title: draft.title,
      createdBy: draft.userId,
    },
    select: { id: true, organizationId: true, storeId: true, effectiveFrom: true },
  });
  if (draft.rows.length > 0) {
    await tx.ownShippingTariffRow.createMany({
      data: draft.rows.map((row) => ({
        organizationId: version.organizationId,
        storeId: version.storeId,
        versionId: version.id,
        desi: row.desi,
        priceNet: row.priceNet,
      })),
    });
  }
  // A unitless lock_timeout is milliseconds.
  await tx.$executeRaw`SELECT set_config('lock_timeout', ${String(lockTimeoutMs)}, true)`;
  // The database-written start of the version, so a write that began before midnight
  // still reaches yesterday's orders (PR-6b D8).
  await enqueueOwnTariffAffectedOrders(tx, { ...scope, effectiveFrom: version.effectiveFrom });
  await tx.$executeRaw`SET LOCAL lock_timeout TO DEFAULT`;
  return loadCurrentOwnShippingTariff(tx, scope);
}

/**
 * Runs `work` in one transaction (`IMPORT_TX_OPTIONS`) after locking the store row (a wait
 * bounded by `lockTimeoutMs`) and reading the current tariff under the lock. A failure goes
 * through `mapLockConflictTransactionError`: a queue row lock wait past its bound (55P03), a
 * deadlock (40P01), a transaction or pool timeout are a 503 IMPORT_BUSY, other Prisma
 * errors are mapped to domain errors, and a domain error (the store row lock wait's
 * `ImportBusyError`, a `NotFoundError`) passes through untouched.
 */
async function withLockedCurrent<T>(
  db: PrismaClient,
  scope: OwnTariffScope,
  lockTimeoutMs: number,
  work: (tx: Prisma.TransactionClient, current: CurrentOwnShippingTariff) => Promise<T>,
): Promise<T> {
  try {
    return await db.$transaction(async (tx) => {
      await lockStoreRow(tx, scope, lockTimeoutMs);
      const current = await loadCurrentOwnShippingTariff(tx, scope);
      return work(tx, current);
    }, IMPORT_TX_OPTIONS);
  } catch (err) {
    mapLockConflictTransactionError(err);
  }
}

/**
 * Replaces the store's own tariff: a new version holding exactly `rows` under `title`
 * (`KEEP_CURRENT_TITLE`: the current version's title, null when there is none).
 * Returns the new current tariff. `lockTimeoutMs` bounds the store row lock wait and the
 * enqueue's queue row lock waits.
 */
export async function replaceOwnTariff(
  db: PrismaClient,
  input: OwnTariffScope & {
    readonly userId: string;
    readonly title: OwnTariffReplaceTitle;
    readonly rows: ReadonlyArray<OwnTariffRowInput>;
  },
  lockTimeoutMs: number = STORE_QUOTA_LOCK_TIMEOUT_MS,
): Promise<CurrentOwnShippingTariff> {
  const scope = { organizationId: input.organizationId, storeId: input.storeId };
  return withLockedCurrent(db, scope, lockTimeoutMs, (tx, current) =>
    appendVersion(
      tx,
      scope,
      current,
      {
        title: input.title === KEEP_CURRENT_TITLE ? (current.version?.title ?? null) : input.title,
        rows: input.rows,
        userId: input.userId,
      },
      lockTimeoutMs,
    ),
  );
}

/**
 * Clears the store's own tariff: a new version with no rows that keeps the current
 * title. Returns the new current tariff, or null (nothing written) when the store has
 * no version or its current version is already empty. `lockTimeoutMs` bounds the store
 * row lock wait and the enqueue's queue row lock waits.
 */
export async function clearOwnTariff(
  db: PrismaClient,
  input: OwnTariffScope & { readonly userId: string },
  lockTimeoutMs: number = STORE_QUOTA_LOCK_TIMEOUT_MS,
): Promise<CurrentOwnShippingTariff | null> {
  const scope = { organizationId: input.organizationId, storeId: input.storeId };
  return withLockedCurrent(db, scope, lockTimeoutMs, async (tx, current) => {
    if (current.version === null || current.rows.length === 0) {
      return null;
    }
    return appendVersion(
      tx,
      scope,
      current,
      { title: current.version.title, rows: [], userId: input.userId },
      lockTimeoutMs,
    );
  });
}

/**
 * Renames the store's own tariff: a new version copying the current rows under
 * `title`; with no version yet, an empty version carrying the title. Writes nothing
 * when the title is the current one (with no version, when it is null). Returns the
 * current tariff after the call. `lockTimeoutMs` bounds the store row lock wait and the
 * enqueue's queue row lock waits.
 */
export async function renameOwnTariff(
  db: PrismaClient,
  input: OwnTariffScope & { readonly userId: string; readonly title: string | null },
  lockTimeoutMs: number = STORE_QUOTA_LOCK_TIMEOUT_MS,
): Promise<CurrentOwnShippingTariff> {
  const scope = { organizationId: input.organizationId, storeId: input.storeId };
  return withLockedCurrent(db, scope, lockTimeoutMs, async (tx, current) => {
    const currentTitle = current.version?.title ?? null;
    if (input.title === currentTitle) {
      return current;
    }
    return appendVersion(
      tx,
      scope,
      current,
      {
        title: input.title,
        rows: current.rows.map((row) => ({ desi: row.desi, priceNet: row.priceNet })),
        userId: input.userId,
      },
      lockTimeoutMs,
    );
  });
}

/** A title as stored: the trimmed text, or null when it is absent or empty. */
export function ownTariffTitle(title: string | null | undefined): string | null {
  const trimmed = title?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

/**
 * The VAT rate (percent) of the SHIPPING fee definition in force at `at` for the
 * platform (a marketplace-specific or an `ALL` definition), or null when none is.
 */
async function shippingVatRatePct(
  db: Prisma.TransactionClient,
  platform: Platform,
  at: Date,
): Promise<Decimal | null> {
  const definition = await findFeeDefinition(db, {
    platform,
    feeType: OrderFeeType.SHIPPING,
    at,
  });
  return definition === null ? null : new Decimal(definition.defaultVatRate.toString());
}

/**
 * The wire shape of a store's own tariff: its current version, the SHIPPING VAT rate in
 * force at `at` for the store's platform, and each row's VAT-excluded price with its
 * VAT-included price at that rate (both null when no rate is in force). Amounts are
 * decimal strings; the gross comes from the profit engine's one net-to-gross helper.
 */
export async function presentOwnTariff(
  db: Prisma.TransactionClient,
  input: {
    readonly platform: Platform;
    readonly current: CurrentOwnShippingTariff;
    readonly at: Date;
  },
): Promise<OwnShippingTariffResponse> {
  const vatRatePct = await shippingVatRatePct(db, input.platform, input.at);
  const { version, rows } = input.current;
  return {
    version:
      version === null
        ? null
        : {
            id: version.id,
            version: version.version,
            title: version.title,
            effectiveFrom: version.effectiveFrom.toISOString(),
            createdAt: version.createdAt.toISOString(),
          },
    vatRate: vatRatePct === null ? null : vatRatePct.toString(),
    rows: rows.map((row) => ({
      desi: row.desi,
      priceNet: row.priceNet.toString(),
      priceGross:
        vatRatePct === null
          ? null
          : grossFromNet(new Decimal(row.priceNet.toString()), vatRatePct).toString(),
    })),
  };
}
