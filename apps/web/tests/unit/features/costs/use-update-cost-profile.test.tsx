import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { useUpdateCostProfile } from '@/features/costs/hooks/use-update-cost-profile';
import { costsKeys } from '@/features/costs/hooks/costs-keys';
import { productKeys } from '@/features/products/query-keys';

import { hold } from '../../../helpers/hold';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { hasPausedMutation, reconnect, rejectionOf, whileOffline } from '../../../helpers/offline';

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILE_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const VARIANT_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';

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

const BASE_PROFILE = {
  id: PROFILE_ID,
  organizationId: ORG_ID,
  name: 'COGS v1',
  type: 'COGS' as const,
  amountGross: '10.00',
  vatRate: 18,
  note: null,
  archivedAt: null,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-05-09T12:00:00Z',
  updatedAt: '2026-05-09T12:00:00Z',
};

describe('useUpdateCostProfile', () => {
  it('runs the mutation and invalidates profile, versions, profiles list, and products', async () => {
    const UPDATED_PROFILE = { ...BASE_PROFILE, name: 'COGS v2', amountGross: '15.00' };

    server.use(
      http.patch(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
        () => HttpResponse.json(UPDATED_PROFILE),
      ),
    );

    const queryClient = makeQueryClient();
    queryClient.setQueryData(costsKeys.profile(PROFILE_ID), BASE_PROFILE);
    queryClient.setQueryData(costsKeys.profileVersions(PROFILE_ID), { data: [], meta: {} });
    queryClient.setQueryData(costsKeys.profiles(ORG_ID), { data: [BASE_PROFILE], meta: {} });
    // Seed a products cache entry to assert it gets invalidated
    queryClient.setQueryData(productKeys.all, []);
    // An open cost popover of any variant lists the profile with its amount.
    queryClient.setQueryData(costsKeys.variantAttachments(VARIANT_ID), { data: [BASE_PROFILE] });
    const invalidateSpy = vi.spyOn(queryClient, 'invalidateQueries');

    const { result } = renderHook(() => useUpdateCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });

    result.current.mutate({
      orgId: ORG_ID,
      profileId: PROFILE_ID,
      body: {
        name: 'COGS v2',
        amountGross: '15.00',
        vatRate: 18,
      },
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.data?.name).toBe('COGS v2');

    // All four keys from the invalidation matrix should be invalidated
    expect(queryClient.getQueryState(costsKeys.profile(PROFILE_ID))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(costsKeys.profileVersions(PROFILE_ID))?.isInvalidated).toBe(
      true,
    );
    expect(queryClient.getQueryState(costsKeys.profiles(ORG_ID))?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(productKeys.all)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(costsKeys.variantAttachments(VARIANT_ID))?.isInvalidated).toBe(
      true,
    );
    // A new amount changes the cost and profit of today's orders on the live page.
    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: ['live-performance'] });
  });

  it('sends the charge basis, returns the saved one and writes it into the cached lists', async () => {
    const PER_UNIT_EXPENSE = {
      ...BASE_PROFILE,
      type: 'OTHER' as const,
      chargeBasis: 'PER_UNIT' as const,
    };
    const bodies: unknown[] = [];
    server.use(
      http.patch(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
        async ({ request }) => {
          bodies.push(await request.json());
          return HttpResponse.json({ ...PER_UNIT_EXPENSE, chargeBasis: 'PER_ORDER' });
        },
      ),
    );
    const queryClient = makeQueryClient();
    queryClient.setQueryData(costsKeys.variantAttachments(VARIANT_ID), {
      data: [{ ...PER_UNIT_EXPENSE, linkQuantity: 1 }],
    });
    const { result } = renderHook(() => useUpdateCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });

    result.current.mutate({
      orgId: ORG_ID,
      profileId: PROFILE_ID,
      body: { chargeBasis: 'PER_ORDER' },
    });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(bodies).toEqual([{ chargeBasis: 'PER_ORDER' }]);
    expect(result.current.data?.chargeBasis).toBe('PER_ORDER');
    expect(queryClient.getQueryData(costsKeys.variantAttachments(VARIANT_ID))).toMatchObject({
      data: [{ id: PROFILE_ID, chargeBasis: 'PER_ORDER' }],
    });
  });

  it('writes the saved profile into every cached variant list before the refetch; server facts stay', async () => {
    const UPDATED_PROFILE = { ...BASE_PROFILE, amountGross: '15.00' };
    const OTHER_ROW = {
      ...BASE_PROFILE,
      id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
      name: 'Kutu',
      linkQuantity: 1,
    };
    const OTHER_VARIANT_ID = 'ffffffff-ffff-ffff-ffff-ffffffffffff';

    server.use(
      http.patch(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
        () => HttpResponse.json(UPDATED_PROFILE),
      ),
    );

    const queryClient = makeQueryClient();
    queryClient.setQueryData(costsKeys.variantAttachments(VARIANT_ID), {
      data: [{ ...BASE_PROFILE, linkQuantity: 10 }, OTHER_ROW],
      currentCostTry: '20.00',
      quickAmount: null,
      defaultQuickVatRate: 20,
    });
    // A variant whose popover is closed: no observer, so the invalidation does not refetch it.
    queryClient.setQueryData(costsKeys.variantAttachments(OTHER_VARIANT_ID), {
      data: [OTHER_ROW],
      currentCostTry: '10.00',
      quickAmount: null,
      defaultQuickVatRate: 20,
    });
    // The disabled placeholder shares the prefix and never holds data.
    queryClient
      .getQueryCache()
      .build(queryClient, { queryKey: ['costs', 'variant', '__disabled__'] });

    const { result } = renderHook(() => useUpdateCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });

    result.current.mutate({ orgId: ORG_ID, profileId: PROFILE_ID, body: { amountGross: '15.00' } });

    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(queryClient.getQueryData(costsKeys.variantAttachments(VARIANT_ID))).toEqual({
      // The saved profile carries no link quantity: the row keeps its own.
      data: [{ ...UPDATED_PROFILE, linkQuantity: 10 }, OTHER_ROW],
      // The total is the server's to recompute: the refetch brings it.
      currentCostTry: '20.00',
      quickAmount: null,
      defaultQuickVatRate: 20,
    });
    expect(queryClient.getQueryData(costsKeys.variantAttachments(OTHER_VARIANT_ID))).toEqual({
      data: [OTHER_ROW],
      currentCostTry: '10.00',
      quickAmount: null,
      defaultQuickVatRate: 20,
    });
    expect(queryClient.getQueryData(['costs', 'variant', '__disabled__'])).toBeUndefined();
    expect(queryClient.getQueryState(costsKeys.variantAttachments(VARIANT_ID))?.isInvalidated).toBe(
      true,
    );
  });

  it("a closed popover's read still in flight cannot overwrite the patch", async () => {
    const UPDATED_PROFILE = { ...BASE_PROFILE, amountGross: '15.00' };
    const OLD_LIST = {
      data: [{ ...BASE_PROFILE, linkQuantity: 1 }],
      currentCostTry: '10.00',
      quickAmount: null,
      defaultQuickVatRate: 20,
    };
    server.use(
      http.patch(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
        () => HttpResponse.json(UPDATED_PROFILE),
      ),
    );
    const queryClient = makeQueryClient();
    queryClient.setQueryData(costsKeys.variantAttachments(VARIANT_ID), OLD_LIST);
    let releaseRead = (): void => {};
    const readHeld = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    // A read with no observer: the popover closed while it ran, so no invalidation cancels it.
    const staleRead = queryClient
      .fetchQuery({
        queryKey: costsKeys.variantAttachments(VARIANT_ID),
        queryFn: async () => {
          await readHeld;
          return OLD_LIST;
        },
      })
      .catch(() => undefined);

    const { result } = renderHook(() => useUpdateCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });
    try {
      result.current.mutate({
        orgId: ORG_ID,
        profileId: PROFILE_ID,
        body: { amountGross: '15.00' },
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
    } finally {
      releaseRead();
    }
    await staleRead;

    expect(queryClient.getQueryData(costsKeys.variantAttachments(VARIANT_ID))).toEqual({
      ...OLD_LIST,
      data: [{ ...UPDATED_PROFILE, linkQuantity: 1 }],
    });
  });

  it('writes the saved profile into every cached profile list, single-page or infinite; the variant count stays', async () => {
    const UPDATED_PROFILE = { ...BASE_PROFILE, amountGross: '15.00' };
    const LISTED = { ...BASE_PROFILE, attachedVariantCount: 3 };
    const OTHER_LISTED = {
      ...BASE_PROFILE,
      id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
      name: 'Kutu',
      attachedVariantCount: 1,
    };
    server.use(
      http.patch(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
        () => HttpResponse.json(UPDATED_PROFILE),
      ),
    );
    const singleKey = costsKeys.profilesList(ORG_ID, STORE_ID, { archived: 'false' });
    const infiniteKey = [...singleKey, 'infinite'];
    const firstPage = { data: [OTHER_LISTED], meta: { nextCursor: 'cursor-2', hasMore: true } };
    const lastPage = { data: [LISTED], meta: { nextCursor: null, hasMore: false } };
    const queryClient = makeQueryClient();
    queryClient.setQueryData(singleKey, { ...lastPage, data: [LISTED, OTHER_LISTED] });
    queryClient.setQueryData(infiniteKey, {
      pages: [firstPage, lastPage],
      pageParams: [undefined, 'cursor-2'],
    });

    const { result } = renderHook(() => useUpdateCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });
    result.current.mutate({ orgId: ORG_ID, profileId: PROFILE_ID, body: { amountGross: '15.00' } });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const updatedRow = { ...UPDATED_PROFILE, attachedVariantCount: 3 };
    expect(queryClient.getQueryData(singleKey)).toEqual({
      ...lastPage,
      data: [updatedRow, OTHER_LISTED],
    });
    expect(queryClient.getQueryData(infiniteKey)).toEqual({
      pages: [firstPage, { ...lastPage, data: [updatedRow] }],
      pageParams: [undefined, 'cursor-2'],
    });
    expect(queryClient.getQueryState(singleKey)?.isInvalidated).toBe(true);
    expect(queryClient.getQueryState(infiniteKey)?.isInvalidated).toBe(true);
  });

  it('a profile list read still in flight cannot overwrite the patch', async () => {
    const UPDATED_PROFILE = { ...BASE_PROFILE, amountGross: '15.00' };
    const OLD_LIST = {
      data: [{ ...BASE_PROFILE, attachedVariantCount: 3 }],
      meta: { nextCursor: null, hasMore: false },
    };
    server.use(
      http.patch(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
        () => HttpResponse.json(UPDATED_PROFILE),
      ),
    );
    const listKey = costsKeys.profilesList(ORG_ID, STORE_ID, { archived: 'false' });
    const queryClient = makeQueryClient();
    queryClient.setQueryData(listKey, OLD_LIST);
    const read = hold();
    // A read with no observer: its picker closed while it ran, so no invalidation cancels it.
    const staleRead = queryClient
      .fetchQuery({
        queryKey: listKey,
        queryFn: async () => {
          await read.promise;
          return OLD_LIST;
        },
      })
      .catch(() => undefined);

    const { result } = renderHook(() => useUpdateCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });
    try {
      result.current.mutate({
        orgId: ORG_ID,
        profileId: PROFILE_ID,
        body: { amountGross: '15.00' },
      });
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
    } finally {
      read.release();
    }
    await staleRead;

    expect(queryClient.getQueryData(listKey)).toEqual({
      ...OLD_LIST,
      data: [{ ...UPDATED_PROFILE, attachedVariantCount: 3 }],
    });
  });

  // The quick cost conflict dialog waits on this write: a paused one would keep it pending.
  it('fails at once offline instead of pausing and never resends on reconnect', async () => {
    let calls = 0;
    server.use(
      http.patch(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
        () => {
          calls += 1;
          return HttpResponse.error();
        },
      ),
    );
    const queryClient = makeQueryClient();
    const { result } = renderHook(() => useUpdateCostProfile(), {
      wrapper: makeWrapper(queryClient),
    });

    await whileOffline(queryClient, async () => {
      const rejection = rejectionOf(
        result.current.mutateAsync({
          orgId: ORG_ID,
          profileId: PROFILE_ID,
          body: { amountGross: '15.00' },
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
