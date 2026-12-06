import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';

import type { ClearQuickCostResponse } from '../types/cost-profile.types';

export interface ClearQuickCostArgs {
  orgId: string;
  variantIds: string[];
}

export type { ClearQuickCostResponse };

/** Removes the quick amount link of the listed variants (a VARIANTS target). */
export async function clearQuickCost(args: ClearQuickCostArgs): Promise<ClearQuickCostResponse> {
  const { orgId, variantIds } = args;
  const { data, error, response } = await apiClient.POST(
    '/v1/organizations/{orgId}/quick-costs/clear',
    {
      params: { path: { orgId } },
      body: { target: { kind: 'VARIANTS', variantIds } },
    },
  );
  if (error !== undefined) throwApiError(error, response);
  return data;
}
