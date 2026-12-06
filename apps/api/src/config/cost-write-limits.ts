/**
 * Seller cost write limits. Single source of truth for the numbers the cost writers
 * apply (cost entry redesign, slice 1), so the policy reads in one place instead of as
 * magic numbers inside services and routes. Every value here is API-only.
 */

import { ATTACHMENT_VARIANT_IDS_MAX } from '../validators/cost-profile-attachment.validator';

/**
 * `Retry-After` value (seconds) sent with 503 COST_WRITE_BUSY. A cost write holds the
 * store cost lock for one short transaction, usually well under a second, so a waiter
 * only reaches its lock bound (`SELLER_INPUT_LOCK_TIMEOUT_MS`) behind an unusually slow
 * holder, a deadlock or a straddled day end; by the time the seller acts on the toast the
 * writer ahead has committed or been cut off by its own transaction timeout. A longer
 * value would only delay the common case.
 */
export const COST_WRITE_BUSY_RETRY_AFTER_SECONDS = 2;

/**
 * The most variants one quick-cost set or clear may target: the most ids a VARIANTS
 * target carries, and the most variants a PRODUCT target may resolve to. It is the
 * attach routes' variant id bound itself, not a copy: the today-order impact preview
 * runs under that same bound, so every quick-cost selection fits its preview and one
 * bulk selection fits both writes. Keep the two together. Every statement of the write
 * is set based, so this bounds the work held under the store cost lock, not the
 * statement count.
 */
export const QUICK_COST_MAX_VARIANTS = ATTACHMENT_VARIANT_IDS_MAX;
