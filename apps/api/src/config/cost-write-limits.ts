/**
 * Seller cost write limits. Single source of truth for the numbers the cost writers
 * apply (cost entry redesign, slice 1), so the policy reads in one place instead of as
 * magic numbers inside services and routes. Every value here is API-only.
 */

/**
 * `Retry-After` value (seconds) sent with 503 COST_WRITE_BUSY. A cost write holds the
 * store cost lock for one short transaction, usually well under a second, so a waiter
 * only reaches its lock bound (`SELLER_INPUT_LOCK_TIMEOUT_MS`) behind an unusually slow
 * holder, a deadlock or a straddled day end; by the time the seller acts on the toast the
 * writer ahead has committed or been cut off by its own transaction timeout. A longer
 * value would only delay the common case.
 */
export const COST_WRITE_BUSY_RETRY_AFTER_SECONDS = 2;
