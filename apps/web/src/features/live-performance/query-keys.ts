import { LIVE_ORDERS_CANCELLED_FILTER } from '@/lib/live-performance-links';
import { LIVE_PERFORMANCE_QUERY_ROOT } from '@/lib/live-performance-refresh';

// Query key factory for the live-performance feature. Mirrors
// features/orders/query-keys.ts so React Query invalidation reads consistently
// across the codebase. All keys are org + store scoped (the page is
// store-scoped) so switching store never reads another store's cache.

/**
 * The live orders feed's tabs, in display order. `cancelled` lists today's
 * cancelled orders; the other three (and `counts.all`) never include them.
 */
export const LIVE_ORDERS_FILTERS = [
  'all',
  'calculated',
  'pending',
  LIVE_ORDERS_CANCELLED_FILTER,
] as const;
export type LiveOrdersFilter = (typeof LIVE_ORDERS_FILTERS)[number];

/**
 * Stale window for the live queries. Realtime invalidation keeps the data
 * fresh on every relevant DB change; this only governs refetch-on-remount /
 * refocus between events, so a modest window avoids redundant fetches without
 * letting the surface go stale when Realtime is down (the health-gated polling
 * fallback covers that case).
 */
export const LIVE_QUERY_STALE_MS = 30_000;

/**
 * Polling-fallback cadence used while the Realtime channel is NOT delivering —
 * any health that is neither 'healthy' nor 'paused' (i.e. 'errored' OR the
 * 'connecting' handshake). When Realtime is delivering events we don't poll at
 * all (the subscription invalidates on every change); when 'paused' the tab is
 * hidden so nobody is watching. Matches the 10s tempo OrgSyncsProvider settled on
 * (a true fallback, not the primary freshness mechanism).
 */
export const LIVE_POLL_INTERVAL_MS = 10_000;

export const liveKeys = {
  // The shared root: cost and desi writes on other pages invalidate it.
  all: LIVE_PERFORMANCE_QUERY_ROOT,
  kpis: (orgId: string, storeId: string) => [...liveKeys.all, 'kpis', orgId, storeId] as const,
  chart: (orgId: string, storeId: string) => [...liveKeys.all, 'chart', orgId, storeId] as const,
  todayProducts: (orgId: string, storeId: string) =>
    [...liveKeys.all, 'today-products', orgId, storeId] as const,
  orders: (orgId: string, storeId: string, filter: LiveOrdersFilter = 'all') =>
    [...liveKeys.all, 'orders', orgId, storeId, filter] as const,
  bufferDetail: (orgId: string, storeId: string, bufferId: string) =>
    [...liveKeys.all, 'buffer-detail', orgId, storeId, bufferId] as const,
  notificationSummary: (orgId: string, storeId: string, source: 'orders' | 'buffer', id: string) =>
    [...liveKeys.all, 'notification-summary', orgId, storeId, source, id] as const,
};
