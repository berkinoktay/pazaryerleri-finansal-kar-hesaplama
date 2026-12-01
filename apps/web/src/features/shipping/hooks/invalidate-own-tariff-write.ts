import type { QueryClient } from '@tanstack/react-query';

import { invalidateShippingDependentQueries } from '@/lib/shipping-dependent-query-roots';

import type { OwnShippingTariff } from '../types/shipping.types';

import { shippingKeys } from './use-shipping-carriers';

/**
 * Caches a write's answer as the store's current own tariff. Every write that writes answers
 * with the tariff it left current, so the section shows it without a refetch. A rename ends
 * here: it changes no price, so nothing that prices shipping goes stale. No own tariff write
 * touches the store's shipping config.
 */
export function cacheOwnTariffWrite(
  queryClient: QueryClient,
  storeId: string,
  tariff: OwnShippingTariff,
): void {
  queryClient.setQueryData(shippingKeys.ownTariff(storeId), tariff);
}

/**
 * After a write that can change prices (upload, clear): caches the answer and marks stale every
 * query whose numbers depend on the store's shipping tariff (the products list, product pricing
 * and the campaign families price shipping from the own tariff's current version on
 * OWN_CONTRACT). `null` is a clear that wrote nothing: there is no body to cache, so the tariff
 * is refetched instead, in case the cached one was out of date.
 */
export function applyOwnTariffPriceWrite(
  queryClient: QueryClient,
  storeId: string,
  tariff: OwnShippingTariff | null,
): void {
  if (tariff === null) {
    void queryClient.invalidateQueries({ queryKey: shippingKeys.ownTariff(storeId) });
  } else {
    cacheOwnTariffWrite(queryClient, storeId, tariff);
  }
  invalidateShippingDependentQueries(queryClient);
}
