import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';

import type { OwnShippingTariff } from '../types/shipping.types';

/**
 * PATCH /v1/organizations/{orgId}/stores/{storeId}/own-shipping-tariff
 *
 * Renames the tariff (a new version carrying the current rows under the new title; the same
 * title is a no-op) and resolves the current tariff. `null`, or a title empty after trimming,
 * clears the title.
 */
export async function renameOwnShippingTariff(
  orgId: string,
  storeId: string,
  title: string | null,
): Promise<OwnShippingTariff> {
  const { data, error, response } = await apiClient.PATCH(
    '/v1/organizations/{orgId}/stores/{storeId}/own-shipping-tariff',
    { params: { path: { orgId, storeId } }, body: { title } },
  );
  if (error !== undefined) throwApiError(error, response);
  return data;
}
