'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import { updateCostProfile, type UpdateCostProfileArgs } from '../api/update-cost-profile.api';
import type { CostProfile, ListVariantCostProfilesResponse } from '../types/cost-profile.types';

import { patchCachedProfileRows } from './cached-profile-lists';
import { costsKeys } from './costs-keys';

/**
 * Mutation hook for updating a cost profile.
 *
 * Invalidation matrix (spec §7.6):
 *   - profile(id) — refresh a reader of the single profile (the products filter chip, the
 *     quick cost conflict dialog)
 *   - profileVersions(id) — new version row was inserted
 *   - profiles() — patched with the saved profile first, so a list row, and the editor or the
 *     dialog it opens, starts from the saved values even while the refetch is slow or fails;
 *     then invalidated, since a new name or role may change what a filtered list holds
 *   - ['products'] — live currentCostTry in the products table may have changed
 *   - All variantAttachments — patched with the saved profile first, so a popover row shows
 *     the new amount as soon as the save answers (also an entry cached while its popover
 *     was closed), then invalidated so the total refetches
 *   - live performance root: today's orders carry the new amount and profit
 *     (refreshLivePerformance: now and once more after the worker recompute)
 *
 * The ['products'] invalidation uses a string literal instead of importing
 * productKeys from @/features/products to keep the cross-feature audit clean
 * (audit-boundaries blocks runtime imports between feature slices). The
 * string is the leading element of products' query-key factory; both keys
 * stay in sync via the convention that every feature's keys.all = [<feature>].
 *
 * No custom onError — the global QueryProvider error pipeline handles toasting.
 *
 * Never pauses offline (`WRITE_NETWORK_MODE`). Besides the profile screens, the shared
 * quick cost conflict dialog reaches this write through "update the profile", which it
 * offers in the single-variant and whole-product entries only, never in the bulk one; a
 * paused update would keep that dialog pending.
 */
export function useUpdateCostProfile(): UseMutationResult<
  CostProfile,
  Error,
  UpdateCostProfileArgs
> {
  const queryClient = useQueryClient();

  return useMutation<CostProfile, Error, UpdateCostProfileArgs>({
    mutationFn: updateCostProfile,
    networkMode: WRITE_NETWORK_MODE,
    onSuccess: async (data, variables) => {
      void queryClient.invalidateQueries({ queryKey: costsKeys.profile(variables.profileId) });
      void queryClient.invalidateQueries({
        queryKey: costsKeys.profileVersions(variables.profileId),
      });
      // The profile lists and the popovers show the profile's amount: write the saved profile
      // into every cached entry before the refetch. A read already in flight is cancelled
      // first, a closed popover's included (the invalidations below cancel only active ones):
      // landing later, it would overwrite the patch with the old amount.
      const profileLists = costsKeys.profiles(variables.orgId);
      const variantLists = [...costsKeys.all, 'variant'];
      await Promise.all([
        queryClient.cancelQueries({ queryKey: profileLists }),
        queryClient.cancelQueries({ queryKey: variantLists }),
      ]);
      // The saved profile carries no variant count: the row keeps its own.
      patchCachedProfileRows(queryClient, variables.orgId, (rows) =>
        rows.map((row) => (row.id === data.id ? { ...row, ...data } : row)),
      );
      void queryClient.invalidateQueries({ queryKey: profileLists });
      // Only the listed profile changes, and its row keeps the quantity of its link, which the
      // saved profile does not carry; currentCostTry and the quick amount are server facts the
      // refetch brings. The prefix also holds the disabled placeholder, which never has
      // data: hence the undefined guard.
      queryClient.setQueriesData<ListVariantCostProfilesResponse>(
        { queryKey: variantLists },
        (old) =>
          old === undefined
            ? old
            : {
                ...old,
                data: old.data.map((row) => (row.id === data.id ? { ...row, ...data } : row)),
              },
      );
      void queryClient.invalidateQueries({ queryKey: variantLists });
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      refreshLivePerformance(queryClient);
    },
  });
}
