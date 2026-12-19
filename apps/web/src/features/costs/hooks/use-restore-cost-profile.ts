'use client';

import { useMutation, useQueryClient } from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import { restoreCostProfile } from '../api/restore-cost-profile.api';
import type { CostProfile } from '../types/cost-profile.types';

import { costsKeys } from './costs-keys';

interface RestoreArgs {
  orgId: string;
  profileId: string;
}

/**
 * Mutation hook for restoring an archived cost profile.
 *
 * Invalidation matrix (spec §7.6):
 *   - profile(id) — archivedAt is now null
 *   - profiles() — restored profile re-appears in the default list view
 *   - All variantAttachments — restored profile becomes selectable in combobox
 *   - live performance root: today's orders regain this cost (refreshLivePerformance)
 *
 * No custom onError — the global QueryProvider error pipeline handles toasting.
 *
 * Never pauses offline (`WRITE_NETWORK_MODE`).
 */
export function useRestoreCostProfile() {
  const queryClient = useQueryClient();

  return useMutation<CostProfile, Error, RestoreArgs>({
    mutationFn: ({ orgId, profileId }) => restoreCostProfile(orgId, profileId),
    networkMode: WRITE_NETWORK_MODE,
    onSuccess: (_data, variables) => {
      void queryClient.invalidateQueries({ queryKey: costsKeys.profile(variables.profileId) });
      void queryClient.invalidateQueries({ queryKey: costsKeys.profiles(variables.orgId) });
      // Invalidate all variant attachments — restored profile re-enters combobox
      void queryClient.invalidateQueries({ queryKey: [...costsKeys.all, 'variant'] });
      // A restored profile counts as a cost again, so the products list's cost tab
      // and the missing-cost banner change with it.
      void queryClient.invalidateQueries({ queryKey: ['products'] });
      void queryClient.invalidateQueries({ queryKey: costsKeys.missingCostStats(variables.orgId) });
      refreshLivePerformance(queryClient);
    },
  });
}
