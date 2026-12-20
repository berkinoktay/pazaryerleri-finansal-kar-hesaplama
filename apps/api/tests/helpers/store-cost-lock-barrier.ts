import { acquireStoreCostLock } from '@pazarsync/profit';

import { prisma } from './db';

/**
 * Store cost lock barrier for concurrency tests: a test transaction holds the store
 * cost lock, the writers under test are seen waiting on it in pg_locks, then the lock
 * is released, so every writer starts from the same state and they serialize.
 */

/** The holder transaction's own timeout: well past every wait in the test. */
const HOLDER_TX_OPTIONS = { maxWait: 5_000, timeout: 30_000 } as const;
/** How long the test waits for the writers to show up as waiters in pg_locks. */
const WAITER_DEADLINE_MS = 5_000;
const WAITER_POLL_MS = 25;

const NEVER_STRADDLES = (): boolean => false;

export interface HeldStoreCostLock {
  /** The backend pid of the holder transaction. */
  readonly pid: number;
  /** Opens the gate and waits for the holder to commit. */
  readonly release: () => Promise<void>;
}

/**
 * Opens a transaction on another pooled connection, takes the store cost lock of
 * `storeId` EXCLUSIVE and keeps it until `release`.
 */
export async function holdStoreCostLock(storeId: string): Promise<HeldStoreCostLock> {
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
    const backend = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    signalHeld(backend[0]?.pid ?? -1);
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

/** Ungranted advisory lock requests on the exact lock the holder `pid` has granted. */
async function waitersOnHeldLock(holderPid: number): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
    SELECT count(*)::int AS waiting
      FROM pg_locks w
      JOIN pg_locks h
        ON h.locktype = 'advisory'
       AND h.granted
       AND h.pid = ${holderPid}
       AND w.database = h.database
       AND w.classid = h.classid
       AND w.objid = h.objid
       AND w.objsubid = h.objsubid
     WHERE w.locktype = 'advisory'
       AND NOT w.granted`;
  return rows[0]?.waiting ?? 0;
}

/** Resolves once `count` writers wait on the held lock; fails past the deadline. */
export async function waitUntilWaitersOn(holderPid: number, count: number): Promise<void> {
  const deadline = Date.now() + WAITER_DEADLINE_MS;
  while (Date.now() < deadline) {
    if ((await waitersOnHeldLock(holderPid)) >= count) return;
    await new Promise<void>((resolve) => setTimeout(resolve, WAITER_POLL_MS));
  }
  throw new Error(`fewer than ${String(count)} writers waited on the held store cost lock`);
}
