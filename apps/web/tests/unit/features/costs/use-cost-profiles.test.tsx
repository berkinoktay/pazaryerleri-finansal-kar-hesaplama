import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { costsKeys } from '@/features/costs/hooks/costs-keys';
import {
  useCostProfiles,
  useCostProfilesInfinite,
  type UseCostProfilesArgs,
} from '@/features/costs/hooks/use-cost-profiles';
import {
  CostProfileType,
  type ListCostProfilesResponse,
} from '@/features/costs/types/cost-profile.types';

import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { HttpResponse, http, server } from '../../../helpers/msw';

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const OTHER_ORG_ID = '00000000-0000-0000-0000-000000000098';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const OTHER_STORE_ID = '00000000-0000-0000-0000-0000000000a2';
const LIST_URL = 'http://localhost:3001/v1/organizations/:orgId/cost-profiles';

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

function listResponse(id: string, name: string): ListCostProfilesResponse {
  return {
    data: [{ ...makeCostProfile({ id, name }), attachedVariantCount: 0 }],
    meta: { nextCursor: null, hasMore: false, limit: 25 },
  };
}

/** A list handler that answers each search right away, except `pendingQ`, which waits for `release`. */
function listHandlerWithPendingSearch(pendingQ: string | null): {
  requests: URL[];
  release: () => void;
} {
  const requests: URL[] = [];
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  server.use(
    http.get(LIST_URL, async ({ request }) => {
      const url = new URL(request.url);
      requests.push(url);
      const q = url.searchParams.get('q') ?? '';
      if (pendingQ !== null && q === pendingQ) await gate;
      return HttpResponse.json(listResponse(`profile-${q || 'none'}`, `Profile ${q}`));
    }),
  );
  return { requests, release: () => release() };
}

describe('useCostProfiles', () => {
  it('sends type, archived and q as query params', async () => {
    const { requests } = listHandlerWithPendingSearch(null);
    const client = makeQueryClient();
    const { result } = renderHook(
      () =>
        useCostProfiles({
          orgId: ORG_ID,
          storeId: STORE_ID,
          filters: { type: CostProfileType.COGS, archived: 'false', q: '  bayrak  ' },
        }),
      { wrapper: makeWrapper(client) },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(requests).toHaveLength(1);
    const params = requests[0]?.searchParams;
    expect(params?.get('storeId')).toBe(STORE_ID);
    expect(params?.get('type')).toBe(CostProfileType.COGS);
    expect(params?.get('archived')).toBe('false');
    expect(params?.get('q')).toBe('bayrak');
  });

  it('a q of spaces is sent as no q and uses the same query key as no q', async () => {
    const { requests } = listHandlerWithPendingSearch(null);
    const client = makeQueryClient();
    const initialProps: { q: string | undefined } = { q: undefined };
    const { result, rerender } = renderHook(
      ({ q }: { q: string | undefined }) =>
        useCostProfiles({
          orgId: ORG_ID,
          storeId: STORE_ID,
          filters: { archived: 'false', ...(q !== undefined ? { q } : {}) },
        }),
      { wrapper: makeWrapper(client), initialProps },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    rerender({ q: '   ' });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(requests).toHaveLength(1);
    expect(requests[0]?.searchParams.has('q')).toBe(false);
    expect(
      client.getQueryData(costsKeys.profilesList(ORG_ID, STORE_ID, { archived: 'false' })),
    ).toBeDefined();
    expect(result.current.isPlaceholderData).toBe(false);
  });

  it('keeps the previous page while a new q loads', async () => {
    const { release } = listHandlerWithPendingSearch('kutu');
    const client = makeQueryClient();
    const { result, rerender } = renderHook(
      ({ q }: { q: string }) =>
        useCostProfiles({ orgId: ORG_ID, storeId: STORE_ID, filters: { archived: 'false', q } }),
      { wrapper: makeWrapper(client), initialProps: { q: 'bayrak' } },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.data[0]?.id).toBe('profile-bayrak');

    rerender({ q: 'kutu' });
    await waitFor(() => expect(result.current.isFetching).toBe(true));
    expect(result.current.data?.data[0]?.id).toBe('profile-bayrak');
    expect(result.current.isPlaceholderData).toBe(true);

    release();
    await waitFor(() => expect(result.current.data?.data[0]?.id).toBe('profile-kutu'));
    expect(result.current.isPlaceholderData).toBe(false);
  });

  it.each<{ label: string; next: UseCostProfilesArgs }>([
    {
      label: 'another store',
      next: { orgId: ORG_ID, storeId: OTHER_STORE_ID, filters: { archived: 'false', q: 'kutu' } },
    },
    {
      label: 'another org',
      next: { orgId: OTHER_ORG_ID, storeId: STORE_ID, filters: { archived: 'false', q: 'kutu' } },
    },
    {
      label: 'another type',
      next: {
        orgId: ORG_ID,
        storeId: STORE_ID,
        filters: { archived: 'false', type: CostProfileType.OTHER, q: 'kutu' },
      },
    },
  ])('a change to $label shows no placeholder from the previous list', async ({ next }) => {
    const { release } = listHandlerWithPendingSearch('kutu');
    const client = makeQueryClient();
    const { result, rerender } = renderHook((args: UseCostProfilesArgs) => useCostProfiles(args), {
      wrapper: makeWrapper(client),
      initialProps: { orgId: ORG_ID, storeId: STORE_ID, filters: { archived: 'false' } },
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    rerender(next);
    await waitFor(() => expect(result.current.isFetching).toBe(true));
    expect(result.current.data).toBeUndefined();
    expect(result.current.isPlaceholderData).toBe(false);

    release();
    await waitFor(() => expect(result.current.data?.data[0]?.id).toBe('profile-kutu'));
  });
});

describe('useCostProfilesInfinite', () => {
  it('the infinite hook trims q too', async () => {
    const { requests } = listHandlerWithPendingSearch(null);
    const client = makeQueryClient();
    const { result, rerender } = renderHook(
      ({ q }: { q: string }) =>
        useCostProfilesInfinite({ orgId: ORG_ID, storeId: STORE_ID, filters: { q } }),
      { wrapper: makeWrapper(client), initialProps: { q: '  bayrak ' } },
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(requests[0]?.searchParams.get('q')).toBe('bayrak');

    rerender({ q: '   ' });
    await waitFor(() => expect(requests).toHaveLength(2));
    expect(requests[1]?.searchParams.has('q')).toBe(false);
  });
});
