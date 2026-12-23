'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import {
  clearQuickCost,
  type ClearQuickCostArgs,
  type ClearQuickCostResponse,
} from '../api/clear-quick-cost.api';
import type { ListVariantCostProfilesResponse } from '../types/cost-profile.types';

import { costsKeys } from './costs-keys';

type SnapshotEntry = readonly [
  readonly (string | number)[],
  ListVariantCostProfilesResponse | undefined,
];

interface MutationContext {
  snapshots: SnapshotEntry[];
}

/**
 * Mutation hook for removing the quick amount of product variants.
 *
 * Optimistic UX: each variant's cached `variantAttachments(vid)` entry loses its
 * quick amount in onMutate, after cancelling any in-flight read of it; a variant
 * with no cached entry gets none, and the server facts (`currentCostTry`,
 * `defaultQuickVatRate`) stay as cached until the settle-time refetch. On error
 * the snapshots are restored. On settled, the per-variant caches, the products
 * list, the missing-cost stats and the profile lists are invalidated. On success only, the live
 * performance root is refreshed: today's orders lose the cost
 * (refreshLivePerformance).
 *
 * No custom onError toast: the global QueryProvider pipeline handles toasting.
 *
 * `options.onSuccess` runs from the mutation's own options, so it fires even if
 * the calling component unmounts before the request settles.
 *
 * Never pauses offline (`WRITE_NETWORK_MODE`).
 */
export function useClearQuickCost(options?: {
  onSuccess?: () => void;
}): UseMutationResult<ClearQuickCostResponse, Error, ClearQuickCostArgs, MutationContext> {
  const queryClient = useQueryClient();

  return useMutation<ClearQuickCostResponse, Error, ClearQuickCostArgs, MutationContext>({
    mutationFn: clearQuickCost,
    networkMode: WRITE_NETWORK_MODE,
    onMutate: async (variables) => {
      const snapshots: SnapshotEntry[] = [];
      for (const variantId of variables.variantIds) {
        const key = costsKeys.variantAttachments(variantId);
        await queryClient.cancelQueries({ queryKey: key });
        const prev = queryClient.getQueryData<ListVariantCostProfilesResponse>(key);
        snapshots.push([key, prev]);
        queryClient.setQueryData<ListVariantCostProfilesResponse>(key, (old) =>
          old === undefined ? old : { ...old, quickAmount: null },
        );
      }
      return { snapshots };
    },
    onSuccess: () => {
      refreshLivePerformance(queryClient);
      options?.onSuccess?.();
    },
    onError: (_err, _variables, context) => {
      if (context === undefined) return;
      for (const [key, value] of context.snapshots) {
        queryClient.setQueryData(key, value);
      }
    },
    onSettled: (_data, _err, variables) => {
      for (const variantId of variables.variantIds) {
        void queryClient.invalidateQueries({
          queryKey: costsKeys.variantAttachments(variantId),
        });
      }
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      // The missing-cost banner counts the same variants as the products
      // list's cost tab, so it refreshes with the list.
      void queryClient.invalidateQueries({ queryKey: costsKeys.missingCostStats(variables.orgId) });
      // The profile lists refresh with every cost write, so their variant counts are current.
      void queryClient.invalidateQueries({ queryKey: costsKeys.profiles(variables.orgId) });
    },
  });
}
