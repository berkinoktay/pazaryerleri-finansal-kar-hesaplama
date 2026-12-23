import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { useRestoreCostProfile } from '@/features/costs/hooks/use-restore-cost-profile';
import { costsKeys } from '@/features/costs/hooks/costs-keys';
import type { RestoreLinksMode } from '@/features/costs/types/cost-profile.types';

import { problemApiError } from '../../../helpers/api-error';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { hasPausedMutation, reconnect, rejectionOf, whileOffline } from '../../../helpers/offline';

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const PROFILE_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';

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

const RESTORED_PROFILE = {
  id: PROFILE_ID,
  organizationId: ORG_ID,
  name: 'Ambalaj Maliyeti',
  type: 'OTHER' as const,
  amountGross: '5.00',
  vatRate: 20,
  note: null,
  archivedAt: null,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-05-08T10:00:00Z',
  updatedAt: '2026-05-09T14:00:00Z',
};

const RESTORE_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/restore`;
const NOT_ARCHIVED_STATUS = 409;
const NOT_FOUND_STATUS = 404;

// A stale row: another tab restored the profile, or deleted it. The list is read again in
// both cases; the profile (and its tabs) only while it still exists, since a deleted one
// would answer 404 to each read.
const STALE_ROW_CASES: ReadonlyArray<{
  status: number;
  code: string;
  profileReadAgain: boolean;
}> = [
  { status: NOT_ARCHIVED_STATUS, code: 'COST_PROFILE_NOT_ARCHIVED', profileReadAgain: true },
  { status: NOT_FOUND_STATUS, code: 'COST_PROFILE_NOT_FOUND', profileReadAgain: false },
];

const RESTORE_CASES: ReadonlyArray<{ links: RestoreLinksMode; changedVariantCount: number }> = [
  { links: 'KEEP', changedVariantCount: 3 },
  { links: 'REMOVE', changedVariantCount: 2 },
];

describe('useRestoreCostProfile', () => {
  it('takes the profile off the cached archived list at once and keeps the rest', async () => {
    server.use(
      http.post(RESTORE_URL, () =>
        HttpResponse.json({ ...RESTORED_PROFILE, changedVariantCount: 0 }),
      ),
    );
    const queryClient = makeQueryClient();
    const archived = { ...RESTORED_PROFILE, archivedAt: '2026-05-08T15:00:00Z' };
    const other = { ...archived, id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', name: 'Other' };
    const meta = { nextCursor: null, hasMore: false };
    const archivedKey = [
      ...costsKeys.profilesList(ORG_ID, 'store-1', { archived: 'true' }),
      'infinite',
    ];
    queryClient.setQueryData(archivedKey, {
      pages: [{ data: [archived, other], meta }],
      pageParams: [undefined],
    });

    const { result } = renderHook(() => useRestoreCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });
    result.current.mutate({ orgId: ORG_ID, profileId: PROFILE_ID, links: 'KEEP' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(queryClient.getQueryData(archivedKey)).toEqual({
      pages: [{ data: [other], meta }],
      pageParams: [undefined],
    });
    expect(queryClient.getQueryState(archivedKey)?.isInvalidated).toBe(true);
  });

  it.each(RESTORE_CASES)(
    'sends links $links, exposes changedVariantCount and invalidates the profile, its tabs and the lists',
    async ({ links, changedVariantCount }) => {
      const bodies: unknown[] = [];
      server.use(
        http.post(RESTORE_URL, async ({ request }) => {
          bodies.push(await request.json());
          return HttpResponse.json({ ...RESTORED_PROFILE, changedVariantCount });
        }),
      );

      const queryClient = makeQueryClient();
      queryClient.setQueryData(costsKeys.profile(PROFILE_ID), {
        ...RESTORED_PROFILE,
        archivedAt: '2026-05-08T15:00:00Z',
      });
      queryClient.setQueryData(costsKeys.profiles(ORG_ID), {
        data: [{ ...RESTORED_PROFILE, archivedAt: '2026-05-08T15:00:00Z' }],
        meta: {},
      });
      // The detail page's tabs hang under the profile key, so a restore that removes
      // the links refreshes the attached-variants tab through it.
      queryClient.setQueryData(costsKeys.profileVersions(PROFILE_ID), { data: [], meta: {} });
      queryClient.setQueryData(costsKeys.profileAttachedVariants(PROFILE_ID), {
        data: [],
        meta: {},
      });

      // The products list and the missing-cost banner change with the profile's
      // archived state.
      const productsListKey = ['products', 'list', { storeId: 'store-1' }];
      queryClient.setQueryData(productsListKey, { data: [] });
      queryClient.setQueryData(costsKeys.missingCostStats(ORG_ID), { count: 1 });
      const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

      const { result } = renderHook(() => useRestoreCostProfile(), {
        wrapper: makeWrapper(queryClient),
      });

      result.current.mutate({ orgId: ORG_ID, profileId: PROFILE_ID, links });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(bodies).toEqual([{ links }]);
      expect(result.current.data?.archivedAt).toBeNull();
      expect(result.current.data?.changedVariantCount).toBe(changedVariantCount);

      expect(queryClient.getQueryState(costsKeys.profile(PROFILE_ID))?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(costsKeys.profileVersions(PROFILE_ID))?.isInvalidated).toBe(
        true,
      );
      expect(
        queryClient.getQueryState(costsKeys.profileAttachedVariants(PROFILE_ID))?.isInvalidated,
      ).toBe(true);
      expect(queryClient.getQueryState(costsKeys.profiles(ORG_ID))?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(productsListKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(costsKeys.missingCostStats(ORG_ID))?.isInvalidated).toBe(
        true,
      );
      // Today's orders on the live page gain or lose this cost.
      expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['live-performance'] });
    },
  );

  it.each(STALE_ROW_CASES)(
    'a $status $code invalidates the list (profile and its tabs read again: $profileReadAgain)',
    async ({ status, code, profileReadAgain }) => {
      server.use(
        http.post(RESTORE_URL, () =>
          HttpResponse.json(problemApiError(status, code).problem, { status }),
        ),
      );

      const queryClient = makeQueryClient();
      // A stale tab still shows the profile as archived; another tab already restored or
      // deleted it.
      queryClient.setQueryData(costsKeys.profile(PROFILE_ID), {
        ...RESTORED_PROFILE,
        archivedAt: '2026-05-08T15:00:00Z',
      });
      queryClient.setQueryData(costsKeys.profiles(ORG_ID), {
        data: [{ ...RESTORED_PROFILE, archivedAt: '2026-05-08T15:00:00Z' }],
        meta: {},
      });
      queryClient.setQueryData(costsKeys.profileVersions(PROFILE_ID), { data: [], meta: {} });
      queryClient.setQueryData(costsKeys.profileAttachedVariants(PROFILE_ID), {
        data: [],
        meta: {},
      });
      const productsListKey = ['products', 'list', { storeId: 'store-1' }];
      queryClient.setQueryData(productsListKey, { data: [] });

      const { result } = renderHook(() => useRestoreCostProfile(), {
        wrapper: makeWrapper(queryClient),
      });

      result.current.mutate({ orgId: ORG_ID, profileId: PROFILE_ID, links: 'KEEP' });
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(result.current.error).toMatchObject({ code });

      expect(queryClient.getQueryState(costsKeys.profiles(ORG_ID))?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(costsKeys.profile(PROFILE_ID))?.isInvalidated).toBe(
        profileReadAgain,
      );
      expect(queryClient.getQueryState(costsKeys.profileVersions(PROFILE_ID))?.isInvalidated).toBe(
        profileReadAgain,
      );
      expect(
        queryClient.getQueryState(costsKeys.profileAttachedVariants(PROFILE_ID))?.isInvalidated,
      ).toBe(profileReadAgain);
      // Nothing was restored, so the products list keeps its data.
      expect(queryClient.getQueryState(productsListKey)?.isInvalidated).toBe(false);
    },
  );

  it('fails at once offline instead of pausing and never resends on reconnect', async () => {
    let calls = 0;
    server.use(
      http.post(RESTORE_URL, () => {
        calls += 1;
        return HttpResponse.error();
      }),
    );
    const queryClient = makeQueryClient();
    const { result } = renderHook(() => useRestoreCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });

    await whileOffline(queryClient, async () => {
      const rejection = rejectionOf(
        result.current.mutateAsync({ orgId: ORG_ID, profileId: PROFILE_ID, links: 'KEEP' }),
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
