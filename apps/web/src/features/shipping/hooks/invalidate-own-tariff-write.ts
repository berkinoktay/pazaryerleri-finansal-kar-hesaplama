import type { QueryClient } from '@tanstack/react-query';

import { invalidateShippingDependentQueries } from '@/lib/shipping-dependent-query-roots';

import { shippingKeys } from './use-shipping-carriers';

/**
 * What every own tariff write (upload, clear, rename) marks stale: the tariff itself, the
 * store's shipping config, and every query whose numbers depend on the store's shipping tariff
 * (the products list, product pricing and the campaign families price shipping from the own
 * tariff's current version on OWN_CONTRACT).
 */
export function invalidateAfterOwnTariffWrite(queryClient: QueryClient, storeId: string): void {
  void queryClient.invalidateQueries({ queryKey: shippingKeys.ownTariff(storeId) });
  void queryClient.invalidateQueries({ queryKey: shippingKeys.config(storeId) });
  invalidateShippingDependentQueries(queryClient);
}
