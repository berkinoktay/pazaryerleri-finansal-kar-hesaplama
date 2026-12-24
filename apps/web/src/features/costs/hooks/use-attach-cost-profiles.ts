'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import {
  attachCostProfiles,
  type AttachCostProfilesArgs,
  type AttachResponse,
} from '../api/attach-cost-profiles.api';
import {
  isPurchaseProfile,
  type CostProfile,
  type ListVariantCostProfilesResponse,
  type VariantCostProfile,
} from '../types/cost-profile.types';

import { costsKeys } from './costs-keys';

/**
 * Mutation key of every attach. A view that shows a server total reads it through
 * `useIsMutating` to know an attach is in flight, including the attach of an
 * instance it does not own (the create bridge attaches through its own hook).
 */
export const COST_ATTACH_MUTATION_KEY = ['costs', 'attach-profiles'] as const;

/**
 * Variables include an OPTIONAL `optimisticProfiles` field carrying the full
 * profile objects to graft into the per-variant attachment cache before the
 * server round-trip. The API function builds its body from the request fields only, so the
 * extra field is invisible to the wire.
 */
export interface UseAttachCostProfilesVariables extends AttachCostProfilesArgs {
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
 * The rows a variant shows after an attach of `profiles`. Mirrors the server: a quantity that
 * was sent goes to every listed link, new or existing; without one a new link gets 1 and an
 * existing link keeps its own.
 */
function rowsAfterAttach(
  rows: readonly VariantCostProfile[],
  profiles: readonly CostProfile[],
  quantity: number | undefined,
): VariantCostProfile[] {
  const listedIds = new Set(profiles.map((profile) => profile.id));
  const linkedIds = new Set(rows.map((row) => row.id));
  return [
    ...rows.map((row) =>
      quantity !== undefined && listedIds.has(row.id) ? { ...row, linkQuantity: quantity } : row,
    ),
    ...profiles
      .filter((profile) => !linkedIds.has(profile.id))
      .map((profile) => ({ ...profile, linkQuantity: quantity ?? 1 })),
  ];
}

/**
 * Mutation hook for attaching cost profiles to product variants.
 *
 * Optimistic UX:
 *   - Each variant's cached `variantAttachments(vid)` entry is patched in
 *     onMutate so the popover shows the new attached row immediately; a variant
 *     with no cached entry gets none.
 *   - On error, snapshots are restored.
 *   - On settled, the per-variant cache, the products list and the profile lists
 *     (each profile's variant count) are invalidated so badges/aggregate values
 *     reconcile with server state.
 *   - On success only, the live performance root is refreshed: today's orders
 *     gain the cost (refreshLivePerformance).
 *
 * No custom onError toast — the global QueryProvider pipeline handles toasting.
 *
 * `options.onSuccess` runs after a successful attach, from the mutation's own
 * options, so it fires even if the calling component unmounts before the
 * request settles (a per-call `mutate(vars, { onSuccess })` would not).
 *
 * Never pauses offline (`WRITE_NETWORK_MODE`).
 */
export function useAttachCostProfiles(options?: {
  onSuccess?: () => void;
}): UseMutationResult<AttachResponse, Error, UseAttachCostProfilesVariables, MutationContext> {
  const queryClient = useQueryClient();

  return useMutation<AttachResponse, Error, UseAttachCostProfilesVariables, MutationContext>({
    mutationKey: COST_ATTACH_MUTATION_KEY,
    mutationFn: attachCostProfiles,
    networkMode: WRITE_NETWORK_MODE,
    onMutate: async (variables) => {
      const snapshots: SnapshotEntry[] = [];
      if (variables.optimisticProfiles === undefined) return { snapshots };

      const newProfiles = variables.optimisticProfiles;
      // Mirrors the server's single purchase source: a set holding a purchase cost
      // (COGS) profile deletes the variants' quick amount; any other set keeps it.
      const clearsQuickAmount = newProfiles.some((p) => isPurchaseProfile(p));
      for (const variantId of variables.variantIds) {
        const key = costsKeys.variantAttachments(variantId);
        await queryClient.cancelQueries({ queryKey: key });
        const prev = queryClient.getQueryData<ListVariantCostProfilesResponse>(key);
        snapshots.push([key, prev]);
        queryClient.setQueryData<ListVariantCostProfilesResponse>(key, (old) => {
          // Only an existing entry is patched: the web never invents an entry whose
          // total (currentCostTry) it does not know.
          if (old === undefined) return old;
          // currentCostTry and defaultQuickVatRate are server facts: kept as cached
          // until the settle-time refetch brings the new values.
          return {
            ...old,
            data: rowsAfterAttach(old.data, newProfiles, variables.quantity),
            quickAmount: clearsQuickAmount ? null : old.quickAmount,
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
