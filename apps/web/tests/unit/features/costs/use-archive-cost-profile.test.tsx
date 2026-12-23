import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { useArchiveCostProfile } from '@/features/costs/hooks/use-archive-cost-profile';
import { costsKeys } from '@/features/costs/hooks/costs-keys';

import { HttpResponse, http, server } from '../../../helpers/msw';
import { hasPausedMutation, reconnect, rejectionOf, whileOffline } from '../../../helpers/offline';

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const PROFILE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function makeQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000, staleTime: 0 },
      mutations: { retry: false },
    },
  });
}

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

const ARCHIVED_PROFILE = {
  id: PROFILE_ID,
  organizationId: ORG_ID,
  name: 'Test COGS',
  type: 'COGS' as const,
  amountGross: '10.00',
  vatRate: 18,
  note: null,
  archivedAt: '2026-05-09T13:00:00Z',
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-05-09T12:00:00Z',
  updatedAt: '2026-05-09T13:00:00Z',
};

describe('useArchiveCostProfile', () => {
  it('runs the mutation and invalidates profile + profiles list + variant attachments', async () => {
    server.use(
      http.post(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/archive`,
        () => HttpResponse.json(ARCHIVED_PROFILE),
      ),
    );

    const queryClient = makeQueryClient();
    // Pre-seed all keys that should be invalidated
    queryClient.setQueryData(costsKeys.profile(PROFILE_ID), {
      ...ARCHIVED_PROFILE,
      archivedAt: null,
    });
    queryClient.setQueryData(costsKeys.profiles(ORG_ID), {
      data: [{ ...ARCHIVED_PROFILE, archivedAt: null }],
      meta: {},
    });

    // The products list and the missing-cost banner change with the profile's
    // archived state.
    const productsListKey = ['products', 'list', { storeId: 'store-1' }];
    queryClient.setQueryData(productsListKey, { data: [] });
    queryClient.setQueryData(costsKeys.missingCostStats(ORG_ID), { count: 1 });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    const { result } = renderHook(() => useArchiveCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });

    result.current.mutate({ orgId: ORG_ID, profileId: PROFILE_ID });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.archivedAt).toBe('2026-05-09T13:00:00Z');

    // profile(PROFILE_ID) should be invalidated
    expect(queryClient.getQueryState(costsKeys.profile(PROFILE_ID))?.isInvalidated).toBe(true);
    // profiles() should be invalidated
    expect(queryClient.getQueryState(costsKeys.profiles(ORG_ID))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(productsListKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(costsKeys.missingCostStats(ORG_ID))?.isInvalidated).toBe(true);
    // Today's orders on the live page gain or lose this cost.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['live-performance'] });
  });

  it('takes the profile off the cached lists at once, single page and infinite, and keeps the rest', async () => {
    server.use(
      http.post(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/archive`,
        () => HttpResponse.json(ARCHIVED_PROFILE),
      ),
    );
    const queryClient = makeQueryClient();
    const active = { ...ARCHIVED_PROFILE, archivedAt: null };
    const other = { ...active, id: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', name: 'Other' };
    const meta = { nextCursor: null, hasMore: false };
    const pickerKey = costsKeys.profilesList(ORG_ID, 'store-1', { archived: 'false' });
    const infiniteKey = [...pickerKey, 'infinite'];
    queryClient.setQueryData(pickerKey, { data: [active, other], meta });
    queryClient.setQueryData(infiniteKey, {
      pages: [
        { data: [active], meta: { nextCursor: 'cursor-2', hasMore: true } },
        { data: [other], meta },
      ],
      pageParams: [undefined, 'cursor-2'],
    });

    const { result } = renderHook(() => useArchiveCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });
    result.current.mutate({ orgId: ORG_ID, profileId: PROFILE_ID });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // Nothing reads the lists here, so what is left is what the write itself took away.
    expect(queryClient.getQueryData(pickerKey)).toEqual({ data: [other], meta });
    expect(queryClient.getQueryData(infiniteKey)).toEqual({
      pages: [
        { data: [], meta: { nextCursor: 'cursor-2', hasMore: true } },
        { data: [other], meta },
      ],
      pageParams: [undefined, 'cursor-2'],
    });
    expect(queryClient.getQueryState(infiniteKey)?.isInvalidated).toBe(true);
  });

  it('fails at once offline instead of pausing and never resends on reconnect', async () => {
    let calls = 0;
    server.use(
      http.post(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/archive`,
        () => {
          calls += 1;
          return HttpResponse.error();
        },
      ),
    );
    const queryClient = makeQueryClient();
    const { result } = renderHook(() => useArchiveCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });

    await whileOffline(queryClient, async () => {
      const rejection = rejectionOf(
        result.current.mutateAsync({ orgId: ORG_ID, profileId: PROFILE_ID }),
      );
      // A paused write would stay pending: waitFor then fails instead of the test hanging.
      await waitFor(() => expect(result.current.isError).toBe(true));

      expect(await rejection).toMatchObject({ code: 'NETWORK_ERROR' });
      expect(result.current.isPending).toBe(false);
      expect(hasPausedMutation(queryClient)).toBe(false);

      await reconnect(queryClient);
      expect(calls).toBe(1);
    });
  });
});
