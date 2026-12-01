import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';

import type { OwnShippingTariff } from '../types/shipping.types';

/**
 * GET /v1/organizations/{orgId}/stores/{storeId}/own-shipping-tariff
 *
 * Returns the store's current own shipping tariff: the current version (null when the store
 * never had one), the VAT rate in force for shipping (null when none) and the rows ascending by
 * desi, each with its VAT-excluded price and the backend-computed VAT-included price.
 */
export async function getOwnShippingTariff(
  orgId: string,
  storeId: string,
): Promise<OwnShippingTariff> {
  const { data, error, response } = await apiClient.GET(
    '/v1/organizations/{orgId}/stores/{storeId}/own-shipping-tariff',
    { params: { path: { orgId, storeId } } },
  );
  if (error !== undefined) throwApiError(error, response);
  return data;
}
