/**
 * Integration tests for the store cost lock (cost entry redesign, slice 1, T1). Every
 * seller cost writer takes it EXCLUSIVE first; its wait is bounded on the server by
 * `lock_timeout`, reset to the default right after; EXCLUSIVE then refuses a
 * transaction that straddles a business-day end.
 *
 * Concurrency cases use a barrier, never a sleep alone: a holder transaction takes the
 * lock and parks on a gate, and a waiter is proven parked through `pg_locks`, scoped to
 * the waiter's backend pid (the view is cluster-wide and other workers' databases share
 * the server). Cases that must NOT wait finish their second transaction while the
 * holder's gate is still shut, with a short lock timeout, so a wrong wait fails fast.
 *
 * No rows are written: the key is hashed from a random store id per test. The waiting
 * EXCLUSIVE cases pass a never-straddling predicate, so no case depends on the real
 * midnight.
 *
 * Requires: `supabase start` + `pnpm db:test-setup` before running.
 */

import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { prisma, type Prisma } from '@pazarsync/db';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { readDbNow } from '../db-clock';
import {
  acquireStoreCostLock,
  StoreCostLockStraddleError,
  type StoreCostLockMode,
  type StoreCostLockOptions,
} from '../store-cost-lock';
import { deferred, delay } from './helpers/concurrency';
import { ensureDbReachable } from './helpers/melontik-parcel';

/** Every test transaction's own timeout: well past every step of a test. */
const TX_OPTIONS = { maxWait: 5_000, timeout: 30_000 } as const;
/** How long a barrier poll waits for the waiter to show in pg_locks. */
const BARRIER_POLL_WINDOW_MS = 5_000;
const POLL_INTERVAL_MS = 25;
/** The short server-side bound the timeout and the no-wait cases use. */
const TEST_LOCK_TIMEOUT_MS = 200;
/** Round trips and scheduling on top of the server-side bound. */
const LOCK_TIMEOUT_SLACK_MS = 1_500;
/** A lock_timeout no session default can equal, so the reset check is not vacuous. */
const MARKER_LOCK_TIMEOUT_MS = 1_234;
/** The app clock and the database clock run on one machine; allowed drift between them. */
const CLOCK_DRIFT_MS = 5_000;
const LOCK_NOT_AVAILABLE_SQLSTATE = '55P03';

const NEVER_STRADDLES = (): boolean => false;

function isPidRow(value: unknown): value is { pid: number } {
  return (
    typeof value === 'object' && value !== null && 'pid' in value && typeof value.pid === 'number'
  );
}

async function backendPid(db: Prisma.TransactionClient): Promise<number> {
  const rows = await db.$queryRaw<unknown[]>`SELECT pg_backend_pid() AS pid`;
  const row = rows[0];
  if (!isPidRow(row)) throw new Error('pg_backend_pid returned an unexpected row shape');
  return row.pid;
}

function isModeRow(value: unknown): value is { mode: string } {
  return (
    typeof value === 'object' && value !== null && 'mode' in value && typeof value.mode === 'string'
  );
}

/** The modes of the advisory locks `pid` holds (granted), from outside or inside a transaction. */
async function grantedAdvisoryModes(db: Prisma.TransactionClient, pid: number): Promise<string[]> {
  const rows = await db.$queryRaw<unknown[]>`
    SELECT mode FROM pg_locks WHERE pid = ${pid} AND locktype = 'advisory' AND granted`;
  return rows.filter(isModeRow).map((row) => row.mode);
}

function isCountRow(value: unknown): value is { waiting: number } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'waiting' in value &&
    typeof value.waiting === 'number'
  );
}

/** How many advisory lock requests of backend `pid` are waiting (not granted). */
async function waitingAdvisoryCount(pid: number): Promise<number> {
  const rows = await prisma.$queryRaw<unknown[]>`
    SELECT count(*)::int AS waiting
      FROM pg_locks
     WHERE pid = ${pid} AND locktype = 'advisory' AND NOT granted`;
  const row = rows[0];
  if (!isCountRow(row)) throw new Error('pg_locks count returned an unexpected row shape');
  return row.waiting;
}

/**
 * Polls pg_locks (outside every test transaction) until backend `pid` waits on an
 * advisory lock, or the window elapses or the waiter settles. True when it was seen.
 */
async function sawAdvisoryWaiter(pid: number, isSettled: () => boolean): Promise<boolean> {
  const deadline = Date.now() + BARRIER_POLL_WINDOW_MS;
  while (Date.now() < deadline && !isSettled()) {
    if ((await waitingAdvisoryCount(pid)) >= 1) return true;
    await delay(POLL_INTERVAL_MS);
  }
  return false;
}

function causeSqlState(value: unknown): string | null {
  if (typeof value !== 'object' || value === null || !('cause' in value)) return null;
  const { cause } = value;
  if (typeof cause !== 'object' || cause === null || !('originalCode' in cause)) return null;
  return typeof cause.originalCode === 'string' ? cause.originalCode : null;
}

/**
 * The SQLSTATE of an error raised through Prisma 7 and @prisma/adapter-pg: on the
 * adapter error's `cause`, or under `meta.driverAdapterError` when Prisma wrapped it.
 */
function sqlStateOf(err: unknown): string | null {
  const direct = causeSqlState(err);
  if (direct !== null) return direct;
  if (typeof err !== 'object' || err === null || !('meta' in err)) return null;
  const { meta } = err;
  if (typeof meta !== 'object' || meta === null || !('driverAdapterError' in meta)) return null;
  return causeSqlState(meta.driverAdapterError);
}

interface HeldLock {
  /** The backend pid of the holder transaction. */
  readonly pid: number;
  /** Opens the gate and waits for the holder to commit. */
  readonly release: () => Promise<void>;
}

/**
 * Opens a transaction on another pooled connection, takes the store cost lock in `mode`
 * and keeps it until `release`.
 */
async function holdStoreCostLock(storeId: string, mode: StoreCostLockMode): Promise<HeldLock> {
  const held = deferred<number>();
  const gate = deferred<void>();
  const holder = prisma.$transaction(async (tx) => {
    await acquireStoreCostLock(tx, storeId, mode, { straddles: NEVER_STRADDLES });
    held.resolve(await backendPid(tx));
    await gate.promise;
  }, TX_OPTIONS);
  try {
    const pid = await Promise.race([
      held.promise,
      holder.then(() => {
        throw new Error('the holder transaction ended before it took the lock');
      }),
    ]);
    return {
      pid,
      release: async () => {
        gate.resolve();
        await holder;
      },
    };
  } catch (err) {
    gate.resolve();
    await holder.catch(() => undefined);
    throw err;
  }
}

interface Waiter {
  /** The backend pid of the waiter transaction, read before it asks for the lock. */
  readonly pid: Promise<number>;
  /** Settles when the waiter transaction commits (lock granted) or rolls back. */
  readonly done: Promise<void>;
  readonly isSettled: () => boolean;
  /** How long the acquire call took, once it returned or threw. */
  readonly acquireMs: () => number | null;
}

/**
 * Starts a transaction that reads its backend pid, then asks for the store cost lock.
 * The pid read comes first only so the test can find the waiter in pg_locks.
 */
function startWaiter(
  storeId: string,
  mode: StoreCostLockMode,
  options: StoreCostLockOptions,
): Waiter {
  const pid = deferred<number>();
  let settled = false;
  let acquireMs: number | null = null;
  const done = prisma.$transaction(async (tx) => {
    pid.resolve(await backendPid(tx));
    const startedAt = performance.now();
    try {
      await acquireStoreCostLock(tx, storeId, mode, options);
    } finally {
      acquireMs = performance.now() - startedAt;
    }
  }, TX_OPTIONS);
  void done.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  return {
    pid: Promise.race([
      pid.promise,
      done.then(() => {
        throw new Error('the waiter transaction ended before it read its pid');
      }),
    ]),
    done,
    isSettled: () => settled,
    acquireMs: () => acquireMs,
  };
}

/** Releases the holder (if any) and drains the waiter, so no failure leaks a held lock. */
async function drain(held: HeldLock | undefined, waiter: Waiter | undefined): Promise<void> {
  if (held !== undefined) await held.release().catch(() => undefined);
  if (waiter !== undefined) await waiter.done.catch(() => undefined);
}

function isLockTimeoutRow(value: unknown): value is { lock_timeout: string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    'lock_timeout' in value &&
    typeof value.lock_timeout === 'string'
  );
}

async function showLockTimeout(tx: Prisma.TransactionClient): Promise<string> {
  const rows = await tx.$queryRaw<unknown[]>`SHOW lock_timeout`;
  const row = rows[0];
  if (!isLockTimeoutRow(row)) throw new Error('SHOW lock_timeout returned an unexpected row shape');
  return row.lock_timeout;
}

describe('acquireStoreCostLock', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  it('two EXCLUSIVE acquires on one store serialize: the second waits on an advisory lock and proceeds after the first commits', async () => {
    const storeId = randomUUID();
    let held: HeldLock | undefined;
    let waiter: Waiter | undefined;
    try {
      held = await holdStoreCostLock(storeId, 'EXCLUSIVE');
      expect(await grantedAdvisoryModes(prisma, held.pid)).toEqual(['ExclusiveLock']);

      waiter = startWaiter(storeId, 'EXCLUSIVE', { straddles: NEVER_STRADDLES });
      const waiterPid = await waiter.pid;

      expect(await sawAdvisoryWaiter(waiterPid, waiter.isSettled)).toBe(true);
      expect(waiter.isSettled()).toBe(false);

      await held.release();
      await expect(waiter.done).resolves.toBeUndefined();
      expect(await waitingAdvisoryCount(waiterPid)).toBe(0);
    } finally {
      await drain(held, waiter);
    }
  });

  it('EXCLUSIVE acquires on two stores do not wait for each other', async () => {
    let held: HeldLock | undefined;
    try {
      held = await holdStoreCostLock(randomUUID(), 'EXCLUSIVE');
      const holderPid = held.pid;

      // A wrong wait would pass the short bound and reject with 55P03.
      await prisma.$transaction(async (tx) => {
        await acquireStoreCostLock(tx, randomUUID(), 'EXCLUSIVE', {
          lockTimeoutMs: TEST_LOCK_TIMEOUT_MS,
          straddles: NEVER_STRADDLES,
        });
        // Both locks are granted at the same moment: the holder's gate is still shut.
        expect(await grantedAdvisoryModes(tx, await backendPid(tx))).toEqual(['ExclusiveLock']);
        expect(await grantedAdvisoryModes(tx, holderPid)).toEqual(['ExclusiveLock']);
      }, TX_OPTIONS);
    } finally {
      await drain(held, undefined);
    }
  });

  it('SHARED + SHARED on one store do not wait for each other', async () => {
    const storeId = randomUUID();
    let held: HeldLock | undefined;
    try {
      held = await holdStoreCostLock(storeId, 'SHARED');
      const holderPid = held.pid;

      await prisma.$transaction(async (tx) => {
        await acquireStoreCostLock(tx, storeId, 'SHARED', {
          lockTimeoutMs: TEST_LOCK_TIMEOUT_MS,
        });
        expect(await grantedAdvisoryModes(tx, await backendPid(tx))).toEqual(['ShareLock']);
        expect(await grantedAdvisoryModes(tx, holderPid)).toEqual(['ShareLock']);
      }, TX_OPTIONS);
    } finally {
      await drain(held, undefined);
    }
  });

  it('SHARED blocks EXCLUSIVE until the SHARED holder commits', async () => {
    const storeId = randomUUID();
    let held: HeldLock | undefined;
    let waiter: Waiter | undefined;
    try {
      held = await holdStoreCostLock(storeId, 'SHARED');

      waiter = startWaiter(storeId, 'EXCLUSIVE', { straddles: NEVER_STRADDLES });
      const waiterPid = await waiter.pid;

      expect(await sawAdvisoryWaiter(waiterPid, waiter.isSettled)).toBe(true);
      expect(waiter.isSettled()).toBe(false);

      await held.release();
      await expect(waiter.done).resolves.toBeUndefined();
    } finally {
      await drain(held, waiter);
    }
  });

  it('lockTimeoutMs bounds the wait on the server: a held lock rejects with 55P03 within the bound plus slack and leaves no waiter', async () => {
    const storeId = randomUUID();
    let held: HeldLock | undefined;
    let waiter: Waiter | undefined;
    try {
      held = await holdStoreCostLock(storeId, 'EXCLUSIVE');

      waiter = startWaiter(storeId, 'EXCLUSIVE', {
        lockTimeoutMs: TEST_LOCK_TIMEOUT_MS,
        straddles: NEVER_STRADDLES,
      });
      const waiterPid = await waiter.pid;
      const error = await waiter.done.then(
        () => null,
        (err: unknown) => err,
      );

      expect(sqlStateOf(error)).toBe(LOCK_NOT_AVAILABLE_SQLSTATE);
      const acquireMs = waiter.acquireMs();
      expect(acquireMs).not.toBeNull();
      expect(acquireMs ?? 0).toBeGreaterThanOrEqual(TEST_LOCK_TIMEOUT_MS);
      expect(acquireMs ?? Number.POSITIVE_INFINITY).toBeLessThan(
        TEST_LOCK_TIMEOUT_MS + LOCK_TIMEOUT_SLACK_MS,
      );

      // The refused waiter left nothing behind, and the holder still holds its lock.
      expect(await waitingAdvisoryCount(waiterPid)).toBe(0);
      expect(await grantedAdvisoryModes(prisma, waiterPid)).toEqual([]);
      expect(await grantedAdvisoryModes(prisma, held.pid)).toEqual(['ExclusiveLock']);
    } finally {
      await drain(held, waiter);
    }
  });

  it('EXCLUSIVE throws StoreCostLockStraddleError when the straddle predicate is true', async () => {
    const attempt = prisma.$transaction(async (tx) => {
      await acquireStoreCostLock(tx, randomUUID(), 'EXCLUSIVE', { straddles: () => true });
    }, TX_OPTIONS);

    await expect(attempt).rejects.toBeInstanceOf(StoreCostLockStraddleError);
  });

  it('SHARED never runs the straddle check', async () => {
    const straddles = vi.fn(() => true);

    await prisma.$transaction(async (tx) => {
      await acquireStoreCostLock(tx, randomUUID(), 'SHARED', { straddles });
    }, TX_OPTIONS);

    expect(straddles).not.toHaveBeenCalled();
  });

  it("the straddle check gets the transaction start and the clock as UTC instants under SET LOCAL TIME ZONE 'Europe/Istanbul'", async () => {
    const straddles = vi.fn((_txStart: Date, _clockNow: Date): boolean => false);

    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL TIME ZONE 'Europe/Istanbul'`;
      // Positive control: the session zone took effect (local wall clock is UTC + 3 h).
      const offset = await tx.$queryRaw<Array<{ offset_hours: number }>>`
        SELECT (extract(epoch FROM (now()::timestamp - timezone('utc', now()))) / 3600)::int
          AS offset_hours`;
      expect(offset[0]?.offset_hours).toBe(3);

      await acquireStoreCostLock(tx, randomUUID(), 'EXCLUSIVE', { straddles });

      expect(straddles).toHaveBeenCalledTimes(1);
      const call = straddles.mock.calls[0];
      if (call === undefined) throw new Error('the straddle check was not called');
      const [txStart, clockNow] = call;
      expect(txStart).toEqual(await readDbNow(tx));
      expect(clockNow.getTime()).toBeGreaterThanOrEqual(txStart.getTime());
      // A 3 h shift of either instant fails these.
      expect(Math.abs(txStart.getTime() - Date.now())).toBeLessThan(CLOCK_DRIFT_MS);
      expect(Math.abs(clockNow.getTime() - Date.now())).toBeLessThan(CLOCK_DRIFT_MS);
    }, TX_OPTIONS);
  });

  it.each<StoreCostLockMode>(['EXCLUSIVE', 'SHARED'])(
    '%s: SHOW lock_timeout after the acquire returns the session default',
    async (mode) => {
      await prisma.$transaction(async (tx) => {
        const sessionDefault = await showLockTimeout(tx);
        // Positive control: the marker differs from the default, so the reset is observable.
        expect(sessionDefault).not.toBe(`${String(MARKER_LOCK_TIMEOUT_MS)}ms`);

        await acquireStoreCostLock(tx, randomUUID(), mode, {
          lockTimeoutMs: MARKER_LOCK_TIMEOUT_MS,
          straddles: NEVER_STRADDLES,
        });

        expect(await showLockTimeout(tx)).toBe(sessionDefault);
      }, TX_OPTIONS);
    },
  );
});
