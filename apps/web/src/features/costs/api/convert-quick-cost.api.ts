import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';

import type { CostProfile } from '../types/cost-profile.types';

export interface ConvertQuickCostArgs {
  orgId: string;
  /** The variant whose quick amount becomes a profile. */
  variantId: string;
  /** The profile's name; the API trims it. */
  name: string;
}

/**
 * Turns a variant's quick amount into a named cost profile, in place: the variant stays
 * linked to it and its price history stays. Returns the profile under its new name.
 */
export async function convertQuickCost(args: ConvertQuickCostArgs): Promise<CostProfile> {
  const { orgId, variantId, name } = args;
  const { data, error, response } = await apiClient.POST(
    '/v1/organizations/{orgId}/quick-costs/convert',
    { params: { path: { orgId } }, body: { variantId, name } },
  );
  if (error !== undefined) throwApiError(error, response);
  return data;
}
