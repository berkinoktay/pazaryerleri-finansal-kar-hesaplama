import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';

import type { AttachResponse } from '../types/cost-profile.types';

export interface AttachCostProfilesArgs {
  orgId: string;
  profileIds: string[];
  variantIds: string[];
  /**
   * How many of the profile's unit each variant contains. Omitted: a new link gets 1 and an
   * existing link keeps its quantity. Sent: every listed link gets it. Only for purchase cost
   * profiles: the server refuses it with an extra expense profile in the set.
   */
  quantity?: number;
}

export type { AttachResponse };

export async function attachCostProfiles(args: AttachCostProfilesArgs): Promise<AttachResponse> {
  const { orgId, profileIds, variantIds, quantity } = args;
  const { data, error, response } = await apiClient.POST(
    '/v1/organizations/{orgId}/cost-profile-attachments/attach',
    {
      params: { path: { orgId } },
      // Built field by field: hook variables carry a wire-invisible extra. An omitted
      // quantity is left out of the body so the server keeps the existing links' quantities.
      body: { profileIds, variantIds, ...(quantity === undefined ? {} : { quantity }) },
    },
  );
  if (error !== undefined) throwApiError(error, response);
  return data;
}
