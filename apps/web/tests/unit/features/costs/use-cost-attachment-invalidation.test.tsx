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
  type VariantCostProfile,
} from '@/features/costs/types/cost-profile.types';

import { makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { hasPausedMutation, reconnect, rejectionOf, whileOffline } from '../../../helpers/offline';

// Attaching, detaching or replacing cost profiles changes which variants miss
// cost and how many variants each profile reaches. The products list's cost tab, the
// missing-cost banner and the count on each listed profile read the same links, so all
// three caches must go stale together after each mutation.

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const PROFILE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const VARIANT_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const ATTACHMENTS_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profile-attachments`;
const PRODUCTS_LIST_KEY = ['products', 'list', { storeId: 'store-1' }];
// The cost profiles panel's list: its key carries more than the org, so this also pins that
// the invalidation reaches every store, filter and page shape of the org's lists.
const PROFILES_LIST_KEY = [
  ...costsKeys.profilesList(ORG_ID, 'store-1', { archived: 'false', q: 'box' }),
  'infinite',
];

function makeQueryClient(): QueryClient {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000, staleTime: 0 },
      mutations: { retry: false },
    },
  });
  client.setQueryData(PRODUCTS_LIST_KEY, { data: [] });
  client.setQueryData(costsKeys.missingCostStats(ORG_ID), { count: 1 });
  client.setQueryData(PROFILES_LIST_KEY, { pages: [], pageParams: [] });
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
  expect(client.getQueryState(PROFILES_LIST_KEY)?.isInvalidated).toBe(true);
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

describe('cost attachment mutations refresh the cost counts', () => {
  it('attach invalidates the products list, the missing-cost stats and the profile lists', async () => {
    server.use(
      http.post(`${ATTACHMENTS_URL}/attach`, () =>
        HttpResponse.json({ attached: 1, changedVariantCount: 1, bufferEntriesPromoted: 0 }),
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

  it('detach invalidates the products list, the missing-cost stats and the profile lists', async () => {
    server.use(
      http.post(`${ATTACHMENTS_URL}/detach`, () =>
        HttpResponse.json({ detached: 1, changedVariantCount: 1 }),
      ),
    );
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

  it('replace invalidates the products list, the missing-cost stats and the profile lists', async () => {
    server.use(
      http.post(`${ATTACHMENTS_URL}/replace`, () =>
        HttpResponse.json({
          variantsAffected: 1,
          changedVariantCount: 1,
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
    chargeBasis: 'PER_UNIT',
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

// The server's total and default VAT rate of the seeded entry. No optimistic patch
// writes them: the web never computes a total, so they stay as cached until the
// settle-time refetch.
const SEEDED_TOTAL = '150.00';
const SEEDED_DEFAULT_VAT_RATE = 20;

function seededEntry(data: CostProfile[] = []): ListVariantCostProfilesResponse {
  return makeVariantCostProfilesResponse({
    data,
    quickAmount: QUICK_AMOUNT,
    currentCostTry: SEEDED_TOTAL,
    defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
  });
}

// A client whose variant attachment cache holds `seed`, or no entry at all.
function makeSeededClient(seed: ListVariantCostProfilesResponse | undefined): QueryClient {
  const client = makeQueryClient();
  if (seed !== undefined) {
    client.setQueryData(costsKeys.variantAttachments(VARIANT_ID), seed);
  }
  return client;
}

function readCache(client: QueryClient): ListVariantCostProfilesResponse | undefined {
  return client.getQueryData<ListVariantCostProfilesResponse>(
    costsKeys.variantAttachments(VARIANT_ID),
  );
}

// Attaches `profile` optimistically and returns the variant's attachment cache once
// the attach succeeded. No observer is mounted, so the settle-time invalidation does
// not refetch over the optimistic value.
async function attachAndReadCache(
  profile: CostProfile,
  seed: ListVariantCostProfilesResponse | undefined,
): Promise<ListVariantCostProfilesResponse | undefined> {
  server.use(
    http.post(`${ATTACHMENTS_URL}/attach`, () =>
      HttpResponse.json({ attached: 1, changedVariantCount: 1, bufferEntriesPromoted: 0 }),
    ),
  );
  const client = makeSeededClient(seed);
  const { result } = renderHook(() => useAttachCostProfiles(), {
    wrapper: makeWrapper(client),
  });

  result.current.mutate({ ...ARGS, optimisticProfiles: [profile] });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  return readCache(client);
}

// Replaces the variant's profiles with `profile` optimistically and returns the
// variant's attachment cache once the replace succeeded.
async function replaceAndReadCache(
  profile: CostProfile,
  seed: ListVariantCostProfilesResponse | undefined,
): Promise<ListVariantCostProfilesResponse | undefined> {
  server.use(
    http.post(`${ATTACHMENTS_URL}/replace`, () =>
      HttpResponse.json({
        variantsAffected: 1,
        changedVariantCount: 1,
        finalProfilesPerVariant: 1,
        bufferEntriesPromoted: 0,
      }),
    ),
  );
  const client = makeSeededClient(seed);
  const { result } = renderHook(() => useReplaceCostProfiles(), {
    wrapper: makeWrapper(client),
  });

  result.current.mutate({ ...ARGS, optimisticProfiles: [profile] });
  await waitFor(() => expect(result.current.isSuccess).toBe(true));
  return readCache(client);
}

describe('attach mirrors the quick amount rule in its optimistic update', () => {
  it('attaching a purchase cost (COGS) profile clears the cached quick amount', async () => {
    const cogs = makeProfile(CostProfileType.COGS);

    expect(await attachAndReadCache(cogs, seededEntry())).toEqual({
      data: [{ ...cogs, linkQuantity: 1 }],
      quickAmount: null,
      currentCostTry: SEEDED_TOTAL,
      perOrderCostTry: null,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });
  });

  it('attaching a packaging profile keeps the cached quick amount', async () => {
    const packaging = makeProfile(CostProfileType.OTHER);

    expect(await attachAndReadCache(packaging, seededEntry())).toEqual({
      data: [{ ...packaging, linkQuantity: 1 }],
      quickAmount: QUICK_AMOUNT,
      currentCostTry: SEEDED_TOTAL,
      perOrderCostTry: null,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });
  });
});

// The quantity belongs to the link, not to the profile. An attach that names one gives it
// to every listed pair, linked or not; an attach without one gives a new link 1 and leaves
// an existing link at its own. A replace names none: a link that stays keeps its quantity.
describe('the link quantity in the attach request and in the optimistic updates', () => {
  // Records every attach body and answers with a success.
  function captureAttach(): unknown[] {
    const bodies: unknown[] = [];
    server.use(
      http.post(`${ATTACHMENTS_URL}/attach`, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json({
          attached: 1,
          updated: 0,
          changedVariantCount: 1,
          bufferEntriesPromoted: 0,
        });
      }),
    );
    return bodies;
  }

  // Attaches `cogs` with the given quantity to a variant holding `linked`, and returns the
  // request bodies and the variant's rows after the success.
  async function attachWithQuantity(
    quantity: number | undefined,
    linked: readonly VariantCostProfile[] = [],
  ): Promise<{ bodies: unknown[]; rows: VariantCostProfile[] | undefined }> {
    const bodies = captureAttach();
    const client = makeSeededClient(makeVariantCostProfilesResponse({ data: linked }));
    const { result } = renderHook(() => useAttachCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate({ ...ARGS, quantity, optimisticProfiles: [cogs] });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    return { bodies, rows: readCache(client)?.data };
  }

  const cogs = makeProfile(CostProfileType.COGS);
  const packagingRow = {
    ...makeProfile(CostProfileType.OTHER),
    id: 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee',
    linkQuantity: 1,
  };

  it('a quantity in the variables is sent and lands on the optimistic row', async () => {
    const { bodies, rows } = await attachWithQuantity(10, [packagingRow]);

    expect(bodies).toEqual([{ profileIds: [PROFILE_ID], variantIds: [VARIANT_ID], quantity: 10 }]);
    expect(rows).toEqual([packagingRow, { ...cogs, linkQuantity: 10 }]);
  });

  it('without a quantity the body has no quantity field and a new row gets 1', async () => {
    const { bodies, rows } = await attachWithQuantity(undefined);

    expect(bodies).toEqual([{ profileIds: [PROFILE_ID], variantIds: [VARIANT_ID] }]);
    expect(bodies[0]).not.toHaveProperty('quantity');
    expect(rows).toEqual([{ ...cogs, linkQuantity: 1 }]);
  });

  it('a row already linked takes a quantity that is sent and keeps its own without one', async () => {
    const linked = [packagingRow, { ...cogs, linkQuantity: 4 }];

    expect((await attachWithQuantity(10, linked)).rows).toEqual([
      packagingRow,
      { ...cogs, linkQuantity: 10 },
    ]);
    expect((await attachWithQuantity(undefined, linked)).rows).toEqual(linked);
  });

  it('a replace keeps the link quantity of a row that stays and gives a new one 1', async () => {
    const linked = makeVariantCostProfilesResponse({ data: [{ ...cogs, linkQuantity: 10 }] });
    const otherCogs = { ...cogs, id: 'ffffffff-ffff-ffff-ffff-ffffffffffff' };

    expect((await replaceAndReadCache(cogs, linked))?.data).toEqual([
      { ...cogs, linkQuantity: 10 },
    ]);
    expect((await replaceAndReadCache(otherCogs, linked))?.data).toEqual([
      { ...otherCogs, linkQuantity: 1 },
    ]);
  });
});

// The optimistic writers patch only an entry the server already answered: a variant
// without one gets none, so no half-shaped entry with a made-up total appears.
describe('optimistic writers patch existing entries only, never the server facts', () => {
  it('an attach on a variant with no cached entry leaves the cache undefined', async () => {
    expect(await attachAndReadCache(makeProfile(CostProfileType.OTHER), undefined)).toBe(undefined);
  });

  it('a replace on a variant with no cached entry leaves the cache undefined', async () => {
    expect(await replaceAndReadCache(makeProfile(CostProfileType.OTHER), undefined)).toBe(
      undefined,
    );
  });

  it('a replace on a seeded entry keeps currentCostTry and defaultQuickVatRate as seeded', async () => {
    const packaging = makeProfile(CostProfileType.OTHER);

    expect(await replaceAndReadCache(packaging, seededEntry())).toEqual({
      data: [{ ...packaging, linkQuantity: 1 }],
      quickAmount: QUICK_AMOUNT,
      currentCostTry: SEEDED_TOTAL,
      perOrderCostTry: null,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });
  });

  it('a detach on a seeded entry keeps currentCostTry and defaultQuickVatRate as seeded', async () => {
    server.use(
      http.post(`${ATTACHMENTS_URL}/detach`, () =>
        HttpResponse.json({ detached: 1, changedVariantCount: 1 }),
      ),
    );
    const client = makeSeededClient(seededEntry([makeProfile(CostProfileType.OTHER)]));
    const { result } = renderHook(() => useDetachCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(ARGS);
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    expect(readCache(client)).toEqual({
      data: [],
      quickAmount: QUICK_AMOUNT,
      currentCostTry: SEEDED_TOTAL,
      perOrderCostTry: null,
      defaultQuickVatRate: SEEDED_DEFAULT_VAT_RATE,
    });
  });
});

// A write the server refuses puts back what each variant's attachment cache held
// before the optimistic patch. No observer is mounted, so the settle-time
// invalidation does not refetch over the restored value.
describe('a failed attachment write restores the variant cache', () => {
  it('a failed attach restores the seeded entry', async () => {
    server.use(
      http.post(`${ATTACHMENTS_URL}/attach`, () =>
        HttpResponse.json(INTERNAL_PROBLEM, { status: 500 }),
      ),
    );
    const seed = seededEntry();
    const client = makeSeededClient(seed);
    const { result } = renderHook(() => useAttachCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate({ ...ARGS, optimisticProfiles: [makeProfile(CostProfileType.COGS)] });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(readCache(client)).toEqual(seed);
  });

  it('a failed detach restores the seeded entry', async () => {
    server.use(
      http.post(`${ATTACHMENTS_URL}/detach`, () =>
        HttpResponse.json(INTERNAL_PROBLEM, { status: 500 }),
      ),
    );
    const seed = seededEntry([makeProfile(CostProfileType.OTHER)]);
    const client = makeSeededClient(seed);
    const { result } = renderHook(() => useDetachCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate(ARGS);
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(readCache(client)).toEqual(seed);
  });

  it('a failed replace restores the seeded entry', async () => {
    server.use(
      http.post(`${ATTACHMENTS_URL}/replace`, () =>
        HttpResponse.json(INTERNAL_PROBLEM, { status: 500 }),
      ),
    );
    const seed = seededEntry([makeProfile(CostProfileType.OTHER)]);
    const client = makeSeededClient(seed);
    const { result } = renderHook(() => useReplaceCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    result.current.mutate({ ...ARGS, optimisticProfiles: [makeProfile(CostProfileType.COGS)] });
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(readCache(client)).toEqual(seed);
  });
});

// Offline the write is sent at once and fails, so no dialog waits on a paused write
// that would run later, after the seller closed it.
describe('attachment writes never pause offline', () => {
  // Counts the calls to `path`, each answered with a network failure.
  function failAtNetwork(path: 'attach' | 'detach' | 'replace'): { calls: number } {
    const counter = { calls: 0 };
    server.use(
      http.post(`${ATTACHMENTS_URL}/${path}`, () => {
        counter.calls += 1;
        return HttpResponse.error();
      }),
    );
    return counter;
  }

  it('an attach fails at once offline, rolls the optimistic profile back and never resends on reconnect', async () => {
    const seed = seededEntry();
    const client = makeSeededClient(seed);
    const cogs = makeProfile(CostProfileType.COGS);
    // Each call records the cache it met: onMutate has patched it by then.
    const seenAtRequest: (ListVariantCostProfilesResponse | undefined)[] = [];
    server.use(
      http.post(`${ATTACHMENTS_URL}/attach`, () => {
        seenAtRequest.push(readCache(client));
        return HttpResponse.error();
      }),
    );
    const { result } = renderHook(() => useAttachCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    await whileOffline(client, async () => {
      const rejection = rejectionOf(
        result.current.mutateAsync({ ...ARGS, optimisticProfiles: [cogs] }),
      );
      // A paused write would stay pending: waitFor then fails instead of the test hanging.
      await waitFor(() => expect(result.current.isError).toBe(true));

      expect(await rejection).toMatchObject({ code: 'NETWORK_ERROR' });
      expect(result.current.isPending).toBe(false);
      expect(hasPausedMutation(client)).toBe(false);
      expect(seenAtRequest[0]).toEqual({
        ...seed,
        data: [{ ...cogs, linkQuantity: 1 }],
        quickAmount: null,
      });
      expect(readCache(client)).toEqual(seed);

      await reconnect(client);
      expect(seenAtRequest).toHaveLength(1);
    });
  });

  it('a detach fails at once offline, restores the profile and never resends on reconnect', async () => {
    const counter = failAtNetwork('detach');
    const seed = seededEntry([makeProfile(CostProfileType.OTHER)]);
    const client = makeSeededClient(seed);
    const { result } = renderHook(() => useDetachCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    await whileOffline(client, async () => {
      const rejection = rejectionOf(result.current.mutateAsync(ARGS));
      await waitFor(() => expect(result.current.isError).toBe(true));

      expect(await rejection).toMatchObject({ code: 'NETWORK_ERROR' });
      expect(result.current.isPending).toBe(false);
      expect(hasPausedMutation(client)).toBe(false);
      expect(readCache(client)).toEqual(seed);

      await reconnect(client);
      expect(counter.calls).toBe(1);
    });
  });

  it('a replace fails at once offline, restores the profiles and never resends on reconnect', async () => {
    const counter = failAtNetwork('replace');
    const seed = seededEntry([makeProfile(CostProfileType.OTHER)]);
    const client = makeSeededClient(seed);
    const { result } = renderHook(() => useReplaceCostProfiles(), {
      wrapper: makeWrapper(client),
    });

    await whileOffline(client, async () => {
      const rejection = rejectionOf(
        result.current.mutateAsync({
          ...ARGS,
          optimisticProfiles: [makeProfile(CostProfileType.COGS)],
        }),
      );
      await waitFor(() => expect(result.current.isError).toBe(true));

      expect(await rejection).toMatchObject({ code: 'NETWORK_ERROR' });
      expect(result.current.isPending).toBe(false);
      expect(hasPausedMutation(client)).toBe(false);
      expect(readCache(client)).toEqual(seed);

      await reconnect(client);
      expect(counter.calls).toBe(1);
    });
  });
});
