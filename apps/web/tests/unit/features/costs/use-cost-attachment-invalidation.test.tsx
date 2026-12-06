import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { costsKeys } from '@/features/costs/hooks/costs-keys';
import { useAttachCostProfiles } from '@/features/costs/hooks/use-attach-cost-profiles';
import { useDetachCostProfiles } from '@/features/costs/hooks/use-detach-cost-profiles';
import { useReplaceCostProfiles } from '@/features/costs/hooks/use-replace-cost-profiles';
import {
  CostProfileType,
  type CostProfile,
  type ListVariantCostProfilesResponse,
} from '@/features/costs/types/cost-profile.types';

import { HttpResponse, http, server } from '../../../helpers/msw';

// Attaching, detaching or replacing cost profiles changes which variants miss
// cost. The products list's cost tab and the missing-cost banner count the same
// variants, so both caches must go stale together after each mutation.

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const PROFILE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const VARIANT_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ATTACHMENTS_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profile-attachments`;
const PRODUCTS_LIST_KEY = ['products', 'list', { storeId: 'store-1' }];

function makeQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  client.setQueryData(PRODUCTS_LIST_KEY, { data: [] });
  client.setQueryData(costsKeys.missingCostStats(ORG_ID), { count: 1 });
  return client;
}

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function expectCostCountsInvalidated(client: QueryClient): void {
  expect(client.getQueryState(PRODUCTS_LIST_KEY)?.isInvalidated).toBe(true);
  expect(client.getQueryState(costsKeys.missingCostStats(ORG_ID))?.isInvalidated).toBe(true);
}

// The literal pins the live root's value: today's orders on the live page gain
// or lose the cost, so every successful attachment change refreshes them.
const LIVE_ROOT_INVALIDATION = { queryKey: ['live-performance'] };

const INTERNAL_PROBLEM = {
  type: 'about:blank',
  title: 'Internal Server Error',
  status: 500,
  code: 'INTERNAL_ERROR',
  detail: 'Unexpected failure',
};

const ARGS = { orgId: ORG_ID, profileIds: [PROFILE_ID], variantIds: [VARIANT_ID] };

describe('cost attachment mutations refresh the missing-cost counts', () => {
  it('attach invalidates the products list and the missing-cost stats', async () => {
    server.use(
      http.post(`${ATTACHMENTS_URL}/attach`, () =>
        HttpResponse.json({ attached: 1, bufferEntriesPromoted: 0 }),
      ),
    );
    const client = makeQueryClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useAttachCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(ARGS);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expectCostCountsInvalidated(client);
    expect(invalidateSpy).toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
  });

  it('detach invalidates the products list and the missing-cost stats', async () => {
    server.use(http.post(`${ATTACHMENTS_URL}/detach`, () => HttpResponse.json({ detached: 1 })));
    const client = makeQueryClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useDetachCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(ARGS);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expectCostCountsInvalidated(client);
    expect(invalidateSpy).toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
  });

  it('replace invalidates the products list and the missing-cost stats', async () => {
    server.use(
      http.post(`${ATTACHMENTS_URL}/replace`, () =>
        HttpResponse.json({
          variantsAffected: 1,
          finalProfilesPerVariant: 1,
          bufferEntriesPromoted: 0,
        }),
      ),
    );
    const client = makeQueryClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useReplaceCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(ARGS);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expectCostCountsInvalidated(client);
    expect(invalidateSpy).toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
  });

  it('a failed detach does not refresh live performance', async () => {
    server.use(
      http.post(`${ATTACHMENTS_URL}/detach`, () =>
        HttpResponse.json(INTERNAL_PROBLEM, { status: 500 }),
      ),
    );
    const client = makeQueryClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useDetachCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(ARGS);
    await waitFor(() => expect(result.current.isError).toBe(true));
    // The settle-time invalidation still ran; only the live refresh is held back.
    expectCostCountsInvalidated(client);
    expect(invalidateSpy).not.toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
  });
});

// The server keeps one purchase cost source per variant: attaching a purchase cost
// (COGS) profile deletes the variant's quick amount, any other type leaves it. The
// optimistic patch of the variant's attachment cache mirrors that rule.
const STORE_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const QUICK_AMOUNT = { amountGross: '150.00', vatRate: 20 };

function makeProfile(type: CostProfile['type']): CostProfile {
  return {
    id: PROFILE_ID,
    organizationId: ORG_ID,
    storeId: STORE_ID,
    name: 'Profile',
    type,
    amountGross: '10.00',
    vatRate: 20,
    note: null,
    archivedAt: null,
    createdBy: null,
    updatedBy: null,
    createdAt: '2026-05-01T00:00:00Z',
    updatedAt: '2026-05-01T00:00:00Z',
  };
}

// Attaches `profile` optimistically to a variant that has a quick amount and returns
// the variant's attachment cache once the attach succeeded. No observer is mounted,
// so the settle-time invalidation does not refetch over the optimistic value.
async function attachAndReadCache(
  profile: CostProfile,
): Promise<ListVariantCostProfilesResponse | undefined> {
  server.use(
    http.post(`${ATTACHMENTS_URL}/attach`, () =>
      HttpResponse.json({ attached: 1, bufferEntriesPromoted: 0 }),
    ),
  );
  const client = makeQueryClient();
  const key = costsKeys.variantAttachments(VARIANT_ID);
  client.setQueryData<ListVariantCostProfilesResponse>(key, {
    data: [],
    quickAmount: QUICK_AMOUNT,
  });
  const { result } = renderHook(() => useAttachCostProfiles(), {
    wrapper: makeWrapper(client),
  });

  result.current.mutate({ ...ARGS, optimisticProfiles: [profile] });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  return client.getQueryData<ListVariantCostProfilesResponse>(key);
}

describe('attach mirrors the quick amount rule in its optimistic update', () => {
  it('attaching a purchase cost (COGS) profile clears the cached quick amount', async () => {
    const cogs = makeProfile(CostProfileType.COGS);

    expect(await attachAndReadCache(cogs)).toEqual({ data: [cogs], quickAmount: null });
  });

  it('attaching a packaging profile keeps the cached quick amount', async () => {
    const packaging = makeProfile(CostProfileType.PACKAGING);

    expect(await attachAndReadCache(packaging)).toEqual({
      data: [packaging],
      quickAmount: QUICK_AMOUNT,
    });
  });
});
