'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import { convertQuickCost, type ConvertQuickCostArgs } from '../api/convert-quick-cost.api';
import type { CostProfile } from '../types/cost-profile.types';

import { costsKeys } from './costs-keys';

/**
 * Mutation hook for turning a variant's quick amount into a named cost profile.
 *
 * On settled, the variant's cost cache (a profile instead of the quick amount), the profile
 * lists (one more profile) and the products list are invalidated. A failed convert counts
 * too: a lost answer may hide a finished one, and a `QUICK_COST_NOT_FOUND` means the cached
 * quick amount is out of date. On success only, the live performance root is refreshed
 * (refreshLivePerformance). The missing-cost stats are left alone: a convert does not change
 * which variants have a purchase cost.
 *
 * No optimistic patch: the caller waits in a dialog for the answer. No custom onError
 * toast: the global QueryProvider pipeline toasts every refusal except a
 * `VALIDATION_ERROR`, which the dialog shows.
 *
 * Never pauses offline (`WRITE_NETWORK_MODE`).
 */
export function useConvertQuickCost(): UseMutationResult<CostProfile, Error, ConvertQuickCostArgs> {
  const queryClient = useQueryClient();

  return useMutation<CostProfile, Error, ConvertQuickCostArgs>({
    mutationFn: convertQuickCost,
    networkMode: WRITE_NETWORK_MODE,
    onSuccess: () => {
      refreshLivePerformance(queryClient);
    },
    onSettled: (_profile, _err, { orgId, variantId }) => {
      void queryClient.invalidateQueries({ queryKey: costsKeys.variantAttachments(variantId) });
      void queryClient.invalidateQueries({ queryKey: costsKeys.profiles(orgId) });
      void queryClient.invalidateQueries({ queryKey: ['products'] });
    },
  });
}
