'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import {
  detachCostProfiles,
  type DetachCostProfilesArgs,
  type DetachResponse,
} from '../api/detach-cost-profiles.api';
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
 * Mutation hook for detaching cost profiles from product variants.
 *
 * Optimistic UX: each variant's `variantAttachments(vid)` cache has the
 * detached `profileIds` filtered out in onMutate so the popover updates
 * immediately. On error the snapshots are restored. On settled, the
 * per-variant cache, the profile-side attached-variants cache, the products
 * list and the profile lists (each profile's variant count) are invalidated
 * to reconcile. On success only, the live
 * performance root is refreshed: today's orders lose the cost
 * (refreshLivePerformance).
 *
 * No custom onError toast — the global QueryProvider pipeline handles toasting.
 *
 * `options.onSuccess` runs after a successful detach, from the mutation's own
 * options, so it fires even if the calling component unmounts before the
 * request settles (a per-call `mutate(vars, { onSuccess })` would not).
 *
 * Never pauses offline (`WRITE_NETWORK_MODE`).
 */
export function useDetachCostProfiles(options?: {
  onSuccess?: () => void;
}): UseMutationResult<DetachResponse, Error, DetachCostProfilesArgs, MutationContext> {
  const queryClient = useQueryClient();

  return useMutation<DetachResponse, Error, DetachCostProfilesArgs, MutationContext>({
    mutationFn: detachCostProfiles,
    networkMode: WRITE_NETWORK_MODE,
    onMutate: async (variables) => {
      const snapshots: SnapshotEntry[] = [];
      const removeIds = new Set(variables.profileIds);
      for (const variantId of variables.variantIds) {
        const key = costsKeys.variantAttachments(variantId);
        await queryClient.cancelQueries({ queryKey: key });
        const prev = queryClient.getQueryData<ListVariantCostProfilesResponse>(key);
        snapshots.push([key, prev]);
        queryClient.setQueryData<ListVariantCostProfilesResponse>(key, (old) => {
          if (old === undefined) return old;
          // Detach removes shared links only; the variant's quick amount stays.
          // currentCostTry and defaultQuickVatRate are server facts, kept until the
          // settle-time refetch.
          return {
            ...old,
            data: old.data.filter((p) => !removeIds.has(p.id)),
            quickAmount: old.quickAmount,
          };
        });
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
      for (const profileId of variables.profileIds) {
        void queryClient.invalidateQueries({
          queryKey: costsKeys.profileAttachedVariants(profileId),
        });
      }
      for (const variantId of variables.variantIds) {
        void queryClient.invalidateQueries({
          queryKey: costsKeys.variantAttachments(variantId),
        });
      }
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      // The missing-cost banner counts the same variants as the products
      // list's cost tab, so it refreshes with the list.
      void queryClient.invalidateQueries({ queryKey: costsKeys.missingCostStats(variables.orgId) });
      // Each listed profile carries how many variants use it.
      void queryClient.invalidateQueries({ queryKey: costsKeys.profiles(variables.orgId) });
    },
  });
}
