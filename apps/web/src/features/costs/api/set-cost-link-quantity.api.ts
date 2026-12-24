import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';

import type { CostLinkQuantityResponse } from '../types/cost-profile.types';

export interface SetCostLinkQuantityArgs {
  orgId: string;
  variantId: string;
  profileId: string;
  /** How many of the profile's unit the product contains, from 1 to `MAX_COST_LINK_QUANTITY`. */
  quantity: number;
}

export type { CostLinkQuantityResponse };

/**
 * Changes the quantity of one existing purchase cost link. The route never creates a link and
 * never removes a quick amount: a pair that is not linked (any more) answers 404.
 */
export async function setCostLinkQuantity(
  args: SetCostLinkQuantityArgs,
): Promise<CostLinkQuantityResponse> {
  const { orgId, variantId, profileId, quantity } = args;
  const { data, error, response } = await apiClient.PATCH(
    '/v1/organizations/{orgId}/variants/{variantId}/cost-profiles/{profileId}',
    {
      params: { path: { orgId, variantId, profileId } },
      body: { quantity },
    },
  );
  if (error !== undefined) throwApiError(error, response);
  return data;
}
