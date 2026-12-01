import type { QueryClient } from '@tanstack/react-query';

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
