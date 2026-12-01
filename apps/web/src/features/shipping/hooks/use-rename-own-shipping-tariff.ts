'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { renameOwnShippingTariff } from '../api/rename-own-shipping-tariff.api';
import type { OwnShippingTariff } from '../types/shipping.types';

import { invalidateAfterOwnTariffWrite } from './invalidate-own-tariff-write';

/**
 * Mutation hook for renaming the own shipping tariff; the variable is the new title (`null`
 * clears it). A `422` title issue is silent globally and rendered by the rename dialog; every
 * other error goes to the global toast.
 */
export function useRenameOwnShippingTariff(
  orgId: string,
  storeId: string,
): UseMutationResult<OwnShippingTariff, Error, string | null> {
  const queryClient = useQueryClient();
  return useMutation<OwnShippingTariff, Error, string | null>({
    mutationFn: (title) => renameOwnShippingTariff(orgId, storeId, title),
    onSuccess: () => invalidateAfterOwnTariffWrite(queryClient, storeId),
  });
}
