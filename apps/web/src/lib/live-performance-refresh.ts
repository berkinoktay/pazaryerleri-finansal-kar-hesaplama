import type { QueryClient } from '@tanstack/react-query';

import { todayImpactKeys } from '@/lib/today-order-impact/today-order-impact-keys';

/**
 * Query-key root of every live performance query. Shared because cost and desi
 * writes in other features (costs, products) must refresh the live page, and a
 * feature may not import another feature's key factory.
 */
export const LIVE_PERFORMANCE_QUERY_ROOT = ['live-performance'] as const;

/** One worker recompute tick (5 s) plus processing headroom; the second refresh picks up the new profit. */
export const LIVE_RECOMPUTE_SETTLE_MS = 8_000;

/**
 * Refreshes the live page after a seller-input write (a cost profile change or
 * a desi). The first pass shows the new input at once and also refreshes every
 * today's-order impact preview, so a note never shows a count older than the
 * last write; the second, after `LIVE_RECOMPUTE_SETTLE_MS`, picks up the profit
 * the worker recomputes on its next tick, which no realtime event announces.
 * The QueryClient outlives the calling component, so the timer needs no cleanup.
 */
export function refreshLivePerformance(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: LIVE_PERFORMANCE_QUERY_ROOT });
  void queryClient.invalidateQueries({ queryKey: todayImpactKeys.all });
  setTimeout(() => {
    void queryClient.invalidateQueries({ queryKey: LIVE_PERFORMANCE_QUERY_ROOT });
  }, LIVE_RECOMPUTE_SETTLE_MS);
}
