/**
 * The one transaction shape every seller cost write runs in (cost entry redesign, slice
 * 1, spec 7.6): the store cost lock EXCLUSIVE first, then the write, under
 * `SELLER_INPUT_TX_OPTIONS`.
 *
 * A transaction that straddles a business-day end (`StoreCostLockStraddleError`) runs
 * once more with a fresh start instant; a second straddle is a 503 `COST_WRITE_BUSY`. A
 * lock wait past its bound, a deadlock or a transaction or pool timeout is the same 503
 * (`throwIfCostWriteBusy`). Every other error leaves as the same instance, so the
 * service-level catches (e.g. P2002 to `CostProfileNameTakenError`) keep working.
 *
 * `work` may run twice, so it must have no side effect outside `tx`.
 */

import { prisma, type Prisma } from '@pazarsync/db';
import {
  acquireStoreCostLock,
  StoreCostLockStraddleError,
  type StoreCostLockOptions,
} from '@pazarsync/profit';
import { SELLER_INPUT_TX_OPTIONS } from '@pazarsync/utils';

import { COST_WRITE_BUSY_RETRY_AFTER_SECONDS } from '../config/cost-write-limits';
import { CostWriteBusyError } from './errors';
import { throwIfCostWriteBusy } from './map-transaction-error';

/** One straddle reruns the transaction; the attempt after it may not straddle again. */
const STRADDLE_ATTEMPTS = 2;

/**
 * Runs `work` in a transaction that takes the store cost lock of `storeId` EXCLUSIVE as
 * its first statements, and returns `work`'s value once the transaction commits.
 * `options` bounds the lock wait and swaps the straddle predicate (tests only).
 */
export async function runStoreCostWrite<T>(
  storeId: string,
  work: (tx: Prisma.TransactionClient) => Promise<T>,
  options?: StoreCostLockOptions,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await prisma.$transaction(async (tx) => {
        await acquireStoreCostLock(tx, storeId, 'EXCLUSIVE', options);
        return work(tx);
      }, SELLER_INPUT_TX_OPTIONS);
    } catch (err) {
      if (err instanceof StoreCostLockStraddleError) {
        if (attempt < STRADDLE_ATTEMPTS) continue;
        throw new CostWriteBusyError(COST_WRITE_BUSY_RETRY_AFTER_SECONDS);
      }
      throwIfCostWriteBusy(err);
      throw err;
    }
  }
}
