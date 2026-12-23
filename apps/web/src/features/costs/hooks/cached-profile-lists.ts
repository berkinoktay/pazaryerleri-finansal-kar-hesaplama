import type { InfiniteData, QueryClient } from '@tanstack/react-query';

import type { CostProfileListItem, ListCostProfilesResponse } from '../types/cost-profile.types';

import { costsKeys } from './costs-keys';

/** What a profile list key holds: one page (the pickers) or pages (the infinite lists). */
type CachedProfileList = ListCostProfilesResponse | InfiniteData<ListCostProfilesResponse>;

/**
 * Rewrites the rows of every cached profile list of the org, so a list shows what a write
 * changed even while the refetch after it is slow or fails. The caller cancels the reads in
 * flight first (one landing later would bring the old rows back) and invalidates the lists
 * after.
 */
export function patchCachedProfileRows(
  queryClient: QueryClient,
  orgId: string,
  patchRows: (rows: CostProfileListItem[]) => CostProfileListItem[],
): void {
  const patchPage = (page: ListCostProfilesResponse): ListCostProfilesResponse => ({
    ...page,
    data: patchRows(page.data),
  });
  queryClient.setQueriesData<CachedProfileList>({ queryKey: costsKeys.profiles(orgId) }, (old) => {
    if (old === undefined) return old;
    return 'pages' in old ? { ...old, pages: old.pages.map(patchPage) } : patchPage(old);
  });
}

/**
 * After an archive or a restore: takes the profile off the lists it was in, then reads them
 * again, which puts it in the lists it now belongs to. Without the removal the row would stay
 * in its old list, with its old action, until that read succeeds.
 */
export async function moveProfileOffCachedLists(
  queryClient: QueryClient,
  orgId: string,
  profileId: string,
): Promise<void> {
  const profileLists = costsKeys.profiles(orgId);
  await queryClient.cancelQueries({ queryKey: profileLists });
  patchCachedProfileRows(queryClient, orgId, (rows) => rows.filter((row) => row.id !== profileId));
  void queryClient.invalidateQueries({ queryKey: profileLists });
}
