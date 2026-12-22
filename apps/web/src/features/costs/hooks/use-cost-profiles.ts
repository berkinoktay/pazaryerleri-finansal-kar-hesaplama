'use client';

import {
  useInfiniteQuery,
  useQuery,
  type UseInfiniteQueryResult,
  type InfiniteData,
  type UseQueryResult,
} from '@tanstack/react-query';

import { listCostProfiles } from '../api/list-cost-profiles.api';
import type { ListCostProfileFilters, ListCostProfilesResponse } from '../types/cost-profile.types';

import { costsKeys } from './costs-keys';

export interface UseCostProfilesArgs {
  orgId: string;
  // Cost profiles are store-scoped: the list is always for the active store.
  storeId: string;
  filters?: ListCostProfileFilters;
}

/**
 * The filters with `q` trimmed, and dropped when nothing is left, so a search of only spaces
 * shares the query key and the request of no search at all. Callers pass the raw typed text.
 */
function normalizeFilters(
  filters: ListCostProfileFilters | undefined,
): ListCostProfileFilters | undefined {
  if (filters === undefined) return undefined;
  const { q, ...rest } = filters;
  const trimmed = q?.trim() ?? '';
  return trimmed.length > 0 ? { ...rest, q: trimmed } : rest;
}

/** `type` and `archived` of a filters slot read from a cached key; null when the slot is not filters. */
function listScopeFiltersOf(value: unknown): { type: unknown; archived: unknown } | null {
  if (value === undefined) return { type: undefined, archived: undefined };
  if (typeof value !== 'object' || value === null) return null;
  return {
    type: 'type' in value ? value.type : undefined,
    archived: 'archived' in value ? value.archived : undefined,
  };
}

/**
 * Whether a cached list key (as `costsKeys.profilesList` builds it:
 * `['costs', 'profiles', orgId, storeId, filters]`) lists the same org, store, type and
 * archived filter as `args`, so that only the search differs. A store or org switch does not
 * reset the query cache, so a previous page of another scope must never stand in for this one.
 */
function isSameProfilesListScope(key: readonly unknown[], args: UseCostProfilesArgs): boolean {
  if (key[0] !== 'costs' || key[1] !== 'profiles') return false;
  if (key[2] !== args.orgId || key[3] !== args.storeId) return false;
  const previous = listScopeFiltersOf(key[4]);
  if (previous === null) return false;
  return previous.type === args.filters?.type && previous.archived === args.filters?.archived;
}

export function useCostProfiles(
  args: UseCostProfilesArgs | null,
): UseQueryResult<ListCostProfilesResponse> {
  const filters = normalizeFilters(args?.filters);
  return useQuery<ListCostProfilesResponse>({
    queryKey:
      args !== null
        ? costsKeys.profilesList(args.orgId, args.storeId, filters)
        : ['costs', 'profiles', '__disabled__'],
    queryFn: () => {
      if (args === null) throw new Error('useCostProfiles called with null args');
      return listCostProfiles({ orgId: args.orgId, storeId: args.storeId, filters });
    },
    enabled: args !== null,
    // While a new search loads, the previous page of the same list stays on screen (the
    // pickers render it as not selectable), so a picker never flashes "no results".
    placeholderData: (previous, previousQuery) =>
      args !== null &&
      previousQuery !== undefined &&
      isSameProfilesListScope(previousQuery.queryKey, args)
        ? previous
        : undefined,
    // Every caller is a profile picker that renders its own load error with a
    // retry (`CostProfilePickerLoadError`), so the global toast stays quiet.
    meta: { silent: true },
  });
}

/**
 * Cursor-paginated variant of the profiles list. The list endpoint is
 * cursor-based (CursorMeta.nextCursor) — the old single-page useQuery made
 * every profile beyond the first page unreachable from the UI. Pages are
 * flattened by the consumer; `fetchNextPage` drives the load-more footer.
 * `q` is trimmed and dropped when empty, as in `useCostProfiles`.
 */
export function useCostProfilesInfinite(
  args: UseCostProfilesArgs | null,
): UseInfiniteQueryResult<InfiniteData<ListCostProfilesResponse>> {
  const filters = normalizeFilters(args?.filters);
  return useInfiniteQuery<
    ListCostProfilesResponse,
    Error,
    InfiniteData<ListCostProfilesResponse>,
    readonly unknown[],
    string | undefined
  >({
    queryKey:
      args !== null
        ? ([...costsKeys.profilesList(args.orgId, args.storeId, filters), 'infinite'] as const)
        : (['costs', 'profiles', '__disabled__', 'infinite'] as const),
    queryFn: ({ pageParam }) => {
      if (args === null) throw new Error('useCostProfilesInfinite called with null args');
      return listCostProfiles({
        orgId: args.orgId,
        storeId: args.storeId,
        filters: { ...filters, ...(pageParam !== undefined ? { cursor: pageParam } : {}) },
      });
    },
    initialPageParam: undefined,
    getNextPageParam: (lastPage) => lastPage.meta.nextCursor ?? undefined,
    enabled: args !== null,
  });
}
