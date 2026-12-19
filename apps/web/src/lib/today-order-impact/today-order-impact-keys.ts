import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import type { TodayOrderImpactChange } from './today-order-impact.api';

/**
 * React Query key factory for the today's-order impact preview.
 *
 * Its own root (not under `costsKeys`): the desi surfaces of the products
 * feature use the same preview. The key carries `orgId` and `storeId` so a
 * store or org switch never serves another scope's counts from cache. The
 * note's query and the gate's `fetchQuery` share one entry per change.
 */
export const todayImpactKeys = {
  all: ['today-order-impact'] as const,
  preview: (orgId: string, storeId: string, change: TodayOrderImpactChange) =>
    [...todayImpactKeys.all, orgId, storeId, change] as const,
};

/**
 * Both readers of the preview render their own failure UI (the note renders
 * nothing, the gate's dialog shows a load-error line), so the global error
 * toast stays silent.
 */
const TODAY_IMPACT_QUERY_META = { silent: true } as const;

/**
 * Options every reader of a preview entry passes. The note's query and the gate's
 * `fetchQuery` share one entry, and whichever starts the fetch decides how it runs, so a
 * fetch one reader left waiting would hold the other.
 *
 * The preview stands in front of a write and follows its network mode, with no retry:
 * offline it fails at once instead of pausing, since a retry would also wait for a hidden
 * tab to become visible again. A failed preview asks before the write, so a transient
 * failure costs a question, never a write sent behind the seller.
 */
export const TODAY_IMPACT_QUERY_OPTIONS = {
  networkMode: WRITE_NETWORK_MODE,
  retry: false,
  meta: TODAY_IMPACT_QUERY_META,
} as const;
