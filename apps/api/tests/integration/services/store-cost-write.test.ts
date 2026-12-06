/**
 * Integration tests for `runStoreCostWrite` (cost entry redesign, slice 1, T2): every
 * seller cost write runs in one transaction that takes the store cost lock EXCLUSIVE
 * first. A straddle of a business-day end reruns the transaction once; a second straddle,
 * a lock wait past its bound, a deadlock or a transaction timeout is a 503
 * `CostWriteBusyError`; every other error leaves as the same instance.
 *
 * The held-lock case uses a barrier: a holder transaction takes the lock and parks on a
 * gate until the writer has failed, and the writer's 55P03 proves it waited on it. The
 * straddle cases swap the predicate through the test seam, so no case depends on the
 * real midnight.
 *
 * Requires: `supabase start` + `pnpm db:test-setup` before running.
 */

import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma, type Prisma } from '@pazarsync/db';
import { acquireStoreCostLock } from '@pazarsync/profit';
import { syncLog } from '@pazarsync/sync-core';
import { SELLER_INPUT_LOCK_TIMEOUT_MS } from '@pazarsync/utils';

import { COST_WRITE_BUSY_RETRY_AFTER_SECONDS } from '@/config/cost-write-limits';
import { CostProfileNotFoundError, CostWriteBusyError } from '@/lib/errors';
import { runStoreCostWrite } from '@/lib/store-cost-write';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createOrganization, createStore } from '../../helpers/factories';

/** The holder transaction's own timeout: well past every wait in the test. */
const HOLDER_TX_OPTIONS = { maxWait: 5_000, timeout: 30_000 } as const;
/** The short server-side bound of the held-lock case. */
const TEST_LOCK_TIMEOUT_MS = 200;
/** Transaction start, round trips and scheduling on top of the server-side bound. */
const LOCK_TIMEOUT_SLACK_MS = 2_000;
const LOCK_NOT_AVAILABLE_SQLSTATE = '55P03';
const RENAMED_STORE_NAME = 'Renamed Store';

const NEVER_STRADDLES = (): boolean => false;

/** The modes of the advisory locks backend `pid` holds (granted). */
async function grantedAdvisoryModes(db: Prisma.TransactionClient, pid: number): Promise<string[]> {
  const rows = await db.$queryRaw<Array<{ mode: string }>>`
    SELECT mode FROM pg_locks WHERE pid = ${pid} AND locktype = 'advisory' AND granted`;
  return rows.map((row) => row.mode);
}

async function backendPid(db: Prisma.TransactionClient): Promise<number> {
  const rows = await db.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
  const pid = rows[0]?.pid;
  if (pid === undefined) throw new Error('pg_backend_pid returned no row');
  return pid;
}

/**
 * Ungranted advisory lock requests in this test file's database. Advisory locks carry
 * their database, and each test worker has its own clone, so other files never count.
 */
async function waitingAdvisoryCountInDatabase(): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
    SELECT count(*)::int AS waiting
      FROM pg_locks
     WHERE locktype = 'advisory'
       AND NOT granted
       AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
  return rows[0]?.waiting ?? 0;
}

interface HeldStoreCostLock {
  /** The backend pid of the holder transaction. */
  readonly pid: number;
  /** Opens the gate and waits for the holder to commit. */
  readonly release: () => Promise<void>;
}

/**
 * Opens a transaction on another pooled connection, takes the store cost lock of
 * `storeId` EXCLUSIVE and keeps it until `release`.
 */
async function holdStoreCostLock(storeId: string): Promise<HeldStoreCostLock> {
  let signalHeld: (pid: number) => void = () => undefined;
  const held = new Promise<number>((resolve) => {
    signalHeld = resolve;
  });
  let openGate: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  const holder = prisma.$transaction(async (tx) => {
    await acquireStoreCostLock(tx, storeId, 'EXCLUSIVE', { straddles: NEVER_STRADDLES });
    signalHeld(await backendPid(tx));
    await gate;
  }, HOLDER_TX_OPTIONS);
  try {
    const pid = await Promise.race([
      held,
      holder.then(() => {
        throw new Error('the holder transaction ended before it took the lock');
      }),
    ]);
    return {
      pid,
      release: async () => {
        openGate();
        await holder;
      },
    };
  } catch (err) {
    // Ends the holder before the next test truncates; the first failure is the one reported.
    openGate();
    await holder.catch(() => undefined);
    throw err;
  }
}

describe('runStoreCostWrite', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('commits the write and returns the value of work, with the store cost lock held while work runs', async () => {
    const org = await createOrganization();
    const store = await createStore(org.id);

    const result = await runStoreCostWrite(store.id, async (tx) => {
      const modes = await grantedAdvisoryModes(tx, await backendPid(tx));
      const updated = await tx.store.updateMany({
        where: { id: store.id, organizationId: org.id },
        data: { name: RENAMED_STORE_NAME },
      });
      return { modes, count: updated.count };
    });

    expect(result).toEqual({ modes: ['ExclusiveLock'], count: 1 });
    const reread = await prisma.store.findFirst({
      where: { id: store.id, organizationId: org.id },
      select: { name: true },
    });
    expect(reread?.name).toBe(RENAMED_STORE_NAME);
  });

  it('lets a CostProfileNotFoundError thrown by work leave as the same instance and rolls the write back', async () => {
    const org = await createOrganization();
    const store = await createStore(org.id);
    const notFound = new CostProfileNotFoundError(randomUUID());

    await expect(
      runStoreCostWrite(store.id, async (tx) => {
        await tx.store.updateMany({
          where: { id: store.id, organizationId: org.id },
          data: { name: RENAMED_STORE_NAME },
        });
        throw notFound;
      }),
    ).rejects.toBe(notFound);

    const reread = await prisma.store.findFirst({
      where: { id: store.id, organizationId: org.id },
      select: { name: true },
    });
    expect(reread?.name).toBe(store.name);
  });

  it('reruns the transaction once after one straddle: work runs once and its value is returned', async () => {
    const straddles = vi
      .fn<(txStart: Date, clockNow: Date) => boolean>()
      .mockReturnValueOnce(true)
      .mockReturnValue(false);
    const work = vi.fn((_tx: Prisma.TransactionClient) => Promise.resolve('written'));

    const result = await runStoreCostWrite(randomUUID(), work, { straddles });

    expect(result).toBe('written');
    expect(straddles).toHaveBeenCalledTimes(2);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('answers CostWriteBusyError after a second straddle, without ever running work', async () => {
    const straddles = vi.fn<(txStart: Date, clockNow: Date) => boolean>(() => true);
    const work = vi.fn((_tx: Prisma.TransactionClient) => Promise.resolve('written'));

    const error = await runStoreCostWrite(randomUUID(), work, { straddles }).then(
      () => null,
      (err: unknown) => err,
    );

    expect(error).toBeInstanceOf(CostWriteBusyError);
    if (!(error instanceof CostWriteBusyError)) return;
    expect(error.retryAfterSeconds).toBe(COST_WRITE_BUSY_RETRY_AFTER_SECONDS);
    expect(straddles).toHaveBeenCalledTimes(2);
    expect(work).not.toHaveBeenCalled();
  });

  it('answers CostWriteBusyError within the lock timeout plus slack while another transaction holds the store lock', async () => {
    const warnSpy = vi.spyOn(syncLog, 'warn').mockImplementation(() => undefined);
    const storeId = randomUUID();
    const work = vi.fn((_tx: Prisma.TransactionClient) => Promise.resolve('written'));
    let held: HeldStoreCostLock | undefined;
    try {
      held = await holdStoreCostLock(storeId);

      const startedAt = performance.now();
      const error = await runStoreCostWrite(storeId, work, {
        lockTimeoutMs: TEST_LOCK_TIMEOUT_MS,
        straddles: NEVER_STRADDLES,
      }).then(
        () => null,
        (err: unknown) => err,
      );
      const elapsedMs = performance.now() - startedAt;

      expect(error).toBeInstanceOf(CostWriteBusyError);
      expect(work).not.toHaveBeenCalled();
      // The writer waited on the held lock and hit the bound it was given, well before
      // the default bound would have fired.
      expect(warnSpy).toHaveBeenCalledWith('cost-write.busy', {
        sqlState: LOCK_NOT_AVAILABLE_SQLSTATE,
      });
      expect(elapsedMs).toBeGreaterThanOrEqual(TEST_LOCK_TIMEOUT_MS);
      expect(elapsedMs).toBeLessThan(TEST_LOCK_TIMEOUT_MS + LOCK_TIMEOUT_SLACK_MS);
      expect(TEST_LOCK_TIMEOUT_MS + LOCK_TIMEOUT_SLACK_MS).toBeLessThan(
        SELLER_INPUT_LOCK_TIMEOUT_MS,
      );

      // The refused writer left no waiter behind, and the holder still holds its lock.
      expect(await waitingAdvisoryCountInDatabase()).toBe(0);
      expect(await grantedAdvisoryModes(prisma, held.pid)).toEqual(['ExclusiveLock']);
    } finally {
      if (held !== undefined) await held.release();
    }
  });
});
