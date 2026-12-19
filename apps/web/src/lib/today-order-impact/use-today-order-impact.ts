'use client';

import { useQuery, type UseQueryResult } from '@tanstack/react-query';

import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import {
  previewTodayOrderImpact,
  type PreviewTodayOrderImpactArgs,
  type TodayOrderImpact,
} from './today-order-impact.api';
import { TODAY_IMPACT_QUERY_META, todayImpactKeys } from './today-order-impact-keys';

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
    // The same mode as the gate's preview, which shares this entry: a fetch paused offline
    // here would otherwise hold the gate's save until the connection is back. Offline the
    // note fails and renders nothing; the reconnect invalidation loads it again.
    networkMode: WRITE_NETWORK_MODE,
    meta: TODAY_IMPACT_QUERY_META,
  });
}
