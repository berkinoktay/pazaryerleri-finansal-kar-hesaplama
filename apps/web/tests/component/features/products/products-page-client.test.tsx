import { ProductVariantStatus } from '@pazarsync/db/enums';
import { createTranslator } from 'next-intl';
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
// tests. Stub it so this test stays pinned to the page's own wiring.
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

import type { CostProfileListItem } from '@/features/costs/types/cost-profile.types';

import trMessages from '../../../../messages/tr.json';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { makeProductWithVariants, makeVariantSummary } from '../../../helpers/product-fixtures';
import { render, screen, waitFor, within } from '../../../helpers/render';

// Turkish copy comes from the catalog so this file stays ASCII.
const noProducts = trMessages.products.empty.noProducts;
const tProducts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'products' });
const tPanel = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.panel' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const API_BASE = 'http://localhost:3001/v1';
const LIST_URL = `${API_BASE}/organizations/${ORG_ID}/stores/${STORE_ID}/products`;
const FACETS_URL = `${LIST_URL}/facets`;
const MISSING_COST_STATS_URL = `${API_BASE}/organizations/${ORG_ID}/products/missing-cost-stats`;
const COST_PROFILES_URL = `${API_BASE}/organizations/${ORG_ID}/cost-profiles`;

const EMPTY_LIST: ListProductsResponse = {
  data: [],
  pagination: { page: 1, perPage: 25, total: 0, totalPages: 0 },
};

const EMPTY_FACETS: ProductFacetsResponse = {
  brands: [],
  categories: [],
  overrideCounts: { missingCost: 0, missingDesi: 0, total: 0 },
};

/** A store with no synced products: an empty list, empty facets and no missing cost. */
function serveEmptyStore(): void {
  server.use(
    http.get(LIST_URL, () => HttpResponse.json(EMPTY_LIST)),
    http.get(FACETS_URL, () => HttpResponse.json(EMPTY_FACETS)),
    http.get(MISSING_COST_STATS_URL, () =>
      HttpResponse.json({ count: 0, missingProductCount: 0, totalVariants: 0, byStore: [] }),
    ),
  );
}

function renderPage(
  role: NonNullable<TestScopeProps['role']>,
  searchParams: Record<string, string> = {},
): ReturnType<typeof render>['user'] {
  const { user } = render(
    <NuqsTestHarness initialSearchParams={`?${new URLSearchParams(searchParams).toString()}`}>
      <TestScope role={role} orgId={ORG_ID} storeId={STORE_ID}>
        <ProductsPageClient
          orgId={ORG_ID}
          storeId={STORE_ID}
          pageTitle="products-title"
          pageIntent="products-intent"
        />
      </TestScope>
    </NuqsTestHarness>,
  );
  return user;
}

describe('ProductsPageClient - empty store', () => {
  it('a viewer, who cannot start a sync, is told products appear after a sync', async () => {
    serveEmptyStore();
    renderPage('VIEWER');

    expect(await screen.findByText(noProducts.descriptionReadOnly)).toBeInTheDocument();
    expect(screen.getByText(noProducts.title)).toBeInTheDocument();
    expect(screen.queryByText(noProducts.description)).toBeNull();
  });

  it('a member, who can start a sync, is asked to run the first sync', async () => {
    serveEmptyStore();
    renderPage('MEMBER');

    expect(await screen.findByText(noProducts.description)).toBeInTheDocument();
    expect(screen.getByText(noProducts.title)).toBeInTheDocument();
    expect(screen.queryByText(noProducts.descriptionReadOnly)).toBeNull();
  });
});

describe('ProductsPageClient - cost profiles panel', () => {
  const PROFILE: CostProfileListItem = {
    ...makeCostProfile({ id: '00000000-0000-0000-0000-0000000000c1', name: 'Flag 100x150' }),
    attachedVariantCount: 9,
  };

  /** The filter params of one list request; null where the request carried none. */
  interface ListRequest {
    costProfileId: string | null;
    q: string | null;
    status: string | null;
    overrideMissing: string | null;
    page: string | null;
  }

  /** Serves a three-page product list and one cost profile; records every list request. */
  function serveStore(): ListRequest[] {
    const requests: ListRequest[] = [];
    serveEmptyStore();
    server.use(
      http.get(LIST_URL, ({ request }) => {
        const params = new URL(request.url).searchParams;
        requests.push({
          costProfileId: params.get('costProfileId'),
          q: params.get('q'),
          status: params.get('status'),
          overrideMissing: params.get('overrideMissing'),
          page: params.get('page'),
        });
        const body: ListProductsResponse = {
          data: [
            makeProductWithVariants({
              id: 'p-a',
              title: 'Product A',
              variants: [makeVariantSummary({ id: 'v-a', stockCode: 'STK-A' })],
            }),
          ],
          pagination: {
            page: Number(params.get('page') ?? '1'),
            perPage: 25,
            total: 60,
            totalPages: 3,
          },
        };
        return HttpResponse.json(body);
      }),
      http.get(COST_PROFILES_URL, () =>
        HttpResponse.json({ data: [PROFILE], meta: { nextCursor: null, hasMore: false } }),
      ),
      http.get(`${COST_PROFILES_URL}/${PROFILE.id}`, () =>
        HttpResponse.json(makeCostProfile({ id: PROFILE.id, name: PROFILE.name })),
      ),
    );
    return requests;
  }

  const panelButton = (): HTMLElement =>
    screen.getByRole('button', { name: tProducts('page.costProfilesButton') });

  it.each(['OWNER', 'VIEWER'] as const)(
    'the header offers the cost profiles panel to every member (%s); closing it returns the focus to the button',
    async (role) => {
      serveStore();
      const user = renderPage(role);
      await screen.findByText('Product A');

      await user.click(panelButton());
      const panel = await screen.findByRole('dialog', { name: tPanel('title') });
      expect(await within(panel).findByText(PROFILE.name)).toBeInTheDocument();

      await user.click(within(panel).getByRole('button', { name: tCommon('close') }));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(panelButton()).toHaveFocus());
    },
  );

  it("choosing a profile's products in the panel clears an active search and an active filter chip, sets the profile filter, resets the tab to all and closes the panel", async () => {
    const requests = serveStore();
    const user = renderPage('OWNER', {
      q: 'bayrak',
      filters: JSON.stringify([
        { id: 'r-status', field: 'status', operator: 'eq', value: ProductVariantStatus.LOCKED },
      ]),
      overrideMissing: 'cost',
      page: '2',
    });
    await screen.findByText('Product A');
    // The narrowed page is what the panel is opened over.
    expect(requests.at(-1)).toEqual({
      costProfileId: null,
      q: 'bayrak',
      status: ProductVariantStatus.LOCKED,
      overrideMissing: 'cost',
      page: '2',
    });
    const searchBox = (): HTMLElement =>
      screen.getByPlaceholderText(tProducts('filters.searchPlaceholder'));
    expect(searchBox()).toHaveValue('bayrak');

    await user.click(panelButton());
    await user.click(
      await screen.findByRole('button', {
        name: tPanel('showProductsAria', { name: PROFILE.name }),
      }),
    );

    await waitFor(() =>
      expect(requests.at(-1)).toEqual({
        costProfileId: PROFILE.id,
        q: null,
        status: null,
        overrideMissing: null,
        page: '1',
      }),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(searchBox()).toHaveValue('');
    expect(
      await screen.findByText(tProducts('filters.profileChipLabel', { name: PROFILE.name })),
    ).toBeInTheDocument();
    await waitFor(() => expect(panelButton()).toHaveFocus());
  });

  it('the chip of an archived profile says so', async () => {
    serveStore();
    server.use(
      http.get(`${COST_PROFILES_URL}/${PROFILE.id}`, () =>
        HttpResponse.json(
          makeCostProfile({
            id: PROFILE.id,
            name: PROFILE.name,
            archivedAt: '2026-05-02T00:00:00Z',
          }),
        ),
      ),
    );
    renderPage('OWNER', { costProfileId: PROFILE.id });

    expect(
      await screen.findByText(
        tProducts('filters.profileChipLabelArchived', { name: PROFILE.name }),
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(tProducts('filters.profileChipLabel', { name: PROFILE.name })),
    ).toBeNull();
  });
});
