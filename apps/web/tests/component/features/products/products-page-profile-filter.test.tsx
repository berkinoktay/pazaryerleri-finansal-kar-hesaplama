import { ProductVariantStatus } from '@pazarsync/db/enums';
import { createTranslator } from 'next-intl';
import type { OnUrlUpdateFunction } from 'nuqs/adapters/testing';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

// `CurrentScopeProvider` (mounted through `TestScope`) imports the router and two server actions.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
}));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...props }: { href: unknown; children: React.ReactNode }) => (
    <a href={typeof href === 'string' ? href : '#'} {...props}>
      {children}
    </a>
  ),
}));

// The sync chrome reads the org-wide sync provider and Realtime; it has its own
// tests. Stub it so this test stays pinned to the page's profile filter.
vi.mock('@/features/sync/components/page-sync-control', () => ({ PageSyncControl: () => null }));
vi.mock('@/features/sync/components/page-sync-footer-trace', () => ({
  PageSyncFooterTrace: () => null,
}));
vi.mock('@/features/sync/components/stale-data-banner', () => ({ StaleDataBanner: () => null }));
vi.mock('@/features/sync/hooks/use-store-syncs', () => ({
  useStoreSyncs: () => ({ activeSyncs: [], recentSyncs: [] }),
}));
vi.mock('@/components/patterns/sync-center', () => ({ SyncCenter: () => null }));

import type { ProductFacetsResponse } from '@/features/products/api/list-product-facets.api';
import type { ListProductsResponse } from '@/features/products/api/list-products.api';
import { ProductsPageClient } from '@/features/products/components/products-page-client';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { TestScope } from '../../../helpers/current-scope';
import { hold } from '../../../helpers/hold';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { makeProductWithVariants, makeVariantSummary } from '../../../helpers/product-fixtures';
import { createTestQueryClient, render, screen, waitFor, within } from '../../../helpers/render';

// Expected copy comes from the catalog so these tests stay ASCII.
const tProducts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'products' });
const tChips = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.filterChips',
});
const tAdvancedFilter = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.advancedFilter',
});
const tNoResults = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.dataTable.noResults',
});

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const OTHER_ORG_ID = '00000000-0000-0000-0000-000000000002';
const OTHER_STORE_ID = '00000000-0000-0000-0000-0000000000a2';
const PROFILE_ID = '00000000-0000-0000-0000-0000000000c1';
const PROFILE_NAME = 'Bayrak 100x150';
const API_BASE = 'http://localhost:3001/v1';
// Every org and store is served: the list request records which store it was for.
const LIST_URL = `${API_BASE}/organizations/:orgId/stores/:storeId/products`;
const FACETS_URL = `${LIST_URL}/facets`;
const PROFILE_URL = `${API_BASE}/organizations/:orgId/cost-profiles/${PROFILE_ID}`;
const MISSING_COST_STATS_URL = `${API_BASE}/organizations/:orgId/products/missing-cost-stats`;

const STATUS_ROWS = JSON.stringify([
  { id: 'r-status', field: 'status', operator: 'eq', value: ProductVariantStatus.LOCKED },
]);

const PROFILE_CHIP = tProducts('filters.profileChipLabel', { name: PROFILE_NAME });

// The page needs only the shape of the facets response.
const FACETS: ProductFacetsResponse = {
  brands: [],
  categories: [],
  overrideCounts: { missingCost: 0, missingDesi: 0, total: 60 },
};

const ROWS = [
  makeProductWithVariants({
    id: 'p-a',
    title: 'Product A',
    variants: [makeVariantSummary({ id: 'v-a', stockCode: 'STK-A' })],
  }),
];

/** The store and the filter params of one list request; null where the request carried none. */
interface ListRequest {
  storeId: string;
  costProfileId: string | null;
  q: string | null;
  status: string | null;
  page: string | null;
  overrideMissing: string | null;
}

/** A list request of the page's store with no filter at all. */
const UNFILTERED: ListRequest = {
  storeId: STORE_ID,
  costProfileId: null,
  q: null,
  status: null,
  page: '1',
  overrideMissing: null,
};

/**
 * Serves the page and records every list request. The list has three pages, so a deep page
 * never steps back; `emptyList` answers with no rows at all. `profile` holds the profile
 * answer back until it resolves. The profile is one of `ORG_ID`, so another org gets a 404.
 * `missingCostCount` is the store's number of variants without a cost.
 */
function servePage({
  emptyList = false,
  profile = Promise.resolve(),
  missingCostCount = 0,
}: {
  emptyList?: boolean;
  profile?: Promise<void>;
  missingCostCount?: number;
} = {}): ListRequest[] {
  const requests: ListRequest[] = [];
  server.use(
    http.get(LIST_URL, ({ request, params: path }) => {
      const params = new URL(request.url).searchParams;
      requests.push({
        storeId: String(path['storeId']),
        costProfileId: params.get('costProfileId'),
        q: params.get('q'),
        status: params.get('status'),
        page: params.get('page'),
        overrideMissing: params.get('overrideMissing'),
      });
      const body: ListProductsResponse = {
        data: emptyList ? [] : ROWS,
        pagination: {
          page: Number(params.get('page') ?? '1'),
          perPage: 25,
          total: emptyList ? 0 : 60,
          totalPages: emptyList ? 0 : 3,
        },
      };
      return HttpResponse.json(body);
    }),
    http.get(FACETS_URL, () => HttpResponse.json(FACETS)),
    http.get(MISSING_COST_STATS_URL, () =>
      HttpResponse.json({
        count: missingCostCount,
        missingProductCount: missingCostCount,
        totalVariants: 60,
        byStore: [
          {
            storeId: STORE_ID,
            storeName: 'Store',
            missingCount: missingCostCount,
            missingProductCount: missingCostCount,
            totalVariants: 60,
          },
        ],
      }),
    ),
    http.get(PROFILE_URL, async ({ params }) => {
      await profile;
      if (params['orgId'] !== ORG_ID) {
        return HttpResponse.json(problemApiError(404, 'NOT_FOUND').problem, { status: 404 });
      }
      return HttpResponse.json(
        makeCostProfile({ id: PROFILE_ID, name: PROFILE_NAME, storeId: STORE_ID }),
      );
    }),
  );
  return requests;
}

interface PageProps {
  searchParams: Record<string, string>;
  orgId?: string;
  storeId?: string;
  onUrlUpdate?: OnUrlUpdateFunction;
}

/** Re-rendered with another org or store, it keeps its URL as a scope switch does. */
function Page({
  searchParams,
  orgId = ORG_ID,
  storeId = STORE_ID,
  onUrlUpdate,
}: PageProps): React.ReactElement {
  return (
    <NuqsTestHarness
      initialSearchParams={`?${new URLSearchParams(searchParams).toString()}`}
      onUrlUpdate={onUrlUpdate}
    >
      <TestScope orgId={orgId} storeId={storeId}>
        <ProductsPageClient
          orgId={orgId}
          storeId={storeId}
          pageTitle="products-title"
          pageIntent="products-intent"
        />
      </TestScope>
    </NuqsTestHarness>
  );
}

function renderPage(searchParams: Record<string, string>): ReturnType<typeof render>['user'] {
  return render(<Page searchParams={searchParams} />).user;
}

function appliedFilters(): HTMLElement {
  return screen.getByRole('group', { name: tChips('appliedFilters') });
}

function removeProfileButton(): HTMLElement {
  return within(appliedFilters()).getByRole('button', {
    name: tProducts('filters.removeProfileFilter'),
  });
}

describe('ProductsPageClient profile filter', () => {
  it("a costProfileId in the URL is sent to the list endpoint and shown as a chip with the profile's name", async () => {
    const requests = servePage();
    renderPage({ costProfileId: PROFILE_ID });

    expect(await screen.findByText(PROFILE_CHIP)).toBeInTheDocument();
    expect(within(appliedFilters()).getByText(PROFILE_CHIP)).toBeInTheDocument();
    await screen.findByText('Product A');
    expect(requests).toEqual([{ ...UNFILTERED, costProfileId: PROFILE_ID }]);
  });

  it('while the profile loads the chip reads the generic label', async () => {
    const profile = hold();
    servePage({ profile: profile.promise });
    renderPage({ costProfileId: PROFILE_ID });

    await screen.findByText('Product A');
    expect(
      within(appliedFilters()).getByText(tProducts('filters.profileChipLoading')),
    ).toBeInTheDocument();
    // The filter can be removed before its name is known.
    expect(removeProfileButton()).toBeInTheDocument();

    profile.release();
    expect(await screen.findByText(PROFILE_CHIP)).toBeInTheDocument();
  });

  it('removing the chip clears the param and requests page 1 without it', async () => {
    const requests = servePage();
    const user = renderPage({ costProfileId: PROFILE_ID, page: '3' });
    await screen.findByText(PROFILE_CHIP);
    await screen.findByText('Product A');
    expect(requests.at(-1)).toMatchObject({ costProfileId: PROFILE_ID, page: '3' });

    await user.click(removeProfileButton());

    await waitFor(() => expect(requests.at(-1)).toEqual(UNFILTERED));
    expect(screen.queryByText(PROFILE_CHIP)).toBeNull();
  });

  it('removing an advanced filter keeps the profile filter', async () => {
    const requests = servePage();
    const user = renderPage({ costProfileId: PROFILE_ID, filters: STATUS_ROWS });
    await screen.findByText(PROFILE_CHIP);
    expect(requests.at(-1)).toMatchObject({
      costProfileId: PROFILE_ID,
      status: ProductVariantStatus.LOCKED,
    });

    await user.click(
      within(appliedFilters()).getByRole('button', { name: tAdvancedFilter('removeFilter') }),
    );

    await waitFor(() =>
      expect(requests.at(-1)).toMatchObject({ costProfileId: PROFILE_ID, status: null }),
    );
    expect(screen.getByText(PROFILE_CHIP)).toBeInTheDocument();
  });

  it('clear all in the chip row removes the profile filter together with the advanced filters', async () => {
    const requests = servePage();
    const user = renderPage({ costProfileId: PROFILE_ID, filters: STATUS_ROWS });
    await screen.findByText(PROFILE_CHIP);
    expect(requests.at(-1)).toMatchObject({
      costProfileId: PROFILE_ID,
      status: ProductVariantStatus.LOCKED,
    });

    await user.click(within(appliedFilters()).getByRole('button', { name: tChips('clearAll') }));

    await waitFor(() =>
      expect(requests.at(-1)).toMatchObject({ costProfileId: null, status: null }),
    );
    expect(screen.queryByRole('group', { name: tChips('appliedFilters') })).toBeNull();
  });

  it('a typed search keeps the profile filter', async () => {
    const requests = servePage();
    const user = renderPage({ costProfileId: PROFILE_ID });
    await screen.findByText(PROFILE_CHIP);

    await user.type(screen.getByPlaceholderText(tProducts('filters.searchPlaceholder')), 'linen');

    await waitFor(() =>
      expect(requests.at(-1)).toMatchObject({ costProfileId: PROFILE_ID, q: 'linen' }),
    );
    expect(screen.getByText(PROFILE_CHIP)).toBeInTheDocument();
  });

  it("the empty state's clear removes the profile filter too", async () => {
    const requests = servePage({ emptyList: true });
    const user = renderPage({ costProfileId: PROFILE_ID });
    await screen.findByText(tNoResults('title'));

    await user.click(screen.getByRole('button', { name: tNoResults('clearFilters') }));

    await waitFor(() => expect(requests.at(-1)).toMatchObject({ costProfileId: null }));
    expect(screen.queryByRole('group', { name: tChips('appliedFilters') })).toBeNull();
  });

  it('the missing-cost banner opens the whole tab, without the profile filter', async () => {
    const requests = servePage({ missingCostCount: 4 });
    const user = renderPage({ costProfileId: PROFILE_ID });
    await screen.findByText(PROFILE_CHIP);

    await user.click(
      await screen.findByRole('button', { name: tProducts('missingCostBanner.cta') }),
    );

    await waitFor(() =>
      expect(requests.at(-1)).toEqual({ ...UNFILTERED, overrideMissing: 'cost' }),
    );
    expect(screen.queryByText(PROFILE_CHIP)).toBeNull();
  });
});

describe('ProductsPageClient profile filter of another store', () => {
  it('switching the store drops the filter before the new store is asked, without a history entry', async () => {
    const requests = servePage();
    const onUrlUpdate = vi.fn<OnUrlUpdateFunction>();
    const searchParams = { costProfileId: PROFILE_ID, page: '3' };
    const { rerender } = render(<Page searchParams={searchParams} onUrlUpdate={onUrlUpdate} />);
    await screen.findByText(PROFILE_CHIP);
    await screen.findByText('Product A');

    rerender(
      <Page searchParams={searchParams} storeId={OTHER_STORE_ID} onUrlUpdate={onUrlUpdate} />,
    );

    await waitFor(() =>
      expect(requests.at(-1)).toEqual({ ...UNFILTERED, storeId: OTHER_STORE_ID }),
    );
    expect(await screen.findByText('Product A')).toBeInTheDocument();
    expect(screen.queryByRole('group', { name: tChips('appliedFilters') })).toBeNull();
    // The new store was never asked for the other store's profile.
    expect(requests.filter((request) => request.storeId === OTHER_STORE_ID)).toHaveLength(1);
    expect(onUrlUpdate).toHaveBeenCalledTimes(1);
    const [event] = onUrlUpdate.mock.calls[0] ?? [];
    expect(event?.searchParams.get('costProfileId')).toBeNull();
    expect(event?.options.history).toBe('replace');
  });

  it("a link with another store's profile drops the filter once the profile is known", async () => {
    const requests = servePage();
    render(<Page searchParams={{ costProfileId: PROFILE_ID }} storeId={OTHER_STORE_ID} />);

    await waitFor(() =>
      expect(requests.at(-1)).toEqual({ ...UNFILTERED, storeId: OTHER_STORE_ID }),
    );
    expect(screen.queryByRole('group', { name: tChips('appliedFilters') })).toBeNull();
  });

  it('in another org, where the profile is a 404, the filter goes and no error is told', async () => {
    const requests = servePage();
    const queryClient = createTestQueryClient();
    const readMetas: unknown[] = [];
    queryClient.getQueryCache().subscribe(({ type, query }) => {
      if (type === 'updated' && query.state.status === 'error') readMetas.push(query.meta);
    });
    render(
      <Page
        searchParams={{ costProfileId: PROFILE_ID }}
        orgId={OTHER_ORG_ID}
        storeId={OTHER_STORE_ID}
      />,
      { queryClient },
    );

    await waitFor(() =>
      expect(requests.at(-1)).toEqual({ ...UNFILTERED, storeId: OTHER_STORE_ID }),
    );
    expect(screen.queryByRole('group', { name: tChips('appliedFilters') })).toBeNull();
    // `silent` keeps the failed read out of the global error toast.
    expect(readMetas).toEqual([{ silent: true }]);
  });
});
