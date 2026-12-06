/**
 * The store cost lock: one transaction-level advisory lock per store that every seller
 * cost writer takes EXCLUSIVE as the first statements of its transaction (cost
 * redesign spec 7.6). SHARED is for the product sync's content transactions, so a
 * store-wide cost write never misses a product that arrives meanwhile (the catalog adopts
 * it in a later slice; for now only its test uses it). The order side (intake, recompute,
 * day close, buffer graduation, the desi writer) never takes it, so no wait cycle can
 * form with it.
 *
 * The wait is bounded on the server, as in `acquireStoreQuotaLock`
 * (apps/api/src/workbooks/upload-quota.ts): `lock_timeout` is set for the lock statement
 * only (`set_config(..., true)`, local to the transaction), then back to its default, so
 * the writes that follow keep their own lock waits. Prisma's transaction timeout cannot
 * bound it: it cancels no statement already running. A wait past the bound fails with
 * SQLSTATE 55P03, which this helper does not catch; the caller maps it.
 *
 * Midnight-straddle guard (EXCLUSIVE only): a writer stamps its rows with its
 * transaction's start instant. If an Istanbul business-day end passed between that start
 * and the moment the lock was granted, the write would be stamped into the closing day
 * while acting on what it read after it ended, so `StoreCostLockStraddleError` asks the
 * caller to rerun the transaction with a fresh start instant.
 *
 * The two clock reads are UTC wall clocks (`timezone('utc', ...)`), never `timestamptz`:
 * @prisma/adapter-pg relabels a `timestamptz` result's printed offset as +00:00, so a
 * session whose TimeZone is not UTC would shift both instants (see `db-clock.ts`).
 *
 * `$executeRaw`, not `$queryRaw`, for set_config, the lock and the reset: they return
 * values the caller has no use for.
 */

import { Prisma } from '@pazarsync/db';
import { SELLER_INPUT_LOCK_TIMEOUT_MS, straddlesBusinessDayEnd } from '@pazarsync/utils';

/**
 * Seed of the store cost lock's `hashtextextended`. A different seed is a different hash
 * function, so its key space never meets the workbook import and quota locks'
 * (4_202_611, 4_202_612) or the profit recompute lock's, which hashes with seed 0.
 */
export const STORE_COST_LOCK_SEED = 4_202_613;

export type StoreCostLockMode = 'EXCLUSIVE' | 'SHARED';

export interface StoreCostLockOptions {
  /** Server-side bound on the lock wait; default `SELLER_INPUT_LOCK_TIMEOUT_MS`. */
  readonly lockTimeoutMs?: number;
  /** Test seam for the midnight-straddle predicate; default `straddlesBusinessDayEnd`. */
  readonly straddles?: (txStart: Date, clockNow: Date) => boolean;
}

/**
 * Thrown by an EXCLUSIVE acquire when a business-day end lies between the transaction's
 * start instant and the clock after the lock was granted. Retryable: rerun the whole
 * transaction once.
 */
export class StoreCostLockStraddleError extends Error {
  constructor() {
    super('A business-day end passed between the transaction start and the store cost lock');
    this.name = 'StoreCostLockStraddleError';
  }
}

interface TransactionClocks {
  readonly txStart: Date;
  readonly clockNow: Date;
}

function isTransactionClocks(value: unknown): value is TransactionClocks {
  return (
    typeof value === 'object' &&
    value !== null &&
    'txStart' in value &&
    value.txStart instanceof Date &&
    'clockNow' in value &&
    value.clockNow instanceof Date
  );
}

/** The transaction's start instant and the current clock, both read as UTC wall clocks. */
async function readTransactionClocks(tx: Prisma.TransactionClient): Promise<TransactionClocks> {
  const rows = await tx.$queryRaw<unknown[]>(
    Prisma.sql`SELECT timezone('utc', now()) AS "txStart", timezone('utc', clock_timestamp()) AS "clockNow"`,
  );
  const row = rows[0];
  if (!isTransactionClocks(row)) {
    throw new Error('the transaction clock read returned an unexpected row shape');
  }
  return row;
}

/**
 * Takes the store's cost lock in `mode` and WAITS for it, at most `lockTimeoutMs` on the
 * server; Postgres releases it when the transaction ends. Must be the first statement of
 * its transaction. EXCLUSIVE then throws `StoreCostLockStraddleError` when the
 * transaction straddles a business-day end. A wait past the bound rejects with SQLSTATE
 * 55P03, uncaught here.
 */
export async function acquireStoreCostLock(
  tx: Prisma.TransactionClient,
  storeId: string,
  mode: StoreCostLockMode,
  options?: StoreCostLockOptions,
): Promise<void> {
  const lockTimeoutMs = options?.lockTimeoutMs ?? SELLER_INPUT_LOCK_TIMEOUT_MS;
  const straddles = options?.straddles ?? straddlesBusinessDayEnd;

  // A unitless lock_timeout is milliseconds.
  await tx.$executeRaw(
    Prisma.sql`SELECT set_config('lock_timeout', ${String(lockTimeoutMs)}, true)`,
  );
  switch (mode) {
    case 'EXCLUSIVE':
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${storeId}, ${STORE_COST_LOCK_SEED}::int8))`,
      );
      break;
    case 'SHARED':
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${storeId}, ${STORE_COST_LOCK_SEED}::int8))`,
      );
      break;
    default: {
      const exhaustive: never = mode;
      throw new Error(`Unhandled store cost lock mode: ${String(exhaustive)}`);
    }
  }
  await tx.$executeRaw(Prisma.sql`SET LOCAL lock_timeout TO DEFAULT`);

  if (mode !== 'EXCLUSIVE') return;
  const { txStart, clockNow } = await readTransactionClocks(tx);
  if (straddles(txStart, clockNow)) throw new StoreCostLockStraddleError();
}
