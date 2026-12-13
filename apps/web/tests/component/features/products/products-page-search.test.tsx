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
// tests. Stub it so this test stays pinned to the page's search wiring.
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
import { TestScope } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { makeProductWithVariants, makeVariantSummary } from '../../../helpers/product-fixtures';
import { render, screen, waitFor } from '../../../helpers/render';

// Expected copy comes from the catalog so these tests stay ASCII.
const tProducts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'products' });
const tTable = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.dataTable',
});

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const API_BASE = 'http://localhost:3001/v1';
const LIST_URL = `${API_BASE}/organizations/${ORG_ID}/stores/${STORE_ID}/products`;
const FACETS_URL = `${LIST_URL}/facets`;
const MISSING_COST_STATS_URL = `${API_BASE}/organizations/${ORG_ID}/products/missing-cost-stats`;

// Longer than the page's 250ms search debounce.
const PAST_DEBOUNCE_MS = 400;

const DEEP_LINKED_PRODUCT_ID = 'p-a';

const ROWS = [
  makeProductWithVariants({
    id: DEEP_LINKED_PRODUCT_ID,
    title: 'Product A',
    variants: [makeVariantSummary({ id: 'v-a', stockCode: 'STK-A' })],
  }),
  makeProductWithVariants({
    id: 'p-b',
    title: 'Product B',
    variants: [makeVariantSummary({ id: 'v-b', stockCode: 'STK-B' })],
  }),
];

// No fixture exists for the facets response yet; the page needs only its shape.
const FACETS: ProductFacetsResponse = {
  brands: [],
  categories: [],
  overrideCounts: { missingCost: 0, missingDesi: 0, total: 60 },
};

/**
 * Serves two rows for every list request (on the requested page of three, so a deep page
 * never steps back) and records the `q` of each list request (null when it carried none).
 */
function serveListRecordingSearches(): (string | null)[] {
  const searches: (string | null)[] = [];
  server.use(
    http.get(LIST_URL, ({ request }) => {
      const params = new URL(request.url).searchParams;
      searches.push(params.get('q'));
      const body: ListProductsResponse = {
        data: ROWS,
        pagination: {
          page: Number(params.get('page') ?? '1'),
          perPage: 25,
          total: 60,
          totalPages: 3,
        },
      };
      return HttpResponse.json(body);
    }),
    http.get(FACETS_URL, () => HttpResponse.json(FACETS)),
    http.get(MISSING_COST_STATS_URL, () =>
      HttpResponse.json({ count: 0, missingProductCount: 0, totalVariants: 0, byStore: [] }),
    ),
  );
  return searches;
}

/** One URL write the page made, read from the URL it wrote. */
interface UrlWrite {
  q: string | null;
  page: string | null;
  productId: string | null;
  history: 'push' | 'replace';
}

interface RenderedPage {
  searchBox: HTMLElement;
  user: ReturnType<typeof render>['user'];
  /** Replaces the URL without the page writing it, the way Back or Forward does. */
  navigate: (searchParams: string) => void;
  /** Every URL write the page made. */
  urlWrites: UrlWrite[];
  /** The `q` of every URL write the page made (null when the write cleared it). */
  searchWrites: () => (string | null)[];
}

async function renderPage(initialSearchParams = ''): Promise<RenderedPage> {
  const urlWrites: UrlWrite[] = [];
  const onUrlUpdate: OnUrlUpdateFunction = ({ searchParams, options }) => {
    urlWrites.push({
      q: searchParams.get('q'),
      page: searchParams.get('page'),
      productId: searchParams.get('productId'),
      history: options.history,
    });
  };
  // The adapter copies a changed `initialSearchParams` into its URL, so each navigation
  // must pass a string that differs from the previous one.
  const tree = (searchParams: string): React.ReactElement => (
    <NuqsTestHarness initialSearchParams={searchParams} onUrlUpdate={onUrlUpdate}>
      <TestScope orgId={ORG_ID} storeId={STORE_ID}>
        <ProductsPageClient
          orgId={ORG_ID}
          storeId={STORE_ID}
          pageTitle="products-title"
          pageIntent="products-intent"
        />
      </TestScope>
    </NuqsTestHarness>
  );
  const { user, rerender } = render(tree(initialSearchParams));
  await screen.findByText('Product A');
  const searchBox = screen.getByPlaceholderText(tProducts('filters.searchPlaceholder'));
  const navigate = (searchParams: string): void => rerender(tree(searchParams));
  const searchWrites = (): (string | null)[] => urlWrites.map((write) => write.q);
  return { searchBox, user, navigate, urlWrites, searchWrites };
}

function waitPastDebounce(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, PAST_DEBOUNCE_MS));
}

// Every row checkbox shares one label.
function rowCheckboxes(): HTMLElement[] {
  return screen.getAllByRole('checkbox', { name: tProducts('a11y.selectRow') });
}

/** The sr-only live region text DataTable announces for a selection of `count` rows. */
function selectedText(count: number): string {
  return tTable('selection.selectedCount', { count });
}

describe('ProductsPageClient search', () => {
  it('a space-only search sends no q and the box keeps the spaces', async () => {
    const searches = serveListRecordingSearches();
    const { searchBox, user, searchWrites } = await renderPage();

    await user.type(searchBox, '   ');
    await waitPastDebounce();

    expect(searches.length).toBeGreaterThan(0);
    expect(searches.every((q) => q === null)).toBe(true);
    expect(searchWrites()).toEqual([]);
    expect(searchBox).toHaveValue('   ');
  });

  it('a padded search is sent trimmed', async () => {
    const searches = serveListRecordingSearches();
    const { searchBox, user } = await renderPage();

    await user.type(searchBox, '  linen ');

    await waitFor(() => expect(searches).toContain('linen'));
    await waitPastDebounce();
    expect(searches.filter((q) => q !== null).every((q) => q === 'linen')).toBe(true);
    expect(searchBox).toHaveValue('  linen ');
  });

  it('typing a word writes the URL once, as a push', async () => {
    serveListRecordingSearches();
    const { searchBox, user, urlWrites, searchWrites } = await renderPage();

    await user.type(searchBox, 'linen');

    await waitFor(() => expect(searchWrites()).toEqual(['linen']));
    await waitPastDebounce();
    expect(searchWrites()).toEqual(['linen']);
    expect(urlWrites.map((write) => write.history)).toEqual(['push']);
  });

  it('an untrimmed q in the URL is requested trimmed and not rewritten', async () => {
    const searches = serveListRecordingSearches();
    const { searchBox, searchWrites } = await renderPage('?q=linen%20');

    await waitPastDebounce();

    expect(searches.length).toBeGreaterThan(0);
    expect(searches.every((q) => q === 'linen')).toBe(true);
    expect(searchWrites()).toEqual([]);
    expect(searchBox).toHaveValue('linen');
  });

  it('Back to an empty search empties the box and writes nothing', async () => {
    serveListRecordingSearches();
    const { searchBox, navigate, searchWrites } = await renderPage('?q=linen');
    expect(searchBox).toHaveValue('linen');

    navigate('');

    await waitFor(() => expect(searchBox).toHaveValue(''));
    await waitPastDebounce();
    expect(searchBox).toHaveValue('');
    // The page does not undo the Back by writing the old search again.
    expect(searchWrites()).toEqual([]);
  });

  it('a pending edit is dropped when the URL search changes underneath it', async () => {
    serveListRecordingSearches();
    const { searchBox, user, navigate, searchWrites } = await renderPage('?q=linen');

    await user.clear(searchBox);
    await user.type(searchBox, 'wool');
    navigate('?q=cotton');

    await waitFor(() => expect(searchBox).toHaveValue('cotton'));
    await waitPastDebounce();
    expect(searchBox).toHaveValue('cotton');
    expect(searchWrites()).toEqual([]);
  });

  it('a settled search resets the page and clears a deep-linked product', async () => {
    serveListRecordingSearches();
    const { searchBox, user, urlWrites } = await renderPage(
      `?page=3&productId=${DEEP_LINKED_PRODUCT_ID}`,
    );

    await user.type(searchBox, 'linen');

    await waitFor(() => expect(urlWrites).toHaveLength(1));
    await waitPastDebounce();
    // Page 1 and no product are the defaults, so the written URL carries neither.
    expect(urlWrites).toEqual([{ q: 'linen', page: null, productId: null, history: 'push' }]);
  });

  it('the selection survives the debounce and clears when the search lands', async () => {
    serveListRecordingSearches();
    // TestScope defaults to OWNER, a role that can select rows.
    const { searchBox, user, searchWrites } = await renderPage('?q=linen');

    const [first] = rowCheckboxes();
    if (first === undefined) throw new Error('No row checkbox rendered');
    await user.click(first);
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    // A trailing space leaves the search as it is: nothing lands, the selection stays.
    await user.type(searchBox, ' ');
    await waitPastDebounce();
    expect(searchWrites()).toEqual([]);
    expect(rowCheckboxes()[0]).toBeChecked();

    // A new word keeps the selection while the debounce is pending ...
    await user.type(searchBox, 'blue');
    expect(rowCheckboxes()[0]).toBeChecked();
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    // ... and the search landing in the URL clears it.
    await waitFor(() => expect(searchWrites()).toEqual(['linen blue']));
    await waitFor(() => expect(rowCheckboxes()[0]).not.toBeChecked());
    expect(screen.queryByText(selectedText(1))).not.toBeInTheDocument();
  });
});
