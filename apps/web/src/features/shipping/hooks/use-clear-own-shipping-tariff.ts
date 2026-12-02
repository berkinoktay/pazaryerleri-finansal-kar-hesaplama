'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { clearOwnShippingTariff } from '../api/clear-own-shipping-tariff.api';
import type { OwnShippingTariff } from '../types/shipping.types';

import { applyOwnTariffPriceWrite } from './invalidate-own-tariff-write';

/**
 * Mutation hook for clearing the own shipping tariff (a new, empty version). Resolves `null`
 * when the table was already empty and nothing was written. On success it caches the answered
 * tariff (refetches it after a `null`) and marks every shipping-dependent and order profit
 * query stale. Errors go to the global toast.
 */
export function useClearOwnShippingTariff(
  orgId: string,
  storeId: string,
): UseMutationResult<OwnShippingTariff | null, Error, void> {
  const queryClient = useQueryClient();
  return useMutation<OwnShippingTariff | null, Error, void>({
    mutationFn: () => clearOwnShippingTariff(orgId, storeId),
    onSuccess: (tariff) => applyOwnTariffPriceWrite(queryClient, storeId, tariff),
  });
}
