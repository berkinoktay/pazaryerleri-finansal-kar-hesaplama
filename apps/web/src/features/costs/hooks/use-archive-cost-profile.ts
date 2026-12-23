'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import { archiveCostProfile } from '../api/archive-cost-profile.api';
import type { CostProfile } from '../types/cost-profile.types';

import { moveProfileOffCachedLists } from './cached-profile-lists';
import { costsKeys } from './costs-keys';

interface ArchiveArgs {
  orgId: string;
  profileId: string;
}

/**
 * Mutation hook for archiving a cost profile (soft-delete).
 *
 * Invalidation matrix (spec §7.6):
 *   - profile(id) — archivedAt is now set
 *   - profiles() — the row leaves every cached list at once, then the lists are read again
 *     (moveProfileOffCachedLists)
 *   - All variantAttachments — archived profiles are excluded from popover combobox
 *   - live performance root: today's orders lose this cost (refreshLivePerformance)
 *
 * No custom onError — the global QueryProvider error pipeline handles toasting.
 *
 * Never pauses offline (`WRITE_NETWORK_MODE`).
 */
export function useArchiveCostProfile() {
  const queryClient = useQueryClient();

  return useMutation<CostProfile, Error, ArchiveArgs>({
    mutationFn: ({ orgId, profileId }) => archiveCostProfile(orgId, profileId),
    networkMode: WRITE_NETWORK_MODE,
    onSuccess: async (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: costsKeys.profile(variables.profileId) });
      // Invalidate all variant attachments — archived profile drops from combobox
      void queryClient.invalidateQueries({ queryKey: [...costsKeys.all, 'variant'] });
      // An archived profile no longer counts as a cost, so the products list's cost tab
      // and the missing-cost banner change with it.
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      void queryClient.invalidateQueries({ queryKey: costsKeys.missingCostStats(variables.orgId) });
      refreshLivePerformance(queryClient);
      await moveProfileOffCachedLists(queryClient, variables.orgId, variables.profileId);
    },
  });
}
