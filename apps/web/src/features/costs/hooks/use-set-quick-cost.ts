'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import {
  setQuickCost,
  type SetQuickCostArgs,
  type SetQuickCostResponse,
} from '../api/set-quick-cost.api';
import {
  isPurchaseProfile,
  type ListVariantCostProfilesResponse,
} from '../types/cost-profile.types';

import { costsKeys } from './costs-keys';

/**
 * Variables carry two wire-invisible extras next to the request fields; the api
 * function builds its body from the request fields only.
 *   - `cacheVariantIds`: the variants whose attachment caches are patched and
 *     invalidated (the target's ids).
 *   - `detachedProfileIds`: the purchase cost profiles a detach removes, so their
 *     attached-variant lists are invalidated too.
 */
export interface UseSetQuickCostVariables extends SetQuickCostArgs {
  cacheVariantIds: string[];
  detachedProfileIds?: string[];
}

type SnapshotEntry = readonly [
  readonly (string | number)[],
  ListVariantCostProfilesResponse | undefined,
];

interface MutationContext {
  snapshots: SnapshotEntry[];
}

/**
 * The optimistic attachment entry after a quick-cost set. Never writes the
 * server facts (`currentCostTry`, `defaultQuickVatRate`): they stay as cached
 * until the settle-time refetch.
 */
function patchAfterSet(
  old: ListVariantCostProfilesResponse,
  variables: UseSetQuickCostVariables,
): ListVariantCostProfilesResponse {
  // Without a detach the server answers 409 for a variant on a purchase cost
  // profile: showing the amount only to roll it back helps nobody.
  if (!variables.detachPurchaseProfiles && old.data.some(isPurchaseProfile)) return old;

  const data = variables.detachPurchaseProfiles
    ? old.data.filter((profile) => !isPurchaseProfile(profile))
    : old.data;
  // The rate the server will store: the one sent, else the variant's current
  // quick amount rate, else its default. Unknown: the quick amount stays as is.
  const vatRate = variables.vatRate ?? old.quickAmount?.vatRate ?? old.defaultQuickVatRate;
  const quickAmount =
    vatRate === null ? old.quickAmount : { amountGross: variables.amountGross, vatRate };
  return { ...old, data, quickAmount };
}

/**
 * Mutation hook for writing a quick amount (the purchase cost per unit) on
 * product variants.
 *
 * Optimistic UX:
 *   - Each `cacheVariantIds` entry of `variantAttachments(vid)` is patched in
 *     onMutate, after cancelling any in-flight read of it so that read cannot
 *     overwrite the patch; a variant with no cached entry gets none.
 *   - On error, snapshots are restored.
 *   - On settled, the per-variant caches, the products list and the missing-cost
 *     stats are invalidated; with a detach, the profile lists and the detached
 *     profiles' attached-variant lists too.
 *   - On success only, the live performance root is refreshed: today's orders
 *     gain the cost (refreshLivePerformance).
 *
 * No custom onError toast and no `meta.silent`: the 409 purchase profile
 * conflict is silenced globally (the entry opens its own dialog), while busy,
 * forbidden, rate-limited and server errors keep the global toast.
 *
 * `options.onSuccess` runs from the mutation's own options, so it fires even if
 * the calling component unmounts before the request settles. It receives the
 * server's answer, whose `changedVariantCount` counts the targets that changed.
 *
 * Never pauses offline (`WRITE_NETWORK_MODE`).
 */
export function useSetQuickCost(options?: {
  onSuccess?: (data: SetQuickCostResponse) => void;
}): UseMutationResult<SetQuickCostResponse, Error, UseSetQuickCostVariables, MutationContext> {
  const queryClient = useQueryClient();

  return useMutation<SetQuickCostResponse, Error, UseSetQuickCostVariables, MutationContext>({
    mutationFn: setQuickCost,
    networkMode: WRITE_NETWORK_MODE,
    onMutate: async (variables) => {
      const snapshots: SnapshotEntry[] = [];
      for (const variantId of variables.cacheVariantIds) {
        const key = costsKeys.variantAttachments(variantId);
        await queryClient.cancelQueries({ queryKey: key });
        const prev = queryClient.getQueryData<ListVariantCostProfilesResponse>(key);
        snapshots.push([key, prev]);
        queryClient.setQueryData<ListVariantCostProfilesResponse>(key, (old) =>
          old === undefined ? old : patchAfterSet(old, variables),
        );
      }
      return { snapshots };
    },
    onSuccess: (data) => {
      refreshLivePerformance(queryClient);
      options?.onSuccess?.(data);
    },
    onError: (_err, _variables, context) => {
      if (context === undefined) return;
      for (const [key, value] of context.snapshots) {
        queryClient.setQueryData(key, value);
      }
    },
    onSettled: (_data, _err, variables) => {
      for (const variantId of variables.cacheVariantIds) {
        void queryClient.invalidateQueries({
          queryKey: costsKeys.variantAttachments(variantId),
        });
      }
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      // The missing-cost banner counts the same variants as the products
      // list's cost tab, so it refreshes with the list.
      void queryClient.invalidateQueries({ queryKey: costsKeys.missingCostStats(variables.orgId) });
      if (!variables.detachPurchaseProfiles) return;
      // A detach changes which variants the purchase cost profiles reach.
      void queryClient.invalidateQueries({ queryKey: costsKeys.profiles(variables.orgId) });
      for (const profileId of variables.detachedProfileIds ?? []) {
        void queryClient.invalidateQueries({
          queryKey: costsKeys.profileAttachedVariants(profileId),
        });
      }
    },
  });
}
