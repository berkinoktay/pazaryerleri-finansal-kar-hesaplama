'use client';

import { useQuery, type UseQueryResult } from '@tanstack/react-query';

import {
  previewTodayOrderImpact,
  type PreviewTodayOrderImpactArgs,
  type TodayOrderImpact,
} from './today-order-impact.api';
import { TODAY_IMPACT_QUERY_OPTIONS, todayImpactKeys } from './today-order-impact-keys';

/**
 * The impact preview behind the one-line note of an edit form. `null` args
 * disable the query (no request), e.g. while the form has no change to preview.
 */
export function useTodayOrderImpact(
  args: PreviewTodayOrderImpactArgs | null,
): UseQueryResult<TodayOrderImpact> {
  return useQuery<TodayOrderImpact>({
    queryKey:
      args !== null
        ? todayImpactKeys.preview(args.orgId, args.storeId, args.change)
        : [...todayImpactKeys.all, '__disabled__'],
    queryFn: () => {
      if (args === null) throw new Error('useTodayOrderImpact called without args');
      return previewTodayOrderImpact(args);
    },
    enabled: args !== null,
    // Offline the note fails and renders nothing; the reconnect invalidation loads it again.
    ...TODAY_IMPACT_QUERY_OPTIONS,
  });
}
