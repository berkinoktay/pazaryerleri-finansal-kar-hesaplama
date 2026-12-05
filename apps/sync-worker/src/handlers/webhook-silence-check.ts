/**
 * Webhook silence check (hourly tick).
 *
 * Purpose: make a dead real-time ingest path visible. A store can look healthy
 * (this deployment holds a Trendyol webhook for it) while no delivery reaches the
 * receiver (a dead tunnel or ingress, a webhook disabled on Trendyol's side, or
 * deliveries the receiver rejects), and its orders then arrive only through the
 * hourly delta poll. Nothing else surfaces that, so it can go unnoticed for days.
 *
 * Candidates: every ACTIVE TRENDYOL store holding a webhook id that this
 * deployment may register a webhook for (`isWebhookRegistrationAllowed`, the
 * flag read once per tick). A gated PRODUCTION store whose markers the reconciler
 * has not cleared yet is left out: this deployment does not hold its webhook.
 * The webhook secret is NOT part of the candidacy: the API's 401 self-heal clears
 * only `webhookSecret` (the id stays) and the reconciler rotates a fresh one on
 * its next tick. A candidate without a secret is not judged on that tick, but it
 * keeps its hold and its warning state; a tick landing in that gap must not
 * restart the hold, or a store cycling through the self-heal would never mature.
 *
 * Maturity (hold period): a store is only judged once it has held its webhook
 * without interruption for a full window. The hold starts at the
 * `webhookActiveAt` this process reads on its first sighting of the store as a
 * candidate (or the tick's clock when that is null), so a store whose webhook
 * is already stable can be mature on the very first tick, and the hold does NOT
 * move afterwards. Later values of `webhookActiveAt` are not the measure: the
 * reconciler's register and update (secret rotation) paths and the API's
 * store-connect and webhook-secret rotation paths stamp it with the current time
 * every time they bind or rotate the webhook. A store stuck in a re-register
 * loop (the probe is off and the tunnel is dead, or the probe passes while
 * Trendyol's deliveries are answered with 500/401/429) would then never look old
 * enough, which is exactly the silent death this check exists to catch. The hold
 * ends when the store stops being a candidate (webhook id cleared, store no
 * longer ACTIVE or deleted, or gated out); a later candidacy starts a new one.
 * Known limit: the hold lives in process memory, so a worker restart reads it
 * again from the current `webhookActiveAt`; a store in a re-register loop on a
 * worker that restarts more often than once per window may never mature.
 *
 * Signal: a mature store is "silent" when no webhook event was received inside
 * the window although orders were placed during it and came in through the poll:
 * - `orders` rows by `order_date`, the instant the order was placed, NOT by
 *   `created_at`: a buffered order that graduates (day-end flush, cost entry,
 *   intake) is inserted into `orders` with `created_at` = the graduation time, so
 *   a quiet evening on a healthy store would look like new orders every night;
 * - live-performance buffer rows by the instant the order was placed, read from
 *   `mapped_order.orderDate` (the buffer's `order_date` column is a DATE), NOT
 *   by `created_at`: a sync writes rows for orders placed earlier (a newly
 *   connected store without costs buffers the day's earlier orders, placed
 *   before the webhook was held and so without any event). A row whose placement
 *   instant cannot be read is not counted. Only rows no webhook delivered count:
 *   no `webhook_events` row for the same (organization, store, platformOrderId).
 *   Since a mature store held its webhook before the window started, an order
 *   placed inside the window was placed while the webhook was held.
 * The real order count is used on purpose, NOT `sync_logs.records_processed`: the
 * hourly poll reports a non-zero processed count even on rounds that created no
 * order, so it cannot tell "orders came in through the poll" apart from "the poll
 * re-read old ones".
 *
 * Fire-once: a silent store is warned once per hold period instead of every hour
 * (a re-register loop must not raise a fresh warning each tick). The warning is
 * re-armed as soon as an event is seen inside the window again, and a new hold
 * period may warn anew.
 *
 * Errors are isolated per store: one store's failing query is logged and the
 * remaining stores are still checked. The caller (index.ts) wraps the whole tick
 * in a catch so a DB hiccup never crashes the worker. A tick that starts while
 * the previous one is still running returns at once (`tickInFlight`).
 */

import { prisma } from '@pazarsync/db';
import { Platform, StoreStatus, type StoreEnvironment } from '@pazarsync/db/enums';
import {
  WEBHOOK_REGISTER_PRODUCTION_STORES_ENV,
  isWebhookRegistrationAllowed,
} from '@pazarsync/marketplace';
import { syncLog } from '@pazarsync/sync-core';

const HOUR_MS = 60 * 60_000;
export const WEBHOOK_SILENCE_WINDOW_MS = 6 * HOUR_MS;
const SYNC_TYPE = 'webhook-silence-check';

// Process-local on purpose (see the module doc). Both are keyed by store id and
// hold epoch ms: when the current hold period started, and the hold period a
// warning was already issued for.
const heldSinceByStoreId = new Map<string, number>();
const warnedHeldSince = new Map<string, number>();

// Same-process overlap guard: a tick that outlasts its interval (or a manual
// call racing the scheduled one) makes the next call a no-op.
let tickInFlight = false;

interface SilenceCandidate {
  id: string;
  organizationId: string;
  environment: StoreEnvironment;
  webhookId: string | null;
  webhookActiveAt: Date | null;
  /** Whether the store holds a webhook secret right now (the ciphertext is not kept). */
  hasWebhookSecret: boolean;
}

interface StoreScope {
  organizationId: string;
  storeId: string;
}

export async function processWebhookSilenceCheck(now: Date = new Date()): Promise<void> {
  if (tickInFlight) return;
  tickInFlight = true;
  try {
    await runSilenceCheck(now);
  } finally {
    tickInFlight = false;
  }
}

async function runSilenceCheck(now: Date): Promise<void> {
  // Raw flag, read once per tick (same policy the reconciler applies).
  const registerProductionStores = process.env[WEBHOOK_REGISTER_PRODUCTION_STORES_ENV];
  const stores = await prisma.store.findMany({
    where: {
      platform: Platform.TRENDYOL,
      status: StoreStatus.ACTIVE,
      webhookId: { not: null },
    },
    select: {
      id: true,
      organizationId: true,
      environment: true,
      webhookId: true,
      webhookSecret: true,
      webhookActiveAt: true,
    },
  });
  const candidates = stores
    .filter((store) =>
      isWebhookRegistrationAllowed({ environment: store.environment, registerProductionStores }),
    )
    .map(
      (store): SilenceCandidate => ({
        id: store.id,
        organizationId: store.organizationId,
        environment: store.environment,
        webhookId: store.webhookId,
        webhookActiveAt: store.webhookActiveAt,
        hasWebhookSecret: store.webhookSecret !== null,
      }),
    );

  forgetStoresNoLongerHeld(new Set(candidates.map((store) => store.id)));

  const windowStart = new Date(now.getTime() - WEBHOOK_SILENCE_WINDOW_MS);

  for (const store of candidates) {
    // Recorded outside the try: a store whose queries fail keeps its hold.
    const heldSince = recordHoldStart(store, now);
    // The 401 self-heal gap: no judgement this tick, the hold and warning stay.
    if (!store.hasWebhookSecret) continue;
    try {
      await checkStore(store, heldSince, windowStart);
    } catch (err) {
      syncLog.error('webhook.silence-check-store-error', {
        syncType: SYNC_TYPE,
        storeId: store.id,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Ends the hold period (and its warning) of every store that is no longer a
 * candidate. A candidate whose secret is cleared is still in `candidateIds`.
 */
function forgetStoresNoLongerHeld(candidateIds: ReadonlySet<string>): void {
  for (const storeId of heldSinceByStoreId.keys()) {
    if (!candidateIds.has(storeId)) heldSinceByStoreId.delete(storeId);
  }
  for (const storeId of warnedHeldSince.keys()) {
    if (!candidateIds.has(storeId)) warnedHeldSince.delete(storeId);
  }
}

/**
 * The start of the store's hold period: the `webhookActiveAt` read on the first
 * sighting (or `now` when null), never moved afterwards.
 */
function recordHoldStart(store: SilenceCandidate, now: Date): number {
  const known = heldSinceByStoreId.get(store.id);
  if (known !== undefined) return known;
  const start = (store.webhookActiveAt ?? now).getTime();
  heldSinceByStoreId.set(store.id, start);
  return start;
}

async function checkStore(
  store: SilenceCandidate,
  heldSince: number,
  windowStart: Date,
): Promise<void> {
  // Too young to judge: a webhook held for less than a full window has not had
  // the time to prove itself.
  if (heldSince > windowStart.getTime()) return;

  const scope: StoreScope = { organizationId: store.organizationId, storeId: store.id };

  const lastEvent = await prisma.webhookEvent.findFirst({
    where: scope,
    orderBy: { receivedAt: 'desc' },
    select: { receivedAt: true },
  });
  if (lastEvent !== null && lastEvent.receivedAt >= windowStart) {
    // Healthy: deliveries are arriving. Re-arm the warning for a later silence.
    warnedHeldSince.delete(store.id);
    return;
  }
  // Already warned for this hold period: stay quiet until events come back.
  if (warnedHeldSince.get(store.id) === heldSince) return;

  // Orders and buffer rows both by placement instant (see the module doc:
  // graduation and a later sync stamp created_at with their own time).
  const [orderCount, pollBufferCount] = await Promise.all([
    prisma.order.count({ where: { ...scope, orderDate: { gte: windowStart } } }),
    countPollBufferRows(scope, windowStart),
  ]);
  const ordersInWindow = orderCount + pollBufferCount;

  // No order in the window: silence proves nothing (the store may simply have
  // had no sales), so there is no evidence either way.
  if (ordersInWindow === 0) return;

  syncLog.warn('webhook.realtime-silent', {
    syncType: SYNC_TYPE,
    storeId: store.id,
    environment: store.environment,
    webhookId: store.webhookId,
    windowHours: WEBHOOK_SILENCE_WINDOW_MS / HOUR_MS,
    ordersInWindow,
    lastEventAt: lastEvent?.receivedAt.toISOString() ?? null,
    heldSince: new Date(heldSince).toISOString(),
    webhookActiveAt: store.webhookActiveAt?.toISOString() ?? null,
    hint: 'No webhook delivery reached this store during the window although orders were placed and this deployment holds a Trendyol webhook for it. Check the tunnel or ingress (PUBLIC_API_BASE_URL), the API webhook receiver and the webhook status on Trendyol.',
  });
  warnedHeldSince.set(store.id, heldSince);
}

/**
 * Buffer rows for orders placed inside the window that the poll brought in: rows
 * without any webhook event for the same (organization, store, platformOrderId).
 * Both sides key the order by the stringified shipment package id. A row is
 * written after its order was placed, so filtering on `created_at` first only
 * narrows the scan; the placement instant decides.
 */
async function countPollBufferRows(scope: StoreScope, windowStart: Date): Promise<number> {
  const createdInWindow = await prisma.livePerformanceBuffer.findMany({
    where: { ...scope, createdAt: { gte: windowStart } },
    select: { platformOrderId: true, mappedOrder: true },
  });
  const bufferRows = createdInWindow.filter((row) => {
    const placedAt = readBufferOrderPlacedAt(row.mappedOrder);
    return placedAt !== null && placedAt >= windowStart;
  });
  if (bufferRows.length === 0) return 0;

  const deliveredRows = await prisma.webhookEvent.findMany({
    where: { ...scope, platformOrderId: { in: bufferRows.map((row) => row.platformOrderId) } },
    select: { platformOrderId: true },
    distinct: ['platformOrderId'],
  });
  const delivered = new Set(deliveredRows.map((row) => row.platformOrderId));
  return bufferRows.filter((row) => !delivered.has(row.platformOrderId)).length;
}

/**
 * The instant the order was placed, read from a buffer row's `mapped_order` JSON
 * (`orderDate`, stored as an ISO string). Null when it is absent or not a
 * parseable date, so the caller leaves the row out.
 */
function readBufferOrderPlacedAt(mappedOrder: unknown): Date | null {
  if (typeof mappedOrder !== 'object' || mappedOrder === null || !('orderDate' in mappedOrder)) {
    return null;
  }
  const raw = mappedOrder.orderDate;
  if (typeof raw !== 'string') return null;
  const placedAt = new Date(raw);
  return Number.isNaN(placedAt.getTime()) ? null : placedAt;
}
