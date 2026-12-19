import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type JsonBodyType } from 'msw';
import { renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { getVariantCostProfiles } from '@/features/costs/api/get-variant-cost-profiles.api';
import { costsKeys } from '@/features/costs/hooks/costs-keys';
import {
  useSetQuickCost,
  type UseSetQuickCostVariables,
} from '@/features/costs/hooks/use-set-quick-cost';
import {
  CostProfileType,
  type ListVariantCostProfilesResponse,
} from '@/features/costs/types/cost-profile.types';

import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile, makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { hasPausedMutation, reconnect, rejectionOf, whileOffline } from '../../../helpers/offline';

// A quick-cost set writes the purchase cost of the target variants. The hook
// patches each known attachment entry before the response (never the server's
// total or default VAT rate), rolls back on error, and refreshes every cache that
// counts the cost once the write settles.

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const VARIANT_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const OTHER_VARIANT_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const PURCHASE_PROFILE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const PACKAGING_PROFILE_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const API = `http://localhost:3001/v1/organizations/${ORG_ID}`;
const QUICK_COSTS_URL = `${API}/quick-costs`;
const VARIANT_URL = `${API}/variants/${VARIANT_ID}/cost-profiles`;
const PRODUCTS_LIST_KEY = ['products', 'list', { storeId: 'store-1' }];
const LIVE_ROOT_INVALIDATION = { queryKey: ['live-performance'] };

const SET_OK = { changedVariantCount: 1, bufferEntriesPromoted: 0 };
const INTERNAL_PROBLEM = problemApiError(500, 'INTERNAL_ERROR').problem;

const AMOUNT = '150.00';
const PREVIOUS_QUICK_AMOUNT = { amountGross: '100.00', vatRate: 10 };
const SEEDED_TOTAL = '135.00';
const SEEDED_DEFAULT_VAT_RATE = 20;

const PURCHASE_PROFILE = makeCostProfile({
  id: PURCHASE_PROFILE_ID,
  organizationId: ORG_ID,
  type: CostProfileType.COGS,
});
const PACKAGING_PROFILE = makeCostProfile({
  id: PACKAGING_PROFILE_ID,
  organizationId: ORG_ID,
  type: CostProfileType.PACKAGING,
});

function makeClient(): QueryClient {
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

function seed(
  client: QueryClient,
  entry: ListVariantCostProfilesResponse,
  variantId: string = VARIANT_ID,
): void {
  client.setQueryData(costsKeys.variantAttachments(variantId), entry);
}

function readCache(
  client: QueryClient,
  variantId: string = VARIANT_ID,
): ListVariantCostProfilesResponse | undefined {
  return client.getQueryData<ListVariantCostProfilesResponse>(
    costsKeys.variantAttachments(variantId),
  );
}

function setVariables(overrides: Partial<UseSetQuickCostVariables> = {}): UseSetQuickCostVariables {
  return {
    orgId: ORG_ID,
    target: { kind: 'VARIANTS', variantIds: [VARIANT_ID] },
    amountGross: AMOUNT,
    detachPurchaseProfiles: false,
    cacheVariantIds: [VARIANT_ID],
    ...overrides,
  };
}

// Records every PUT body and answers at once.
function capturePut(): unknown[] {
  const bodies: unknown[] = [];
  server.use(
    http.put(QUICK_COSTS_URL, async ({ request }) => {
      const body: unknown = await request.json();
      bodies.push(body);
      return HttpResponse.json(SET_OK);
    }),
  );
  return bodies;
}

// Holds the PUT response until the test releases it, so the optimistic cache can
// be read while the request is in flight. `bodies` fills once the handler is
// entered, which happens only after onMutate has finished.
function gatedPut(answer: { status: number; body: JsonBodyType } = { status: 200, body: SET_OK }): {
  release: () => void;
  bodies: unknown[];
} {
  const gate: { release: () => void; bodies: unknown[] } = { release: () => {}, bodies: [] };
  const opened = new Promise<void>((resolve) => {
    gate.release = resolve;
  });
  server.use(
    http.put(QUICK_COSTS_URL, async ({ request }) => {
      const body: unknown = await request.json();
      gate.bodies.push(body);
      await opened;
      return HttpResponse.json(answer.body, { status: answer.status });
    }),
  );
  return gate;
}

// Starts a set with a held PUT and returns the variant's cache as it stands
// while the request is in flight, then lets the write finish.
async function cacheDuringSet(
  entry: ListVariantCostProfilesResponse,
  variables: UseSetQuickCostVariables,
): Promise<ListVariantCostProfilesResponse | undefined> {
  const gate = gatedPut();
  const client = makeClient();
  seed(client, entry);
  const { result } = renderHook(() => useSetQuickCost(), { wrapper: makeWrapper(client) });

  result.current.mutate(variables);
  await waitFor(() => expect(gate.bodies).toHaveLength(1));
  const during = readCache(client);

  gate.release();
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  return during;
}

describe('useSetQuickCost request', () => {
  it('sends a VARIANTS target, the amount and detach false, with no vatRate key when none is given', async () => {
    const bodies = capturePut();
    const client = makeClient();
    const { result } = renderHook(() => useSetQuickCost(), { wrapper: makeWrapper(client) });

    result.current.mutate(setVariables());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    // toEqual also fails on an extra key, so the wire-invisible extras stay out.
    expect(bodies).toEqual([
      {
        target: { kind: 'VARIANTS', variantIds: [VARIANT_ID] },
        amountGross: AMOUNT,
        detachPurchaseProfiles: false,
      },
    ]);
    expect(bodies[0]).not.toHaveProperty('vatRate');
    expect(result.current.data).toEqual(SET_OK);
  });

  it('sends vatRate when one is given, 0 included', async () => {
    const bodies = capturePut();
    const client = makeClient();
    const { result } = renderHook(() => useSetQuickCost(), { wrapper: makeWrapper(client) });

    result.current.mutate(setVariables({ vatRate: 0, detachPurchaseProfiles: true }));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(bodies).toEqual([
      {
        target: { kind: 'VARIANTS', variantIds: [VARIANT_ID] },
        amountGross: AMOUNT,
        vatRate: 0,
        detachPurchaseProfiles: true,
      },
    ]);
  });
});

describe('useSetQuickCost optimistic patch', () => {
  it('shows the new amount with the quick amount rate before the response, server facts untouched', async () => {
    const entry = makeVariantCostProfilesResponse({
      data: [PACKAGING_PROFILE],
      quickAmount: PREVIOUS_QUICK_AMOUNT,
      currentCostTry: SEEDED_TOTAL,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });

    expect(await cacheDuringSet(entry, setVariables())).toEqual({
      data: [PACKAGING_PROFILE],
      quickAmount: { amountGross: AMOUNT, vatRate: PREVIOUS_QUICK_AMOUNT.vatRate },
      currentCostTry: SEEDED_TOTAL,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });
  });

  it('uses the rate sent over the cached ones', async () => {
    const entry = makeVariantCostProfilesResponse({
      quickAmount: PREVIOUS_QUICK_AMOUNT,
      currentCostTry: SEEDED_TOTAL,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });

    expect(await cacheDuringSet(entry, setVariables({ vatRate: 18 }))).toEqual({
      ...entry,
      quickAmount: { amountGross: AMOUNT, vatRate: 18 },
    });
  });

  it('falls back to the default rate when the variant has no quick amount', async () => {
    const entry = makeVariantCostProfilesResponse({ defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE });

    expect(await cacheDuringSet(entry, setVariables())).toEqual({
      ...entry,
      quickAmount: { amountGross: AMOUNT, vatRate: SEEDED_DEFAULT_VAT_RATE },
    });
  });

  it('treats a default rate of 0 as known', async () => {
    const entry = makeVariantCostProfilesResponse({ defaultQuickVatRate: 0 });

    expect(await cacheDuringSet(entry, setVariables())).toEqual({
      ...entry,
      quickAmount: { amountGross: AMOUNT, vatRate: 0 },
    });
  });

  it('leaves the quick amount untouched when no rate is known', async () => {
    const entry = makeVariantCostProfilesResponse({ data: [PACKAGING_PROFILE] });

    expect(await cacheDuringSet(entry, setVariables())).toEqual(entry);
  });

  it('patches nothing on a variant with a purchase cost profile when not detaching', async () => {
    const entry = makeVariantCostProfilesResponse({
      data: [PURCHASE_PROFILE, PACKAGING_PROFILE],
      currentCostTry: SEEDED_TOTAL,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });

    expect(await cacheDuringSet(entry, setVariables())).toEqual(entry);
  });

  it('drops the purchase cost profiles from data when detaching', async () => {
    const entry = makeVariantCostProfilesResponse({
      data: [PURCHASE_PROFILE, PACKAGING_PROFILE],
      currentCostTry: SEEDED_TOTAL,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });
    const variables = setVariables({
      detachPurchaseProfiles: true,
      detachedProfileIds: [PURCHASE_PROFILE_ID],
    });

    expect(await cacheDuringSet(entry, variables)).toEqual({
      data: [PACKAGING_PROFILE],
      quickAmount: { amountGross: AMOUNT, vatRate: SEEDED_DEFAULT_VAT_RATE },
      currentCostTry: SEEDED_TOTAL,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });
  });

  it('gives a variant with no cached entry none', async () => {
    const gate = gatedPut();
    const client = makeClient();
    seed(client, makeVariantCostProfilesResponse({ defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE }));
    const { result } = renderHook(() => useSetQuickCost(), { wrapper: makeWrapper(client) });

    result.current.mutate(
      setVariables({
        target: { kind: 'VARIANTS', variantIds: [VARIANT_ID, OTHER_VARIANT_ID] },
        cacheVariantIds: [VARIANT_ID, OTHER_VARIANT_ID],
      }),
    );
    await waitFor(() => expect(gate.bodies).toHaveLength(1));

    expect(readCache(client)?.quickAmount).toEqual({
      amountGross: AMOUNT,
      vatRate: SEEDED_DEFAULT_VAT_RATE,
    });
    expect(readCache(client, OTHER_VARIANT_ID)).toBeUndefined();

    gate.release();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(readCache(client, OTHER_VARIANT_ID)).toBeUndefined();
  });

  it('cancels a variant read in flight so its stale answer cannot overwrite the patch', async () => {
    const entry = makeVariantCostProfilesResponse({ defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE });
    const getGate: { release: () => void; entered: boolean; answered: boolean } = {
      release: () => {},
      entered: false,
      answered: false,
    };
    const getOpened = new Promise<void>((resolve) => {
      getGate.release = resolve;
    });
    server.use(
      http.get(VARIANT_URL, async () => {
        getGate.entered = true;
        await getOpened;
        getGate.answered = true;
        // The answer the server gave before the write: no quick amount.
        return HttpResponse.json(entry);
      }),
    );
    const putGate = gatedPut();
    const client = makeClient();
    seed(client, entry);

    // A cancelled fetch settles either way (it may resolve with the reverted data),
    // so its outcome proves nothing; the cache after the stale answer does.
    const read = client
      .fetchQuery({
        queryKey: costsKeys.variantAttachments(VARIANT_ID),
        queryFn: () => getVariantCostProfiles({ orgId: ORG_ID, variantId: VARIANT_ID }),
        staleTime: 0,
      })
      .catch(() => undefined);
    await waitFor(() => expect(getGate.entered).toBe(true));

    const { result } = renderHook(() => useSetQuickCost(), { wrapper: makeWrapper(client) });
    result.current.mutate(setVariables());
    await waitFor(() => expect(putGate.bodies).toHaveLength(1));

    // The stale read lands while the PUT is still held. Without the cancel, the
    // read settles only after writing that answer into the cache.
    getGate.release();
    await waitFor(() => expect(getGate.answered).toBe(true));
    await read;
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(readCache(client)?.quickAmount).toEqual({
      amountGross: AMOUNT,
      vatRate: SEEDED_DEFAULT_VAT_RATE,
    });

    putGate.release();
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  it('restores the snapshot when the write fails', async () => {
    const gate = gatedPut({ status: 500, body: INTERNAL_PROBLEM });
    const entry = makeVariantCostProfilesResponse({
      data: [PACKAGING_PROFILE],
      quickAmount: PREVIOUS_QUICK_AMOUNT,
      currentCostTry: SEEDED_TOTAL,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });
    const client = makeClient();
    seed(client, entry);
    const { result } = renderHook(() => useSetQuickCost(), { wrapper: makeWrapper(client) });

    result.current.mutate(setVariables());
    await waitFor(() => expect(gate.bodies).toHaveLength(1));
    expect(readCache(client)?.quickAmount).toEqual({
      amountGross: AMOUNT,
      vatRate: PREVIOUS_QUICK_AMOUNT.vatRate,
    });

    gate.release();
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(readCache(client)).toEqual(entry);
  });
});

describe('useSetQuickCost settle', () => {
  it('invalidates the variant, the products list and the missing-cost stats, and refreshes live performance', async () => {
    capturePut();
    const client = makeClient();
    seed(client, makeVariantCostProfilesResponse());
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const onSuccess = vi.fn();
    const { result } = renderHook(() => useSetQuickCost({ onSuccess }), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(setVariables());
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(client.getQueryState(costsKeys.variantAttachments(VARIANT_ID))?.isInvalidated).toBe(
      true,
    );
    expect(client.getQueryState(PRODUCTS_LIST_KEY)?.isInvalidated).toBe(true);
    expect(client.getQueryState(costsKeys.missingCostStats(ORG_ID))?.isInvalidated).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    // The caller gets the server answer, so it can show the changed count.
    expect(onSuccess).toHaveBeenCalledWith(
      expect.objectContaining({ changedVariantCount: SET_OK.changedVariantCount }),
    );
    // Without a detach no profile changed what it reaches.
    expect(invalidateSpy).not.toHaveBeenCalledWith({ queryKey: costsKeys.profiles(ORG_ID) });
    expect(invalidateSpy).not.toHaveBeenCalledWith({
      queryKey: costsKeys.profileAttachedVariants(PURCHASE_PROFILE_ID),
    });
  });

  it('with a detach also invalidates the profile lists and the detached profiles', async () => {
    capturePut();
    const client = makeClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderHook(() => useSetQuickCost(), { wrapper: makeWrapper(client) });

    result.current.mutate(
      setVariables({ detachPurchaseProfiles: true, detachedProfileIds: [PURCHASE_PROFILE_ID] }),
    );
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(invalidateSpy).toHaveBeenCalledWith({ queryKey: costsKeys.profiles(ORG_ID) });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: costsKeys.profileAttachedVariants(PURCHASE_PROFILE_ID),
    });
  });

  it('a failed write still invalidates but does not refresh live performance', async () => {
    server.use(
      http.put(QUICK_COSTS_URL, () => HttpResponse.json(INTERNAL_PROBLEM, { status: 500 })),
    );
    const client = makeClient();
    const invalidateSpy = vi.spyOn(client, 'invalidateQueries');
    const onSuccess = vi.fn();
    const { result } = renderHook(() => useSetQuickCost({ onSuccess }), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(setVariables());
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(client.getQueryState(PRODUCTS_LIST_KEY)?.isInvalidated).toBe(true);
    expect(client.getQueryState(costsKeys.missingCostStats(ORG_ID))?.isInvalidated).toBe(true);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: costsKeys.variantAttachments(VARIANT_ID),
    });
    expect(invalidateSpy).not.toHaveBeenCalledWith(LIVE_ROOT_INVALIDATION);
    expect(onSuccess).not.toHaveBeenCalled();
  });
});

// Offline the write is sent at once and fails, so no dialog waits on a paused write
// that would run later, after the seller closed it.
describe('useSetQuickCost offline', () => {
  it('fails at once offline instead of pausing, rolls the optimistic amount back and never resends on reconnect', async () => {
    const entry = makeVariantCostProfilesResponse({
      data: [PACKAGING_PROFILE],
      quickAmount: PREVIOUS_QUICK_AMOUNT,
      currentCostTry: SEEDED_TOTAL,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });
    const client = makeClient();
    seed(client, entry);
    // Each call records the cache it met: onMutate has patched it by then.
    const seenAtRequest: (ListVariantCostProfilesResponse | undefined)[] = [];
    server.use(
      http.put(QUICK_COSTS_URL, () => {
        seenAtRequest.push(readCache(client));
        return HttpResponse.error();
      }),
    );
    const { result } = renderHook(() => useSetQuickCost(), { wrapper: makeWrapper(client) });

    await whileOffline(client, async () => {
      const rejection = rejectionOf(result.current.mutateAsync(setVariables()));
      // A paused write would stay pending: waitFor then fails instead of the test hanging.
      await waitFor(() => expect(result.current.isError).toBe(true));

      expect(await rejection).toMatchObject({ code: 'NETWORK_ERROR' });
      expect(result.current.isPending).toBe(false);
      expect(hasPausedMutation(client)).toBe(false);
      expect(seenAtRequest[0]?.quickAmount).toEqual({
        amountGross: AMOUNT,
        vatRate: PREVIOUS_QUICK_AMOUNT.vatRate,
      });
      expect(readCache(client)).toEqual(entry);

      await reconnect(client);
      expect(seenAtRequest).toHaveLength(1);
    });
  });
});
