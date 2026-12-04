/**
 * Integration tests for the seller's own shipping tariff writers (A project PR-6a, T3).
 *
 * Every write appends a version: the store row is locked `FOR NO KEY UPDATE`, the
 * version number is the store's highest + 1 (1 when none), the version and then its
 * rows are inserted, all in one transaction. Clear is a version with no rows, rename a
 * version that copies the current rows under the new title; both are no-ops when they
 * would change nothing.
 *
 * Requires: `supabase start` + `pnpm db:test-setup` before running.
 */

import { randomUUID } from 'node:crypto';

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma, Prisma } from '@pazarsync/db';
import { ProfitIssueCode, ProfitRecomputeReason, ProfitStatus } from '@pazarsync/db/enums';
import { syncLog } from '@pazarsync/sync-core';

import { ImportBusyError, NotFoundError } from '@/lib/errors';
import {
  clearOwnTariff,
  getCurrentOwnTariff,
  renameOwnTariff,
  replaceOwnTariff,
} from '@/services/own-shipping-tariff.service';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  createOrder,
  createOrganization,
  createOwnShippingTariffVersion,
  createProfitStatement,
  createStore,
} from '../../helpers/factories';

/** A writer that has not committed by then is waiting on the held store row lock. */
const WRITER_WAIT_MS = 1_000;
/**
 * Generous bound for a writer that must NOT wait: a correct writer commits in well
 * under a second, while one blocked by the held lock would still be waiting when the
 * bound passes (the lock is released only after the assertion), so a loaded machine
 * cannot turn a correct run red.
 */
const WRITER_SETTLE_MS = 10_000;
/** The holder transaction's own timeout: well past every wait in the test. */
const HOLDER_TIMEOUT_MS = 30_000;
/**
 * A store row lock wait bound short enough that a writer gives up while the holder still
 * holds the lock.
 */
const SHORT_LOCK_TIMEOUT_MS = 300;

interface Scope {
  readonly organizationId: string;
  readonly storeId: string;
}

async function createScope(): Promise<Scope> {
  const org = await createOrganization();
  const store = await createStore(org.id);
  return { organizationId: org.id, storeId: store.id };
}

function rowsOf(entries: ReadonlyArray<readonly [number, string]>) {
  return entries.map(([desi, priceNet]) => ({ desi, priceNet: new Prisma.Decimal(priceNet) }));
}

/** The store's versions, oldest first, with their rows as `desi:price` strings. */
async function versionsOf(scope: Scope) {
  const versions = await prisma.ownShippingTariffVersion.findMany({
    where: { organizationId: scope.organizationId, storeId: scope.storeId },
    orderBy: { version: 'asc' },
    include: { rows: { orderBy: { desi: 'asc' } } },
  });
  return versions.map((version) => ({
    version: version.version,
    title: version.title,
    createdBy: version.createdBy,
    rows: version.rows.map((row) => `${row.desi}:${row.priceNet.toString()}`),
    rowTenants: version.rows.map((row) => `${row.organizationId}/${row.storeId}`),
  }));
}

interface HeldRowLock {
  /** The holder transaction's backend pid, to find who waits on it in `pg_locks`. */
  readonly holderPid: number;
  readonly release: () => Promise<void>;
}

/**
 * Locks the one row `lockRow` selects in another transaction and keeps that
 * transaction open until `release`.
 */
async function holdRowLock(
  lockRow: (tx: Prisma.TransactionClient) => Promise<unknown[]>,
): Promise<HeldRowLock> {
  let signalLocked: (holderPid: number) => void = () => undefined;
  const locked = new Promise<number>((resolve) => {
    signalLocked = resolve;
  });
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const holder = prisma.$transaction(
    async (tx) => {
      const rows = await lockRow(tx);
      if (rows.length !== 1) {
        throw new Error('the row to lock was not found');
      }
      const [backend] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      if (backend === undefined) {
        throw new Error('the lock holder could not read its backend pid');
      }
      signalLocked(backend.pid);
      await released;
    },
    { timeout: HOLDER_TIMEOUT_MS },
  );
  try {
    const holderPid = await Promise.race([
      locked,
      holder.then((): never => {
        throw new Error('the lock holder ended before it took the row lock');
      }),
    ]);
    return {
      holderPid,
      release: async () => {
        release();
        await holder;
      },
    };
  } catch (err) {
    release();
    await holder.catch(() => undefined);
    throw err;
  }
}

/** Takes `lockClause` on the store row in another transaction (see `holdRowLock`). */
function holdStoreRowLock(
  scope: Scope,
  lockClause: 'FOR NO KEY UPDATE' | 'FOR KEY SHARE',
): Promise<HeldRowLock> {
  return holdRowLock((tx) =>
    tx.$queryRawUnsafe<unknown[]>(
      `SELECT id FROM stores WHERE id = $1::uuid AND organization_id = $2::uuid ${lockClause}`,
      scope.storeId,
      scope.organizationId,
    ),
  );
}

/**
 * Takes `FOR UPDATE` on an order's profit recompute queue row in another transaction, as
 * another producer's upsert of that row would (see `holdRowLock`).
 */
function holdQueueRowLock(scope: Scope, orderId: string): Promise<HeldRowLock> {
  return holdRowLock(
    (tx) => tx.$queryRaw<unknown[]>`
      SELECT id FROM profit_recompute_queue
       WHERE order_id = ${orderId}::uuid
         AND organization_id = ${scope.organizationId}::uuid
         AND store_id = ${scope.storeId}::uuid
       FOR UPDATE`,
  );
}

/**
 * True when some backend waits on the transaction of backend `holderPid`: a row lock
 * waiter waits on the holder's transaction id. Keyed by the holder's pid, so a waiter of
 * another test file (pg_locks is server-wide) never counts.
 */
async function isWaitedOnBy(holderPid: number): Promise<boolean> {
  const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
    SELECT count(*)::int AS waiting
      FROM pg_locks waiter
      JOIN pg_locks holder
        ON holder.locktype = 'transactionid'
       AND holder.transactionid = waiter.transactionid
       AND holder.granted
     WHERE waiter.locktype = 'transactionid'
       AND NOT waiter.granted
       AND holder.pid = ${holderPid}`;
  return (rows[0]?.waiting ?? 0) > 0;
}

/** How often `waitsOnHolder` looks at pg_locks. */
const WAIT_POLL_MS = 50;

/**
 * Polls pg_locks until some backend waits on `holderPid`'s transaction (true), or `work`
 * settles or `ms` passes first (false).
 */
async function waitsOnHolder(
  holderPid: number,
  work: Promise<unknown>,
  ms: number,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await isWaitedOnBy(holderPid)) return true;
    if (await settlesWithin(work, WAIT_POLL_MS)) return false;
  }
  return false;
}

/** True when `work` settles within `ms`; false when it is still pending then. */
async function settlesWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  try {
    return await Promise.race([
      work.then(
        () => true,
        () => true,
      ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** What `work` rejected with, or null when it resolved; never an unhandled rejection. */
async function rejectionOf(work: Promise<unknown>): Promise<unknown> {
  return work.then(
    (): unknown => null,
    (err: unknown) => err,
  );
}

describe('own shipping tariff writers', () => {
  beforeAll(ensureDbReachable);
  beforeEach(truncateAll);

  it('numbers versions 1, 2, 3 and stores each upload as a full copy', async () => {
    const scope = await createScope();
    const userId = randomUUID();

    await replaceOwnTariff(prisma, {
      ...scope,
      userId,
      title: 'First',
      rows: rowsOf([
        [1, '30.00'],
        [2, '40.50'],
      ]),
    });
    await replaceOwnTariff(prisma, {
      ...scope,
      userId,
      title: null,
      rows: rowsOf([[3, '60.00']]),
    });
    const third = await replaceOwnTariff(prisma, {
      ...scope,
      userId,
      title: 'Third',
      rows: rowsOf([
        [2, '42.00'],
        [5, '0.00'],
      ]),
    });

    const tenant = `${scope.organizationId}/${scope.storeId}`;
    expect(await versionsOf(scope)).toEqual([
      {
        version: 1,
        title: 'First',
        createdBy: userId,
        rows: ['1:30', '2:40.5'],
        rowTenants: [tenant, tenant],
      },
      { version: 2, title: null, createdBy: userId, rows: ['3:60'], rowTenants: [tenant] },
      {
        version: 3,
        title: 'Third',
        createdBy: userId,
        rows: ['2:42', '5:0'],
        rowTenants: [tenant, tenant],
      },
    ]);
    // The writer returns the new current tariff, the same the reader gives.
    expect(third.version?.version).toBe(3);
    expect(third.version?.title).toBe('Third');
    expect(third.version?.effectiveFrom).toBeInstanceOf(Date);
    expect(third.rows.map((row) => `${row.desi}:${row.priceNet.toString()}`)).toEqual([
      '2:42',
      '5:0',
    ]);
    expect([...third.rowsNet].map(([key, net]) => `${key}:${net.toString()}`)).toEqual([
      '2:42',
      '5:0',
    ]);
    const current = await getCurrentOwnTariff(prisma, scope);
    expect(current.version?.id).toBe(third.version?.id);
  });

  it('clear writes an empty version that keeps the title, and is a no-op when already empty', async () => {
    const scope = await createScope();
    const userId = randomUUID();
    await replaceOwnTariff(prisma, {
      ...scope,
      userId,
      title: 'Kept',
      rows: rowsOf([[1, '30.00']]),
    });

    const cleared = await clearOwnTariff(prisma, { ...scope, userId });
    expect(cleared?.version?.version).toBe(2);
    expect(cleared?.version?.title).toBe('Kept');
    expect(cleared?.rows).toEqual([]);

    // Already empty: nothing is written, null tells the caller nothing changed.
    expect(await clearOwnTariff(prisma, { ...scope, userId })).toBeNull();
    expect((await versionsOf(scope)).map((version) => [version.version, version.rows])).toEqual([
      [1, ['1:30']],
      [2, []],
    ]);
  });

  it('clear is a no-op on a store with no version', async () => {
    const scope = await createScope();

    expect(await clearOwnTariff(prisma, { ...scope, userId: randomUUID() })).toBeNull();
    expect(await versionsOf(scope)).toEqual([]);
  });

  it('rename copies the current rows under the new title, and is a no-op on the same title', async () => {
    const scope = await createScope();
    const userId = randomUUID();
    const renamer = randomUUID();
    await replaceOwnTariff(prisma, {
      ...scope,
      userId,
      title: 'Old',
      rows: rowsOf([
        [1, '30.00'],
        [4, '55.25'],
      ]),
    });

    const renamed = await renameOwnTariff(prisma, { ...scope, userId: renamer, title: 'New' });
    expect(renamed.version?.version).toBe(2);
    expect(renamed.version?.title).toBe('New');

    const same = await renameOwnTariff(prisma, { ...scope, userId: renamer, title: 'New' });
    expect(same.version?.id).toBe(renamed.version?.id);

    const tenant = `${scope.organizationId}/${scope.storeId}`;
    expect(await versionsOf(scope)).toEqual([
      {
        version: 1,
        title: 'Old',
        createdBy: userId,
        rows: ['1:30', '4:55.25'],
        rowTenants: [tenant, tenant],
      },
      {
        version: 2,
        title: 'New',
        createdBy: renamer,
        rows: ['1:30', '4:55.25'],
        rowTenants: [tenant, tenant],
      },
    ]);
  });

  it('rename on a store with no version writes an empty version with the title; a null title writes nothing', async () => {
    const scope = await createScope();
    const userId = randomUUID();

    const untitled = await renameOwnTariff(prisma, { ...scope, userId, title: null });
    expect(untitled.version).toBeNull();
    expect(await versionsOf(scope)).toEqual([]);

    const titled = await renameOwnTariff(prisma, { ...scope, userId, title: 'Named' });
    expect(titled.version?.version).toBe(1);
    expect(titled.version?.title).toBe('Named');
    expect(titled.rows).toEqual([]);
    expect((await versionsOf(scope)).map((version) => [version.version, version.rows])).toEqual([
      [1, []],
    ]);
  });

  it('refuses a store of another organization with NotFoundError and writes nothing', async () => {
    const owner = await createScope();
    const other = await createOrganization();
    const foreign = { organizationId: other.id, storeId: owner.storeId };
    const userId = randomUUID();

    await expect(
      replaceOwnTariff(prisma, { ...foreign, userId, title: null, rows: rowsOf([[1, '30.00']]) }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(clearOwnTariff(prisma, { ...foreign, userId })).rejects.toBeInstanceOf(
      NotFoundError,
    );
    await expect(
      renameOwnTariff(prisma, { ...foreign, userId, title: 'Taken' }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(await prisma.ownShippingTariffVersion.count()).toBe(0);
  });

  it('serializes concurrent uploads on the store row: distinct consecutive versions', async () => {
    const scope = await createScope();
    const userId = randomUUID();
    const held = await holdStoreRowLock(scope, 'FOR NO KEY UPDATE');

    let first: Promise<unknown> = Promise.resolve();
    let second: Promise<unknown> = Promise.resolve();
    try {
      first = replaceOwnTariff(prisma, {
        ...scope,
        userId,
        title: 'A',
        rows: rowsOf([[1, '10.00']]),
      });
      second = replaceOwnTariff(prisma, {
        ...scope,
        userId,
        title: 'B',
        rows: rowsOf([[1, '20.00']]),
      });
      // Both writers wait on the held store row lock before they number a version.
      expect(await settlesWithin(Promise.race([first, second]), WRITER_WAIT_MS)).toBe(false);
    } finally {
      await held.release();
    }
    await Promise.all([first, second]);

    const versions = await versionsOf(scope);
    expect(versions.map((version) => version.version)).toEqual([1, 2]);
    expect(versions.map((version) => version.title).sort()).toEqual(['A', 'B']);
  });

  it('does not wait on a key-share lock of the store row (an order insert foreign-key check)', async () => {
    const scope = await createScope();
    const held = await holdStoreRowLock(scope, 'FOR KEY SHARE');

    let write: Promise<unknown> = Promise.resolve();
    try {
      write = replaceOwnTariff(prisma, {
        ...scope,
        userId: randomUUID(),
        title: null,
        rows: rowsOf([[1, '10.00']]),
      });
      // FOR NO KEY UPDATE does not conflict with FOR KEY SHARE; FOR UPDATE would wait.
      expect(await settlesWithin(write, WRITER_SETTLE_MS)).toBe(true);
    } finally {
      await held.release();
    }
    await write;
    expect((await versionsOf(scope)).map((version) => version.version)).toEqual([1]);
  });

  // Prisma's transaction timeout cancels no running statement, so the wait is bounded on the
  // server: past lock_timeout every writer answers the retryable IMPORT_BUSY at once, while
  // the holder still holds the store row lock, and writes nothing.
  it('answers IMPORT_BUSY past its store row lock wait bound while the holder still holds the lock', async () => {
    const scope = await createScope();
    const userId = randomUUID();
    const held = await holdStoreRowLock(scope, 'FOR NO KEY UPDATE');

    try {
      const outcomes = await Promise.all([
        rejectionOf(
          replaceOwnTariff(
            prisma,
            { ...scope, userId, title: null, rows: rowsOf([[1, '10.00']]) },
            SHORT_LOCK_TIMEOUT_MS,
          ),
        ),
        rejectionOf(clearOwnTariff(prisma, { ...scope, userId }, SHORT_LOCK_TIMEOUT_MS)),
        rejectionOf(
          renameOwnTariff(prisma, { ...scope, userId, title: 'Renamed' }, SHORT_LOCK_TIMEOUT_MS),
        ),
      ]);

      // Awaited while the holder still holds the lock: the bound fired, not the release.
      expect(outcomes).toHaveLength(3);
      for (const outcome of outcomes) {
        expect(outcome).toBeInstanceOf(ImportBusyError);
      }
    } finally {
      await held.release();
    }
    expect(await versionsOf(scope)).toEqual([]);
  });

  it('reads the highest version as current (factory-written versions)', async () => {
    const scope = await createScope();
    await createOwnShippingTariffVersion(scope.organizationId, scope.storeId, {
      version: 1,
      rows: [{ desi: 1, priceNet: '30.00' }],
    });
    await createOwnShippingTariffVersion(scope.organizationId, scope.storeId, {
      version: 2,
      title: 'Current',
      rows: [{ desi: 2, priceNet: '45.50' }],
    });

    const current = await getCurrentOwnTariff(prisma, scope);
    expect(current.version?.version).toBe(2);
    expect(current.version?.title).toBe('Current');
    expect([...current.rowsNet].map(([key, net]) => `${key}:${net.toString()}`)).toEqual([
      '2:45.5',
    ]);
  });
});

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/**
 * An order date every version written from now on reaches: a version starts at its
 * write's database clock, before this instant, so the order's business day ends after
 * it, even when the run crosses midnight.
 */
function aheadOfTheWrite(): Date {
  return new Date(Date.now() + HOUR_MS);
}

/** An order date five days back: no version written now is in force at its day end. */
function pastOrderDate(): Date {
  return new Date(Date.now() - 5 * DAY_MS);
}

/** The scope's profit recompute queue rows as `orderId:reason`, sorted. */
async function queuedOf(scope: Scope): Promise<string[]> {
  const rows = await prisma.profitRecomputeRequest.findMany({
    where: { organizationId: scope.organizationId, storeId: scope.storeId },
    select: { orderId: true, reason: true },
  });
  return rows.map((row) => `${row.orderId}:${row.reason}`).sort();
}

/** A queue row entry of `orderId` requested by an own tariff write. */
function ownTariffRequest(orderId: string): string {
  return `${orderId}:${ProfitRecomputeReason.OWN_SHIPPING_TARIFF_CHANGED}`;
}

/** Empties the scope's queue, so the next write's requests stand alone. */
async function emptyQueue(scope: Scope): Promise<void> {
  await prisma.profitRecomputeRequest.deleteMany({
    where: { organizationId: scope.organizationId, storeId: scope.storeId },
  });
}

/** A seller-agreement order dated `orderDate`. */
async function createFlaggedOrder(scope: Scope, orderDate: Date): Promise<string> {
  const order = await createOrder(scope.organizationId, scope.storeId, {
    orderDate,
    usesSellerCargoAgreement: true,
  });
  return order.id;
}

describe('own shipping tariff writers: profit recompute', () => {
  beforeAll(ensureDbReachable);
  beforeEach(truncateAll);

  it("replace queues the store's seller-agreement orders the new version can move", async () => {
    const scope = await createScope();
    const other = await createScope();
    const todayOrder = await createFlaggedOrder(scope, aheadOfTheWrite());
    // A past order still waiting on the own tariff: a later version may price it.
    const waitingOrder = await createFlaggedOrder(scope, pastOrderDate());
    await createProfitStatement(waitingOrder, scope.organizationId, scope.storeId, {
      status: ProfitStatus.NOT_COMPUTABLE,
      issues: [
        {
          code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
          orderItemId: null,
          detail: 'OWN_CONTRACT_EMPTY',
        },
      ],
    });
    // A past order priced at its final day end: a new version can never move it.
    const pricedOrder = await createOrder(scope.organizationId, scope.storeId, {
      orderDate: pastOrderDate(),
      usesSellerCargoAgreement: true,
      sellerInputsFinalAt: new Date(),
    });
    await createProfitStatement(pricedOrder.id, scope.organizationId, scope.storeId, {
      status: ProfitStatus.ESTIMATED,
    });
    await createOrder(scope.organizationId, scope.storeId, { orderDate: aheadOfTheWrite() });
    await createFlaggedOrder(other, aheadOfTheWrite());

    await replaceOwnTariff(prisma, {
      ...scope,
      userId: randomUUID(),
      title: null,
      rows: rowsOf([[1, '30.00']]),
    });

    expect(await queuedOf(scope)).toEqual(
      [ownTariffRequest(todayOrder), ownTariffRequest(waitingOrder)].sort(),
    );
    // Nothing else anywhere: not the priced or unflagged order, not the other organization's.
    expect(await prisma.profitRecomputeRequest.count()).toBe(2);
  });

  it('clear queues the orders the empty version can move; a clear that writes nothing queues nothing', async () => {
    const scope = await createScope();
    const userId = randomUUID();
    const order = await createFlaggedOrder(scope, aheadOfTheWrite());

    // No version yet: nothing is written, so nothing is queued.
    expect(await clearOwnTariff(prisma, { ...scope, userId })).toBeNull();
    expect(await queuedOf(scope)).toEqual([]);

    await replaceOwnTariff(prisma, { ...scope, userId, title: null, rows: rowsOf([[1, '30.00']]) });
    await emptyQueue(scope);
    expect(await clearOwnTariff(prisma, { ...scope, userId })).not.toBeNull();
    expect(await queuedOf(scope)).toEqual([ownTariffRequest(order)]);

    // Already empty: nothing is written, so nothing is queued.
    await emptyQueue(scope);
    expect(await clearOwnTariff(prisma, { ...scope, userId })).toBeNull();
    expect(await queuedOf(scope)).toEqual([]);
  });

  // A rename moves no price, but the order's shipping line records the version that priced
  // it (number and id), so today's orders are recomputed onto the new version.
  it('rename queues the orders the renamed version can move; a rename to the same title queues nothing', async () => {
    const scope = await createScope();
    const userId = randomUUID();
    const order = await createFlaggedOrder(scope, aheadOfTheWrite());
    await replaceOwnTariff(prisma, {
      ...scope,
      userId,
      title: 'Old',
      rows: rowsOf([[1, '30.00']]),
    });
    await emptyQueue(scope);

    await renameOwnTariff(prisma, { ...scope, userId, title: 'New' });
    expect(await queuedOf(scope)).toEqual([ownTariffRequest(order)]);

    await emptyQueue(scope);
    await renameOwnTariff(prisma, { ...scope, userId, title: 'New' });
    expect(await queuedOf(scope)).toEqual([]);
  });

  // The enqueue upserts queue rows another producer may hold, while the writer holds the
  // store row lock, so its wait is bounded by the same lock_timeout: past it the writer
  // answers the retryable IMPORT_BUSY and its transaction rolls back.
  it('answers IMPORT_BUSY past its queue row lock wait bound, writes nothing, and the same upload succeeds once the row is free', async () => {
    const scope = await createScope();
    const userId = randomUUID();
    const order = await createFlaggedOrder(scope, aheadOfTheWrite());
    // Version 1 queues the flagged order, so its queue row exists to be held.
    await replaceOwnTariff(prisma, { ...scope, userId, title: 'A', rows: rowsOf([[1, '10.00']]) });
    const queueRowOf = () =>
      prisma.profitRecomputeRequest.findFirstOrThrow({
        where: { organizationId: scope.organizationId, storeId: scope.storeId, orderId: order },
        select: { reason: true, requestedAt: true, updatedAt: true },
      });
    const queuedBefore = await queueRowOf();
    const upload = { ...scope, userId, title: 'B', rows: rowsOf([[1, '20.00']]) };
    const warnSpy = vi.spyOn(syncLog, 'warn').mockImplementation(() => undefined);

    const held = await holdQueueRowLock(scope, order);
    let retry: Promise<unknown> = Promise.resolve();
    try {
      const bounded = replaceOwnTariff(prisma, upload, SHORT_LOCK_TIMEOUT_MS);
      // Settled while the holder still holds the queue row: the bound fired, no endless wait.
      expect(await settlesWithin(bounded, WRITER_SETTLE_MS)).toBe(true);
      expect(await rejectionOf(bounded)).toBeInstanceOf(ImportBusyError);
      // A lock wait past lock_timeout, not a transaction timeout (also IMPORT_BUSY).
      expect(warnSpy).toHaveBeenCalledWith('import.lock-conflict', { sqlState: '55P03' });
      // Rolled back: no half-written version 2, the queue row as version 1 left it.
      expect((await versionsOf(scope)).map((version) => version.title)).toEqual(['A']);
      expect(await queueRowOf()).toEqual(queuedBefore);

      // The same upload, with the default bound, waits on the held queue row ...
      retry = replaceOwnTariff(prisma, upload);
      expect(await waitsOnHolder(held.holderPid, retry, WRITER_SETTLE_MS)).toBe(true);
    } finally {
      await held.release();
      warnSpy.mockRestore();
    }
    // ... and commits once the row is free.
    await retry;
    const versions = await versionsOf(scope);
    expect(versions.map((version) => [version.version, version.title, version.rows])).toEqual([
      [1, 'A', ['1:10']],
      [2, 'B', ['1:20']],
    ]);
    expect(await queuedOf(scope)).toEqual([ownTariffRequest(order)]);
    expect((await queueRowOf()).requestedAt.getTime()).toBeGreaterThan(
      queuedBefore.requestedAt.getTime(),
    );
  });
});
