import type { QueryClient } from '@tanstack/react-query';

import {
  invalidateOrderProfitQueries,
  invalidateShippingDependentQueries,
} from '@/lib/shipping-dependent-query-roots';

import type { OwnShippingTariff } from '../types/shipping.types';

import { shippingKeys } from './use-shipping-carriers';

/**
 * Caches a write's answer as the store's current own tariff. Every write that writes answers
 * with the tariff it left current, so the section shows it without a refetch. No own tariff
 * write touches the store's shipping config.
 */
function cacheOwnTariffWrite(
  queryClient: QueryClient,
  storeId: string,
  tariff: OwnShippingTariff,
): void {
  queryClient.setQueryData(shippingKeys.ownTariff(storeId), tariff);
}

/**
 * After a rename: caches the answer and marks the order profit queries stale. A rename changes
 * no price, so nothing that prices shipping from the current table goes stale; but it writes a
 * new version, an order's shipping lines record the version that priced them, and the API
 * recomputes the seller-agreement orders the write reaches.
 */
export function applyOwnTariffRename(
  queryClient: QueryClient,
  storeId: string,
  tariff: OwnShippingTariff,
): void {
  cacheOwnTariffWrite(queryClient, storeId, tariff);
  invalidateOrderProfitQueries(queryClient);
}

/**
 * After a write that can change prices (upload, clear): caches the answer and marks stale every
 * query whose numbers depend on the store's shipping tariff (the products list, product pricing
 * and the campaign families price shipping from the own tariff's current version on
 * OWN_CONTRACT) and every query that shows an order's profit (a seller-agreement order is
 * priced from the own tariff). `null` is a clear that wrote nothing: there is no body to cache,
 * so the tariff is refetched instead, in case the cached one was out of date.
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
  invalidateOrderProfitQueries(queryClient);
}
