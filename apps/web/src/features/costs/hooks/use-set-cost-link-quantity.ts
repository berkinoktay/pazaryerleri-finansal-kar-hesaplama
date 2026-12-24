'use client';

import { useMutation, useQueryClient, type UseMutationResult } from '@tanstack/react-query';

import { refreshLivePerformance } from '@/lib/live-performance-refresh';
import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import {
  setCostLinkQuantity,
  type CostLinkQuantityResponse,
  type SetCostLinkQuantityArgs,
} from '../api/set-cost-link-quantity.api';
import type { ListVariantCostProfilesResponse } from '../types/cost-profile.types';

import { costsKeys } from './costs-keys';

interface MutationContext {
  previous: ListVariantCostProfilesResponse | undefined;
}

/**
 * Mutation hook for changing how many units of a purchase cost profile a product variant
 * contains.
 *
 * It calls the update-only quantity route, never attach: an attach from a popover that shows
 * an old state would delete a newer quick amount and link the profile again.
 *
 * Optimistic UX:
 *   - The linked row of the variant's cached `variantAttachments(vid)` entry gets the new
 *     `linkQuantity` in onMutate; a variant with no cached entry gets none. `currentCostTry`
 *     is a server fact: it stays as cached until the settle-time refetch.
 *   - On error, the previous entry is restored.
 *   - On settled, the variant entry and the products list are invalidated. After a 404
 *     (another session removed or swapped the link) that refetch shows what is linked now.
 *     The missing-cost stats and the profile lists stay: a quantity changes neither whether
 *     a variant has a cost nor how many variants a profile reaches.
 *   - On success only, the live performance root is refreshed: today's orders are priced
 *     with the new quantity (refreshLivePerformance).
 *
 * No custom onError toast: the global QueryProvider pipeline handles toasting.
 *
 * `options.onSuccess` runs after a successful edit, from the mutation's own options, so it
 * fires even if the calling component unmounts before the request settles.
 *
 * Never pauses offline (`WRITE_NETWORK_MODE`).
 */
export function useSetCostLinkQuantity(options?: {
  onSuccess?: () => void;
}): UseMutationResult<CostLinkQuantityResponse, Error, SetCostLinkQuantityArgs, MutationContext> {
  const queryClient = useQueryClient();

  return useMutation<CostLinkQuantityResponse, Error, SetCostLinkQuantityArgs, MutationContext>({
    mutationFn: setCostLinkQuantity,
    networkMode: WRITE_NETWORK_MODE,
    onMutate: async ({ variantId, profileId, quantity }) => {
      const key = costsKeys.variantAttachments(variantId);
      await queryClient.cancelQueries({ queryKey: key });
      const previous = queryClient.getQueryData<ListVariantCostProfilesResponse>(key);
      queryClient.setQueryData<ListVariantCostProfilesResponse>(key, (old) =>
        old === undefined
          ? old
          : {
              ...old,
              data: old.data.map((row) =>
                row.id === profileId ? { ...row, linkQuantity: quantity } : row,
              ),
            },
      );
      return { previous };
    },
    onSuccess: () => {
      refreshLivePerformance(queryClient);
      options?.onSuccess?.();
    },
    onError: (_err, { variantId }, context) => {
      if (context === undefined) return;
      queryClient.setQueryData(costsKeys.variantAttachments(variantId), context.previous);
    },
    onSettled: (_data, _err, { variantId }) => {
      void queryClient.invalidateQueries({ queryKey: costsKeys.variantAttachments(variantId) });
      void queryClient.invalidateQueries({ queryKey: ['products'] });
    },
  });
}
