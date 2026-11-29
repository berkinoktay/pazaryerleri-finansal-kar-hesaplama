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
 * toast stays silent. One constant so the shared cache entry never depends on
 * which reader fetched last.
 */
export const TODAY_IMPACT_QUERY_META = { silent: true } as const;
