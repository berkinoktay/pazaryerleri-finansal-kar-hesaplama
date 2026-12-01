'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { invalidateShippingDependentQueries } from '@/lib/shipping-dependent-query-roots';

import { updateShippingConfig } from '../api/update-shipping-config.api';
import type { ShippingConfig, UpdateShippingConfigInput } from '../types/shipping.types';

import { shippingKeys } from './use-shipping-carriers';

/**
 * Mutation hook for changing a store's shipping configuration.
 *
 * Invalidation matrix (spec section 7.6):
 *   - shipping.config(storeId)       - refresh the form's source of truth
 *   - SHIPPING_DEPENDENT_QUERY_ROOTS - the products list, product pricing
 *                                      and the campaign families price
 *                                      shipping from the carrier choice
 *                                      (or the own tariff on OWN_CONTRACT),
 *                                      so flipping either materially
 *                                      changes their shipping/estimate
 *                                      numbers.
 *
 * The roots come from the shared `@/lib/shipping-dependent-query-roots`
 * rather than from the other features' key factories (audit-boundaries:
 * no feature imports another feature's keys).
 *
 * VALIDATION_ERROR (incl. SHIPPING_CARRIER_REQUIRED_FOR_TRENDYOL_CONTRACT)
 * is silenced from the global toast pipeline at the provider level;
 * the form component renders the field-level inline message instead.
 */
export function useUpdateShippingConfig(
  orgId: string,
  storeId: string,
): UseMutationResult<ShippingConfig, Error, UpdateShippingConfigInput> {
  const queryClient = useQueryClient();

  return useMutation<ShippingConfig, Error, UpdateShippingConfigInput>({
    mutationFn: (body) => updateShippingConfig(orgId, storeId, body),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: shippingKeys.config(storeId) });
      invalidateShippingDependentQueries(queryClient);
    },
  });
}
