import type { components } from '@pazarsync/api-client';

import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';

export type PricingFacetsResponse = components['schemas']['ProductFacetsResponse'];

/**
 * Brand + category option lists for the pricing filter toolbar. Reuses the
 * store-scoped products `/facets` endpoint, whose brand/category counts only
 * include products with at least one variant in the default listing scope
 * (still in Trendyol's feed, not ARCHIVED). The pricing list applies the same
 * listing scope, so an archived or delisted variant appears in neither list.
 * The pricing list additionally keeps only calculable variants (cost, shipping
 * estimate and commission all known and a non-zero sale price; see the API's
 * deriveCalculable), so an option here can still lead to an empty pricing table.
 * Feature-local (not imported from features/products) to respect the feature
 * boundary; the shared contract is the generated `ProductFacetsResponse` schema.
 */
export async function listPricingFacets(
  orgId: string,
  storeId: string,
): Promise<PricingFacetsResponse> {
  const { data, error, response } = await apiClient.GET(
    '/v1/organizations/{orgId}/stores/{storeId}/products/facets',
    { params: { path: { orgId, storeId } } },
  );
  if (error !== undefined) throwApiError(error, response);
  return data;
}
