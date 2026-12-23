'use client';

import {
  useMutation,
  useQueryClient,
  type InfiniteData,
  type UseMutationResult,
} from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import { updateCostProfile, type UpdateCostProfileArgs } from '../api/update-cost-profile.api';
import type {
  CostProfile,
  ListCostProfilesResponse,
  ListVariantCostProfilesResponse,
} from '../types/cost-profile.types';

import { costsKeys } from './costs-keys';

/** What a profile list key holds: one page (the pickers) or pages (the infinite lists). */
type CachedProfileList = ListCostProfilesResponse | InfiniteData<ListCostProfilesResponse>;

/** The page with the saved profile's row updated; the row keeps its variant count. */
function withSavedRow(
  page: ListCostProfilesResponse,
  saved: CostProfile,
): ListCostProfilesResponse {
  return {
    ...page,
    data: page.data.map((row) => (row.id === saved.id ? { ...row, ...saved } : row)),
  };
}

/**
 * Mutation hook for updating a cost profile.
 *
 * Invalidation matrix (spec §7.6):
 *   - profile(id) — refresh the detail view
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
      queryClient.setQueriesData<CachedProfileList>({ queryKey: profileLists }, (old) => {
        if (old === undefined) return old;
        if ('pages' in old) {
          return { ...old, pages: old.pages.map((page) => withSavedRow(page, data)) };
        }
        return withSavedRow(old, data);
      });
      void queryClient.invalidateQueries({ queryKey: profileLists });
      // Only the listed profile changes; currentCostTry and the quick amount are server facts
      // the refetch brings. The prefix also holds the disabled placeholder, which never has
      // data: hence the undefined guard.
      queryClient.setQueriesData<ListVariantCostProfilesResponse>(
        { queryKey: variantLists },
        (old) =>
          old === undefined
            ? old
            : {
                ...old,
                data: old.data.map((profile) => (profile.id === data.id ? data : profile)),
              },
      );
      void queryClient.invalidateQueries({ queryKey: variantLists });
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      refreshLivePerformance(queryClient);
    },
  });
}
