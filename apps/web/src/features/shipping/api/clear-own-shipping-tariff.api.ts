import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';

import type { OwnShippingTariff } from '../types/shipping.types';

/** The route's answer when the table is already empty (or never existed): nothing written. */
const NO_CONTENT = 204;

/**
 * DELETE /v1/organizations/{orgId}/stores/{storeId}/own-shipping-tariff
 *
 * Clears the table by appending an empty version and resolves the new current tariff, or
 * `null` when the route wrote nothing (`204`: the current version is already empty or the
 * store has none). A `204` is a success, not a missing body.
 */
export async function clearOwnShippingTariff(
  orgId: string,
  storeId: string,
): Promise<OwnShippingTariff | null> {
  const { data, error, response } = await apiClient.DELETE(
    '/v1/organizations/{orgId}/stores/{storeId}/own-shipping-tariff',
    { params: { path: { orgId, storeId } } },
  );
  if (error !== undefined) throwApiError(error, response);
  if (response.status === NO_CONTENT || data === undefined) return null;
  return data;
}
