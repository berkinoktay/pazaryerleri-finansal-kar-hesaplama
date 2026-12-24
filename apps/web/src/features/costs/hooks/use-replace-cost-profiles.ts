'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import {
  replaceCostProfiles,
  type ReplaceCostProfilesArgs,
  type ReplaceResponse,
} from '../api/replace-cost-profiles.api';
import {
  isPurchaseProfile,
  type CostProfile,
  type ListVariantCostProfilesResponse,
} from '../types/cost-profile.types';

import { costsKeys } from './costs-keys';

export interface UseReplaceCostProfilesVariables extends ReplaceCostProfilesArgs {
  /** Full profile objects to seed the optimistic cache patch. */
  optimisticProfiles?: CostProfile[];
}

type SnapshotEntry = readonly [
  readonly (string | number)[],
  ListVariantCostProfilesResponse | undefined,
];

interface MutationContext {
  snapshots: SnapshotEntry[];
}

/**
 * Mutation hook for atomically replacing the full set of cost profiles on
 * selected product variants.
 *
 * Optimistic UX: each variant's cached `variantAttachments(vid)` entry gets
 * `optimisticProfiles` as its profile list in onMutate (a variant with no cached
 * entry gets none). On error the snapshots are restored.
 * On settled, the per-variant cache, the products list and the profile lists (each
 * profile's variant count) are invalidated.
 * On success only, the live performance root is refreshed: today's orders carry
 * the new cost set (refreshLivePerformance).
 *
 * No custom onError toast — the global QueryProvider pipeline handles toasting.
 *
 * Never pauses offline (`WRITE_NETWORK_MODE`).
 */
export function useReplaceCostProfiles() {
  const queryClient = useQueryClient();

  return useMutation<ReplaceResponse, Error, UseReplaceCostProfilesVariables, MutationContext>({
    mutationFn: replaceCostProfiles,
    networkMode: WRITE_NETWORK_MODE,
    onMutate: async (variables) => {
      const snapshots: SnapshotEntry[] = [];
      if (variables.optimisticProfiles === undefined) return { snapshots };

      const replacement = variables.optimisticProfiles;
      // Mirrors the server's single purchase source: a set holding a purchase cost
      // (COGS) profile deletes the variants' quick amount; any other set, the empty
      // one included, keeps it and replaces only the shared profiles.
      const clearsQuickAmount = replacement.some((p) => isPurchaseProfile(p));
      for (const variantId of variables.variantIds) {
        const key = costsKeys.variantAttachments(variantId);
        await queryClient.cancelQueries({ queryKey: key });
        const prev = queryClient.getQueryData<ListVariantCostProfilesResponse>(key);
        snapshots.push([key, prev]);
        // Only an existing entry is patched: the web never invents an entry whose
        // total (currentCostTry) it does not know. currentCostTry and
        // defaultQuickVatRate are server facts, kept until the settle-time refetch. As on
        // the server, a link that stays keeps its quantity and a new one gets 1.
        queryClient.setQueryData<ListVariantCostProfilesResponse>(key, (old) =>
          old === undefined
            ? old
            : {
                ...old,
                data: replacement.map((profile) => ({
                  ...profile,
                  linkQuantity: old.data.find((row) => row.id === profile.id)?.linkQuantity ?? 1,
                })),
                quickAmount: clearsQuickAmount ? null : old.quickAmount,
              },
        );
      }
      return { snapshots };
    },
    onSuccess: () => {
      refreshLivePerformance(queryClient);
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
      // Each listed profile carries how many variants use it.
      void queryClient.invalidateQueries({ queryKey: costsKeys.profiles(variables.orgId) });
    },
  });
}
