'use client';

import { useQuery, type UseQueryResult } from '@tanstack/react-query';

import { getOwnShippingTariff } from '../api/get-own-shipping-tariff.api';
import type { OwnShippingTariff } from '../types/shipping.types';

import { shippingKeys } from './use-shipping-carriers';

/**
 * Fetches the store's current own shipping tariff (version, VAT rate, rows). Errors go to the
 * global toast; the section renders its own load-error line as well.
 */
export function useOwnShippingTariff(
  orgId: string,
  storeId: string,
): UseQueryResult<OwnShippingTariff> {
  return useQuery<OwnShippingTariff>({
    queryKey: shippingKeys.ownTariff(storeId),
    queryFn: () => getOwnShippingTariff(orgId, storeId),
  });
}
