import type { components } from '@pazarsync/api-client';

import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';

/** The change to preview: a cost profile edit or archive, a cost detach, or a desi clear. */
export type TodayOrderImpactChange = components['schemas']['TodayOrderImpactChange'];
/** How many of today's orders the change recalculates or leaves not calculable. */
export type TodayOrderImpact = components['schemas']['TodayOrderImpact'];

export interface PreviewTodayOrderImpactArgs {
  orgId: string;
  storeId: string;
  change: TodayOrderImpactChange;
}

/**
 * Read-only preview of the change's reach among today's orders. Shared by the
 * costs and products features (a desi clear is not a cost primitive), so it
 * lives in the shared layer instead of a feature slice.
 */
export async function previewTodayOrderImpact(
  args: PreviewTodayOrderImpactArgs,
): Promise<TodayOrderImpact> {
  const { orgId, storeId, change } = args;
  const { data, error, response } = await apiClient.POST(
    '/v1/organizations/{orgId}/stores/{storeId}/live-performance/today-order-impact',
    {
      params: { path: { orgId, storeId } },
      body: change,
    },
  );
  if (error !== undefined) throwApiError(error, response);
  return data;
}
