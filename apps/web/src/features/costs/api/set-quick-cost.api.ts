import { apiClient } from '@/lib/api-client/browser';
import { throwApiError } from '@/lib/api-error';

import type { SetQuickCostResponse } from '../types/cost-profile.types';

/**
 * The variants a quick-cost write reaches. The web sends listed variants only;
 * the backend's PRODUCT target (every variant of one product) has no web caller.
 */
export type QuickCostTarget = { kind: 'VARIANTS'; variantIds: string[] };

export interface SetQuickCostArgs {
  orgId: string;
  target: QuickCostTarget;
  /** VAT-included purchase cost per unit, a decimal string with at most two fraction digits. */
  amountGross: string;
  /** Omitted: the server applies each target's default rate (`defaultQuickVatRate`). */
  vatRate?: number;
  /** True only after the seller chose to detach the targets from their purchase cost profiles. */
  detachPurchaseProfiles: boolean;
}

export type { SetQuickCostResponse };

export async function setQuickCost(args: SetQuickCostArgs): Promise<SetQuickCostResponse> {
  const { orgId, target, amountGross, vatRate, detachPurchaseProfiles } = args;
  const { data, error, response } = await apiClient.PUT('/v1/organizations/{orgId}/quick-costs', {
    params: { path: { orgId } },
    // Built field by field: hook variables carry wire-invisible extras. An omitted
    // vatRate is left out of the body so the server applies its default rate.
    body: {
      target,
      amountGross,
      detachPurchaseProfiles,
      ...(vatRate === undefined ? {} : { vatRate }),
    },
  });
  if (error !== undefined) throwApiError(error, response);
  return data;
}
