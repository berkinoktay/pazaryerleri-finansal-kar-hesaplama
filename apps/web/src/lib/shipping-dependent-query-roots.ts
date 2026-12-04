import type { QueryClient } from '@tanstack/react-query';

import {
  LIVE_PERFORMANCE_QUERY_ROOT,
  LIVE_RECOMPUTE_SETTLE_MS,
} from '@/lib/live-performance-refresh';

/**
 * Root keys of every query whose numbers depend on the store's shipping tariff: the products
 * list (its shipping estimate and estimated profit), product pricing, and the six campaign
 * families (their scenario profits price shipping from the store's tariff). A shipping write
 * that can change a price (the store's shipping config; an own shipping tariff upload or clear,
 * not a rename) marks them all stale.
 *
 * Written out rather than imported: a shared module never reaches into a feature, and a
 * feature never imports another feature's key factory. A unit test pins each entry to the
 * owning feature's `keys.all`, so a renamed root fails there.
 */
export const SHIPPING_DEPENDENT_QUERY_ROOTS = [
  ['products'],
  ['product-pricing'],
  ['marketplace-campaigns'],
  ['flash-products'],
  ['discount-lists'],
  ['advantage-tariffs'],
  ['commission-tariffs'],
  ['plus-commission-tariffs'],
] as const;

/** Marks stale every query under {@link SHIPPING_DEPENDENT_QUERY_ROOTS}. */
export function invalidateShippingDependentQueries(queryClient: QueryClient): void {
  for (const root of SHIPPING_DEPENDENT_QUERY_ROOTS) {
    void queryClient.invalidateQueries({ queryKey: root });
  }
}

/**
 * Root keys of every query that shows an order's profit: the orders page (list, summary and
 * detail) and live performance. A seller-agreement order is priced from the own shipping
 * tariff, so every own tariff write (upload, clear, and a rename too, since an order's shipping
 * lines record the version that priced them) makes the API recompute today's and the waiting
 * orders, and these go stale. The store's shipping config never does: it decides only the
 * screens without an order.
 *
 * Written out like {@link SHIPPING_DEPENDENT_QUERY_ROOTS} (the live root is the shared one the
 * live feature's keys build on); a unit test pins each entry to the owning feature's `keys.all`.
 */
export const ORDER_PROFIT_QUERY_ROOTS = [['orders'], LIVE_PERFORMANCE_QUERY_ROOT] as const;

/**
 * Marks stale every query under {@link ORDER_PROFIT_QUERY_ROOTS}, now and once more after
 * `LIVE_RECOMPUTE_SETTLE_MS`. The write only queues the affected orders; the worker recomputes
 * their profit on its next tick, which no realtime event announces on the orders page, so the
 * second pass picks up the new profit (same pattern as `refreshLivePerformance`). The
 * QueryClient outlives the calling component, so the timer needs no cleanup.
 */
export function invalidateOrderProfitQueries(queryClient: QueryClient): void {
  const invalidate = (): void => {
    for (const root of ORDER_PROFIT_QUERY_ROOTS) {
      void queryClient.invalidateQueries({ queryKey: root });
    }
  };
  invalidate();
  setTimeout(invalidate, LIVE_RECOMPUTE_SETTLE_MS);
}
