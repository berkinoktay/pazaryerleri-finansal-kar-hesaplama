'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import { restoreCostProfile } from '../api/restore-cost-profile.api';
import { isStaleCostProfileRefusal } from '../lib/stale-cost-profile-refusal';
import type { RestoreCostProfileResponse, RestoreLinksMode } from '../types/cost-profile.types';

import { moveProfileOffCachedLists } from './cached-profile-lists';
import { costsKeys } from './costs-keys';

export interface RestoreCostProfileArgs {
  orgId: string;
  profileId: string;
  /** KEEP restores the profile with its links; REMOVE restores it and drops every link. */
  links: RestoreLinksMode;
}

/**
 * Mutation hook for restoring an archived cost profile, with or without its links.
 * The response carries `changedVariantCount` (KEEP: the variants whose links were
 * restored; REMOVE: the variants that lost a link) for the caller's toast.
 *
 * Invalidation matrix (spec §7.6):
 *   - profile(id) — archivedAt is now null. The key is a prefix of profileVersions(id)
 *     and profileAttachedVariants(id), so a REMOVE refreshes the attached-variants tab
 *     through it too.
 *   - profiles() — the row leaves every cached list at once; the read after it brings the
 *     profile back in the active ones (moveProfileOffCachedLists)
 *   - All variantAttachments — restored profile becomes selectable in combobox
 *   - live performance root: today's orders regain this cost (refreshLivePerformance)
 *
 * No toast here — the global QueryProvider error pipeline handles toasting. A 409
 * COST_PROFILE_NOT_ARCHIVED or a 404 COST_PROFILE_NOT_FOUND means the row was stale
 * (another tab restored or deleted the profile first), so onError refreshes the list after
 * that toast, and on the 409 the profile too. A deleted profile is not read again: its reads
 * (the profile and each of its tabs) would each answer 404 and toast the same error again.
 *
 * Never pauses offline (`WRITE_NETWORK_MODE`).
 */
export function useRestoreCostProfile(): UseMutationResult<
  RestoreCostProfileResponse,
  Error,
  RestoreCostProfileArgs
> {
  const queryClient = useQueryClient();

  return useMutation<RestoreCostProfileResponse, Error, RestoreCostProfileArgs>({
    mutationFn: ({ orgId, profileId, links }) => restoreCostProfile(orgId, profileId, { links }),
    networkMode: WRITE_NETWORK_MODE,
    onSuccess: async (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: costsKeys.profile(variables.profileId) });
      // Invalidate all variant attachments — restored profile re-enters combobox
      void queryClient.invalidateQueries({ queryKey: [...costsKeys.all, 'variant'] });
      // A restored profile counts as a cost again, so the products list's cost tab
      // and the missing-cost banner change with it.
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      void queryClient.invalidateQueries({ queryKey: costsKeys.missingCostStats(variables.orgId) });
      refreshLivePerformance(queryClient);
      await moveProfileOffCachedLists(queryClient, variables.orgId, variables.profileId);
    },
    onError: (error, variables) => {
      if (!isStaleCostProfileRefusal(error)) return;
      if (error.code === 'COST_PROFILE_NOT_ARCHIVED') {
        void queryClient.invalidateQueries({ queryKey: costsKeys.profile(variables.profileId) });
      }
      void queryClient.invalidateQueries({ queryKey: costsKeys.profiles(variables.orgId) });
    },
  });
}
