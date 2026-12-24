import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { getVariantCostProfiles } from '@/features/costs/api/get-variant-cost-profiles.api';
import { costsKeys } from '@/features/costs/hooks/costs-keys';
import { useSetCostLinkQuantity } from '@/features/costs/hooks/use-set-cost-link-quantity';
import { useVariantCostProfiles } from '@/features/costs/hooks/use-variant-cost-profiles';
import {
  CostProfileType,
  type ListVariantCostProfilesResponse,
} from '@/features/costs/types/cost-profile.types';

import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile, makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { hold } from '../../../helpers/hold';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { hasPausedMutation, reconnect, rejectionOf, whileOffline } from '../../../helpers/offline';

// The quantity edit changes one existing link through its own update-only route. The hook
// shows the new quantity before the answer, puts the old one back when the server refuses,
// and refetches in both cases: a refusal can mean another session removed the link.

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const VARIANT_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const OTHER_VARIANT_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const PROFILE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const PACKAGING_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const API = `http://localhost:3001/v1/organizations/${ORG_ID}`;
const VARIANT_URL = `${API}/variants/${VARIANT_ID}/cost-profiles`;
const QUANTITY_URL = `${VARIANT_URL}/${PROFILE_ID}`;
const PRODUCTS_LIST_KEY = ['products', 'list', { storeId: 'store-1' }];
const LIVE_ROOT_INVALIDATION = { queryKey: ['live-performance'] };

const FLAG = makeCostProfile({
  id: PROFILE_ID,
  organizationId: ORG_ID,
  name: 'Flag',
  type: CostProfileType.COGS,
});
const PACKAGING = makeCostProfile({
  id: PACKAGING_ID,
  organizationId: ORG_ID,
  name: 'Packaging',
  type: CostProfileType.OTHER,
});

const VARIABLES = {
  orgId: ORG_ID,
  variantId: VARIANT_ID,
  profileId: PROFILE_ID,
  quantity: 10,
};

const SEED = makeVariantCostProfilesResponse({
  data: [{ ...FLAG, linkQuantity: 2 }, PACKAGING],
  currentCostTry: '75.00',
  defaultQuickVatRate: 20,
});
// The total is the server's to compute: the optimistic entry keeps the cached one.
const PATCHED = { ...SEED, data: [{ ...FLAG, linkQuantity: 10 }, SEED.data[1]] };

const NOT_FOUND_PROBLEM = problemApiError(404, 'NOT_FOUND').problem;

function makeClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  client.setQueryData(PRODUCTS_LIST_KEY, { data: [] });
  return client;
}

function makeSeededClient(): QueryClient {
  const client = makeClient();
  client.setQueryData(costsKeys.variantAttachments(VARIANT_ID), SEED);
  return client;
}

function makeWrapper(client: QueryClient) {
  return function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function readCache(
  client: QueryClient,
  variantId: string = VARIANT_ID,
): ListVariantCostProfilesResponse | undefined {
  return client.getQueryData<ListVariantCostProfilesResponse>(
    costsKeys.variantAttachments(variantId),
  );
}

// Records every PATCH body of the variant's profile link and answers with the new quantity.
function capturePatch(): unknown[] {
  const bodies: unknown[] = [];
  server.use(
    http.patch(QUANTITY_URL, async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({ quantity: VARIABLES.quantity, changed: true });
    }),
  );
  return bodies;
}

function refusePatch(status: number, body: ReturnType<typeof problemApiError>['problem']): void {
  server.use(http.patch(QUANTITY_URL, () => HttpResponse.json(body, { status })));
}

describe('useSetCostLinkQuantity request', () => {
  it("sends PATCH with the quantity to the variant's profile link and calls no attach", async () => {
    const bodies = capturePatch();
    let attachCalls = 0;
    server.use(
      http.post(`${API}/cost-profile-attachments/attach`, () => {
        attachCalls += 1;
        return HttpResponse.json({});
      }),
    );
    const { result } = renderHook(() => useSetCostLinkQuantity(), {
      wrapper: makeWrapper(makeSeededClient()),
    });

    result.current.mutate(VARIABLES);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(bodies).toEqual([{ quantity: 10 }]);
    expect(attachCalls).toBe(0);
    expect(result.current.data).toEqual({ quantity: 10, changed: true });
  });

  it('runs onSuccess after a successful edit only', async () => {
    const onSuccess = vi.fn();
    const { result } = renderHook(() => useSetCostLinkQuantity({ onSuccess }), {
      wrapper: makeWrapper(makeSeededClient()),
    });

    refusePatch(404, NOT_FOUND_PROBLEM);
    result.current.mutate(VARIABLES);
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(onSuccess).not.toHaveBeenCalled();

    capturePatch();
    result.current.mutate(VARIABLES);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(onSuccess).toHaveBeenCalledTimes(1);
  });
});

describe('useSetCostLinkQuantity optimistic patch', () => {
  it('shows the new quantity at once and restores the old one on a 404, then refetches the variant entry', async () => {
    // What the other session left: the link is gone, a quick amount took its place.
    const leftByOther = makeVariantCostProfilesResponse({
      data: [PACKAGING],
      quickAmount: { amountGross: '150.00', vatRate: 20 },
      currentCostTry: '175.00',
      defaultQuickVatRate: 20,
    });
    const patchGate = hold();
    const refetchGate = hold();
    const reads = { count: 0 };
    server.use(
      http.get(VARIANT_URL, async () => {
        reads.count += 1;
        if (reads.count === 1) return HttpResponse.json(SEED);
        await refetchGate.promise;
        return HttpResponse.json(leftByOther);
      }),
      http.patch(QUANTITY_URL, async () => {
        await patchGate.promise;
        return HttpResponse.json(NOT_FOUND_PROBLEM, { status: 404 });
      }),
    );
    const client = makeClient();
    const { result } = renderHook(
      () => ({
        rows: useVariantCostProfiles({ orgId: ORG_ID, variantId: VARIANT_ID }),
        edit: useSetCostLinkQuantity(),
      }),
      { wrapper: makeWrapper(client) },
    );
    await waitFor(() => expect(result.current.rows.data).toEqual(SEED));

    act(() => result.current.edit.mutate(VARIABLES));
    await waitFor(() => expect(result.current.rows.data).toEqual(PATCHED));
    expect(result.current.edit.isPending).toBe(true);

    patchGate.release();
    await waitFor(() => expect(result.current.edit.isError).toBe(true));
    expect(result.current.edit.error).toMatchObject({ status: 404, code: 'NOT_FOUND' });
    await waitFor(() => expect(result.current.rows.data).toEqual(SEED));

    refetchGate.release();
    await waitFor(() => expect(result.current.rows.data).toEqual(leftByOther));
    expect(reads.count).toBe(2);
  });

  it('cancels a variant read in flight so its stale answer cannot overwrite the new quantity', async () => {
    const readGate = hold();
    const patchGate = hold();
    const seen = { readEntered: false, readAnswered: false, patchEntered: false };
    server.use(
      http.get(VARIANT_URL, async () => {
        seen.readEntered = true;
        await readGate.promise;
        seen.readAnswered = true;
        // The answer the server gave before the write: the old quantity.
        return HttpResponse.json(SEED);
      }),
      http.patch(QUANTITY_URL, async () => {
        seen.patchEntered = true;
        await patchGate.promise;
        return HttpResponse.json({ quantity: VARIABLES.quantity, changed: true });
      }),
    );
    const client = makeSeededClient();
    // A cancelled fetch settles either way, so its outcome proves nothing; the cache after
    // the stale answer does.
    const read = client
      .fetchQuery({
        queryKey: costsKeys.variantAttachments(VARIANT_ID),
        queryFn: () => getVariantCostProfiles({ orgId: ORG_ID, variantId: VARIANT_ID }),
        staleTime: 0,
      })
      .catch(() => undefined);
    await waitFor(() => expect(seen.readEntered).toBe(true));

    const { result } = renderHook(() => useSetCostLinkQuantity(), {
      wrapper: makeWrapper(client),
    });
    result.current.mutate(VARIABLES);
    await waitFor(() => expect(seen.patchEntered).toBe(true));

    // The stale read lands while the PATCH is still held.
    readGate.release();
    await waitFor(() => expect(seen.readAnswered).toBe(true));
    await read;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readCache(client)).toEqual(PATCHED);

    patchGate.release();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  it('gives a variant with no cached entry none and leaves the entry of another variant alone', async () => {
    capturePatch();
    const client = makeClient();
    client.setQueryData(costsKeys.variantAttachments(OTHER_VARIANT_ID), SEED);
    const { result } = renderHook(() => useSetCostLinkQuantity(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(VARIABLES);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(readCache(client)).toBeUndefined();
    expect(readCache(client, OTHER_VARIANT_ID)).toEqual(SEED);
  });
});

describe('useSetCostLinkQuantity invalidation', () => {
  it('invalidates the variant entry and the products list, and refreshes live performance', async () => {
    capturePatch();
    const client = makeSeededClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useSetCostLinkQuantity(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(VARIABLES);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(client.getQueryState(costsKeys.variantAttachments(VARIANT_ID))?.isInvalidated).toBe(
      true,
    );
    expect(client.getQueryState(PRODUCTS_LIST_KEY)?.isInvalidated).toBe(true);
    // Today's orders of the product are priced with the new quantity.
    expect(invalidateSpy).toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
  });

  it('a refused edit invalidates the variant entry and the products list but not live performance', async () => {
    refusePatch(404, NOT_FOUND_PROBLEM);
    const client = makeSeededClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useSetCostLinkQuantity(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(VARIABLES);
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(client.getQueryState(costsKeys.variantAttachments(VARIANT_ID))?.isInvalidated).toBe(
      true,
    );
    expect(client.getQueryState(PRODUCTS_LIST_KEY)?.isInvalidated).toBe(true);
    expect(invalidateSpy).not.toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
  });
});

describe('useSetCostLinkQuantity offline', () => {
  it('fails at once, restores the old quantity and never resends on reconnect', async () => {
    const client = makeSeededClient();
    // Each call records the cache it met: onMutate has patched it by then.
    const seenAtRequest: (ListVariantCostProfilesResponse | undefined)[] = [];
    server.use(
      http.patch(QUANTITY_URL, () => {
        seenAtRequest.push(readCache(client));
        return HttpResponse.error();
      }),
    );
    const { result } = renderHook(() => useSetCostLinkQuantity(), {
      wrapper: makeWrapper(client),
    });

    await whileOffline(client, async () => {
      const rejection = rejectionOf(result.current.mutateAsync(VARIABLES));
      // A paused write would stay pending: waitFor then fails instead of the test hanging.
      await waitFor(() => expect(result.current.isError).toBe(true));

      expect(await rejection).toMatchObject({ code: 'NETWORK_ERROR' });
      expect(hasPausedMutation(client)).toBe(false);
      expect(seenAtRequest).toEqual([PATCHED]);
      expect(readCache(client)).toEqual(SEED);

      await reconnect(client);
      expect(seenAtRequest).toHaveLength(1);
    });
  });
});
