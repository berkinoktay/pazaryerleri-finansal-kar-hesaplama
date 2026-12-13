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
// tests. Stub it so this test stays pinned to the page's empty-state wiring.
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
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { render, screen } from '../../../helpers/render';

// Turkish copy comes from the catalog so this file stays ASCII.
const noProducts = trMessages.products.empty.noProducts;

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const API_BASE = 'http://localhost:3001/v1';
const LIST_URL = `${API_BASE}/organizations/${ORG_ID}/stores/${STORE_ID}/products`;
const FACETS_URL = `${LIST_URL}/facets`;
const MISSING_COST_STATS_URL = `${API_BASE}/organizations/${ORG_ID}/products/missing-cost-stats`;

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

function renderPage(role: NonNullable<TestScopeProps['role']>): void {
  render(
    <NuqsTestHarness>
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
