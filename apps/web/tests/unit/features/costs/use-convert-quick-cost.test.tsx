import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { costsKeys } from '@/features/costs/hooks/costs-keys';
import { useConvertQuickCost } from '@/features/costs/hooks/use-convert-quick-cost';

import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile, makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { HttpResponse, http, server } from '../../../helpers/msw';

// Turning a quick amount into a named profile changes what the variant's cost
// popover lists (a profile instead of the quick amount), adds a profile to the
// store's lists and changes the products list's cost source, so all three
// caches go stale after every convert. A failed one counts too: a lost answer
// may hide a finished convert, and a missing quick amount means the cached one
// is out of date. Only a successful convert refreshes live performance.

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const VARIANT_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const CONVERT_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/quick-costs/convert`;
const PRODUCTS_LIST_KEY = ['products', 'list', { storeId: STORE_ID }];
const PROFILES_LIST_KEY = costsKeys.profilesList(ORG_ID, STORE_ID, { archived: 'false' });
const LIVE_ROOT_INVALIDATION = { queryKey: ['live-performance'] };

const CONVERTED = makeCostProfile({
  id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa',
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Flag 100x150',
  amountGross: '150.00',
  vatRate: 20,
});

const ARGS = { orgId: ORG_ID, variantId: VARIANT_ID, name: 'Flag 100x150' };

function makeClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  client.setQueryData(PRODUCTS_LIST_KEY, { data: [] });
  client.setQueryData(PROFILES_LIST_KEY, { data: [], meta: { nextCursor: null, hasMore: false } });
  client.setQueryData(
    costsKeys.variantAttachments(VARIANT_ID),
    makeVariantCostProfilesResponse({ quickAmount: { amountGross: '150.00', vatRate: 20 } }),
  );
  return client;
}

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function isInvalidated(client: QueryClient, queryKey: readonly unknown[]): boolean | undefined {
  return client.getQueryState(queryKey)?.isInvalidated;
}

function refusal(status: number, code: string) {
  return HttpResponse.json(problemApiError(status, code).problem, { status });
}

describe('useConvertQuickCost', () => {
  it('posts variantId and name to the convert route', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.post(CONVERT_URL, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(CONVERTED);
      }),
    );
    const client = makeClient();
    const { result } = renderHook(() => useConvertQuickCost(), { wrapper: makeWrapper(client) });

    result.current.mutate(ARGS);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(bodies).toEqual([{ variantId: VARIANT_ID, name: 'Flag 100x150' }]);
    expect(result.current.data).toEqual(CONVERTED);
  });

  it("invalidates the variant's attachments, the profile lists and the products list on success", async () => {
    server.use(http.post(CONVERT_URL, () => HttpResponse.json(CONVERTED)));
    const client = makeClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useConvertQuickCost(), { wrapper: makeWrapper(client) });

    result.current.mutate(ARGS);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(isInvalidated(client, costsKeys.variantAttachments(VARIANT_ID))).toBe(true);
    expect(isInvalidated(client, PROFILES_LIST_KEY)).toBe(true);
    expect(isInvalidated(client, PRODUCTS_LIST_KEY)).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
  });

  it.each([
    {
      failure: 'a lost answer',
      respond: () => HttpResponse.error(),
      code: 'NETWORK_ERROR',
    },
    {
      failure: 'a variant whose quick amount is gone',
      respond: () => refusal(404, 'QUICK_COST_NOT_FOUND'),
      code: 'QUICK_COST_NOT_FOUND',
    },
    {
      failure: 'a name already in use',
      respond: () => refusal(409, 'COST_PROFILE_NAME_TAKEN'),
      code: 'COST_PROFILE_NAME_TAKEN',
    },
  ])(
    '$failure invalidates the same three caches but not live performance',
    async ({ respond, code }) => {
      server.use(http.post(CONVERT_URL, respond));
      const client = makeClient();
      const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
      const { result } = renderHook(() => useConvertQuickCost(), { wrapper: makeWrapper(client) });

      result.current.mutate(ARGS);
      await waitFor(() => expect(result.current.isError).toBe(true));

      expect(result.current.error).toMatchObject({ code });
      expect(isInvalidated(client, costsKeys.variantAttachments(VARIANT_ID))).toBe(true);
      expect(isInvalidated(client, PROFILES_LIST_KEY)).toBe(true);
      expect(isInvalidated(client, PRODUCTS_LIST_KEY)).toBe(true);
      expect(invalidateSpy).not.toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
    },
  );
});
