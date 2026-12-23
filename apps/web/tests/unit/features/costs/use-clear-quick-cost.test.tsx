import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type JsonBodyType } from 'msw';
import { renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { costsKeys } from '@/features/costs/hooks/costs-keys';
import { useClearQuickCost } from '@/features/costs/hooks/use-clear-quick-cost';
import {
  CostProfileType,
  type ListVariantCostProfilesResponse,
} from '@/features/costs/types/cost-profile.types';

import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile, makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { hasPausedMutation, reconnect, rejectionOf, whileOffline } from '../../../helpers/offline';

// A quick-cost clear removes the purchase cost of the listed variants. The hook
// drops the cached quick amount before the response (keeping every other field),
// rolls back on error, and refreshes the caches that count the cost.

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const VARIANT_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CLEAR_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/quick-costs/clear`;
const PRODUCTS_LIST_KEY = ['products', 'list', { storeId: 'store-1' }];
const PROFILES_LIST_KEY = costsKeys.profilesList(ORG_ID, 'store-1', { archived: 'false' });
const LIVE_ROOT_INVALIDATION = { queryKey: ['live-performance'] };

const CLEAR_OK = { clearedVariantCount: 1 };
const INTERNAL_PROBLEM = problemApiError(500, 'INTERNAL_ERROR').problem;

const SEEDED_ENTRY = makeVariantCostProfilesResponse({
  data: [makeCostProfile({ organizationId: ORG_ID, type: CostProfileType.OTHER })],
  quickAmount: { amountGross: '150.00', vatRate: 20 },
  currentCostTry: '160.00',
  defaultQuickVatRate: 20,
});

const ARGS = { orgId: ORG_ID, variantIds: [VARIANT_ID] };

function makeClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  client.setQueryData(PRODUCTS_LIST_KEY, { data: [] });
  client.setQueryData(costsKeys.missingCostStats(ORG_ID), { count: 1 });
  client.setQueryData(costsKeys.variantAttachments(VARIANT_ID), SEEDED_ENTRY);
  client.setQueryData(PROFILES_LIST_KEY, { data: [], meta: { nextCursor: null, hasMore: false } });
  return client;
}

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function readCache(client: QueryClient): ListVariantCostProfilesResponse | undefined {
  return client.getQueryData<ListVariantCostProfilesResponse>(
    costsKeys.variantAttachments(VARIANT_ID),
  );
}

// Holds the POST response until the test releases it; `bodies` fills once the
// handler is entered, which happens only after onMutate has finished.
function gatedClear(
  answer: { status: number; body: JsonBodyType } = { status: 200, body: CLEAR_OK },
): { release: () => void; bodies: unknown[] } {
  const gate: { release: () => void; bodies: unknown[] } = { release: () => {}, bodies: [] };
  const opened = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  server.use(
    http.post(CLEAR_URL, async ({ request }) => {
      const body: unknown = await request.json();
      gate.bodies.push(body);
      await opened;
      return HttpResponse.json(answer.body, { status: answer.status });
    }),
  );
  return gate;
}

describe('useClearQuickCost', () => {
  it('sends a VARIANTS target and drops only the cached quick amount before the response', async () => {
    const gate = gatedClear();
    const client = makeClient();
    const { result } = renderHook(() => useClearQuickCost(), { wrapper: makeWrapper(client) });

    result.current.mutate(ARGS);
    await waitFor(() => expect(gate.bodies).toHaveLength(1));

    expect(gate.bodies).toEqual([{ target: { kind: 'VARIANTS', variantIds: [VARIANT_ID] } }]);
    expect(readCache(client)).toEqual({ ...SEEDED_ENTRY, quickAmount: null });

    gate.release();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data).toEqual(CLEAR_OK);
  });

  it('restores the snapshot when the clear fails', async () => {
    const gate = gatedClear({ status: 500, body: INTERNAL_PROBLEM });
    const client = makeClient();
    const { result } = renderHook(() => useClearQuickCost(), { wrapper: makeWrapper(client) });

    result.current.mutate(ARGS);
    await waitFor(() => expect(gate.bodies).toHaveLength(1));
    expect(readCache(client)?.quickAmount).toBeNull();

    gate.release();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(readCache(client)).toEqual(SEEDED_ENTRY);
  });

  it('invalidates the variant, the products list, the missing-cost stats and the profile lists, and refreshes live performance', async () => {
    server.use(http.post(CLEAR_URL, () => HttpResponse.json(CLEAR_OK)));
    const client = makeClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const onSuccess = vi.fn();
    const { result } = renderHook(() => useClearQuickCost({ onSuccess }), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(ARGS);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(client.getQueryState(costsKeys.variantAttachments(VARIANT_ID))?.isInvalidated).toBe(
      true,
    );
    expect(client.getQueryState(PRODUCTS_LIST_KEY)?.isInvalidated).toBe(true);
    expect(client.getQueryState(costsKeys.missingCostStats(ORG_ID))?.isInvalidated).toBe(true);
    expect(client.getQueryState(PROFILES_LIST_KEY)?.isInvalidated).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });

  it('a failed clear still invalidates but does not refresh live performance', async () => {
    server.use(http.post(CLEAR_URL, () => HttpResponse.json(INTERNAL_PROBLEM, { status: 500 })));
    const client = makeClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const onSuccess = vi.fn();
    const { result } = renderHook(() => useClearQuickCost({ onSuccess }), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(ARGS);
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(client.getQueryState(costsKeys.variantAttachments(VARIANT_ID))?.isInvalidated).toBe(
      true,
    );
    expect(client.getQueryState(PRODUCTS_LIST_KEY)?.isInvalidated).toBe(true);
    expect(client.getQueryState(costsKeys.missingCostStats(ORG_ID))?.isInvalidated).toBe(true);
    expect(client.getQueryState(PROFILES_LIST_KEY)?.isInvalidated).toBe(true);
    expect(invalidateSpy).not.toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
    expect(onSuccess).not.toHaveBeenCalled();
  });

  it('fails at once offline instead of pausing, restores the quick amount and never resends on reconnect', async () => {
    let calls = 0;
    server.use(
      http.post(CLEAR_URL, () => {
        calls += 1;
        return HttpResponse.error();
      }),
    );
    const client = makeClient();
    const { result } = renderHook(() => useClearQuickCost(), { wrapper: makeWrapper(client) });

    await whileOffline(client, async () => {
      const rejection = rejectionOf(result.current.mutateAsync(ARGS));
      // A paused write would stay pending: waitFor then fails instead of the test hanging.
      await waitFor(() => expect(result.current.isError).toBe(true));

      expect(await rejection).toMatchObject({ code: 'NETWORK_ERROR' });
      expect(result.current.isPending).toBe(false);
      expect(hasPausedMutation(client)).toBe(false);
      expect(readCache(client)).toEqual(SEEDED_ENTRY);

      await reconnect(client);
      expect(calls).toBe(1);
    });
  });
});
