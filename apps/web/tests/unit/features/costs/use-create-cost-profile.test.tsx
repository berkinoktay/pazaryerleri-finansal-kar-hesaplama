import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it } from 'vitest';

import { useCreateCostProfile } from '@/features/costs/hooks/use-create-cost-profile';
import { costsKeys } from '@/features/costs/hooks/costs-keys';

import { HttpResponse, http, server } from '../../../helpers/msw';
import { hasPausedMutation, reconnect, rejectionOf, whileOffline } from '../../../helpers/offline';

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const OTHER_ORG_ID = '00000000-0000-0000-0000-0000000000ff';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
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

const PROFILE_RESPONSE = {
  id: PROFILE_ID,
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Test COGS',
  type: 'COGS' as const,
  chargeBasis: 'PER_UNIT' as const,
  amountGross: '10.00',
  vatRate: 18,
  note: null,
  archivedAt: null,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-05-09T12:00:00Z',
  updatedAt: '2026-05-09T12:00:00Z',
};

describe('useCreateCostProfile', () => {
  it('runs the mutation and invalidates the profiles list key', async () => {
    server.use(
      http.post(`http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(PROFILE_RESPONSE, { status: 201 }),
      ),
    );

    const queryClient = makeQueryClient();
    // Pre-seed BOTH orgs' profiles lists so we can assert the invalidation is
    // scoped to the acting org and never touches another tenant's cache entry.
    queryClient.setQueryData(costsKeys.profiles(ORG_ID), { data: [], meta: {} });
    queryClient.setQueryData(costsKeys.profiles(OTHER_ORG_ID), { data: [], meta: {} });

    const { result } = renderHook(() => useCreateCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });

    result.current.mutate({
      orgId: ORG_ID,
      body: {
        storeId: STORE_ID,
        name: 'Test COGS',
        type: 'COGS',
        amountGross: '10.00',
        vatRate: 18,
      },
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.id).toBe(PROFILE_ID);

    // After success, the acting org's profiles list is invalidated (stale)...
    expect(queryClient.getQueryState(costsKeys.profiles(ORG_ID))?.isInvalidated).toBe(true);
    // ...and the other org's cached list is left untouched (tenant isolation).
    expect(queryClient.getQueryState(costsKeys.profiles(OTHER_ORG_ID))?.isInvalidated).toBe(false);
  });

  it('sends the charge basis and returns the saved one', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.post(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles`,
        async ({ request }) => {
          bodies.push(await request.json());
          return HttpResponse.json(
            { ...PROFILE_RESPONSE, type: 'OTHER', chargeBasis: 'PER_ORDER' },
            { status: 201 },
          );
        },
      ),
    );
    const { result } = renderHook(() => useCreateCostProfile(), {
      wrapper: makeWrapper(makeQueryClient()),
    });

    result.current.mutate({
      orgId: ORG_ID,
      body: {
        storeId: STORE_ID,
        name: 'Shipping bag',
        type: 'OTHER',
        chargeBasis: 'PER_ORDER',
        amountGross: '4.00',
        vatRate: 20,
      },
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({ type: 'OTHER', chargeBasis: 'PER_ORDER' });
    expect(result.current.data?.chargeBasis).toBe('PER_ORDER');
  });

  it('fails at once offline instead of pausing and never resends on reconnect', async () => {
    let calls = 0;
    server.use(
      http.post(`http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles`, () => {
        calls += 1;
        return HttpResponse.error();
      }),
    );
    const queryClient = makeQueryClient();
    const { result } = renderHook(() => useCreateCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });

    await whileOffline(queryClient, async () => {
      const rejection = rejectionOf(
        result.current.mutateAsync({
          orgId: ORG_ID,
          body: {
            storeId: STORE_ID,
            name: 'Test COGS',
            type: 'COGS',
            amountGross: '10.00',
            vatRate: 18,
          },
        }),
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
