import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

// `@/i18n/navigation` pulls in next-intl's client navigation, which resolves `next/navigation`
// (unavailable under vitest). Stub the symbol the detail client uses.
vi.mock('@/i18n/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

// `CurrentScopeProvider` (mounted through `TestScope`) imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

import { MemberRole } from '@pazarsync/db/enums';

import type {
  CommissionTariffDetail,
  TariffBandResult,
  TariffDetailItem,
} from '@/features/campaigns/api/get-tariff-detail.api';
import { CommissionTariffDetailClient } from '@/features/campaigns/components/commission-tariff-detail-client';

import trMessages from '../../../../messages/tr.json';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { render, screen, waitFor, within } from '../../../helpers/render';

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const STORE_ID = '00000000-0000-0000-0000-000000000088';
const TARIFF_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const DETAIL_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/commission-tariffs/${TARIFF_ID}`;

const PAGE = trMessages.commissionTariffsPage;
const TABLE = PAGE.table;
const NOTICE = trMessages.campaignAccess.readOnlyNotice;
const PRODUCT = 'Stored Band Product';

// Fixture copied from tests/unit/hooks/use-commission-tariff-detail.test.tsx, completed to the
// full item shape and with a stored band choice on the first item.
function band(overrides: Partial<TariffBandResult> = {}): TariffBandResult {
  return {
    key: 'band1',
    lowerLimit: '450.00',
    upperLimit: null,
    price: '450.00',
    commissionPct: '18.00',
    netProfit: '42.00',
    marginPct: '10.50',
    ...overrides,
  };
}

/** A priced row whose band1 is stored as the seller's choice (a plain band, no custom price). */
function detailItem(): TariffDetailItem {
  return {
    id: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    barcode: '8681234567890',
    stockCode: 'SKU-1',
    productTitle: PRODUCT,
    imageUrl: null,
    category: 'Category A',
    brand: 'Brand B',
    currentPrice: '450.00',
    commissionBasePrice: '450.00',
    currentCommissionPct: '18.00',
    currentNetProfit: '42.00',
    currentMarginPct: '10.50',
    calculable: true,
    reason: null,
    bestBandKey: 'band1',
    selectedBand: 'band1',
    customPrice: null,
    bands: [band(), band({ key: 'band2', upperLimit: '449.99', price: '400.00' })],
  };
}

/** A row whose current price could not be read: band1 (no limits) has no price either. */
function unknownPriceItem(): TariffDetailItem {
  return {
    ...detailItem(),
    id: 'ffffffff-bbbb-cccc-dddd-eeeeeeeeeeee',
    productTitle: 'Unknown Price Product',
    currentPrice: null,
    commissionBasePrice: null,
    currentNetProfit: null,
    currentMarginPct: null,
    bestBandKey: 'band2',
    selectedBand: null,
    bands: [
      band({ lowerLimit: null, upperLimit: null, price: null, netProfit: null, marginPct: null }),
      band({ key: 'band2', upperLimit: '449.99', price: '449.99' }),
    ],
  };
}

function detailResponse(): CommissionTariffDetail {
  return {
    id: TARIFF_ID,
    name: 'Three day tariff',
    exported: false,
    periods: [
      {
        id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
        dateRangeLabel: '30 Haz - 2 Tem',
        dayCount: 3,
        validity: 'active',
        items: [detailItem(), unknownPriceItem()],
      },
    ],
  };
}

/** The member's role; defaults to an owner on Trendyol. */
type ScopeOptions = Pick<TestScopeProps, 'role'>;

interface ViewOptions {
  /** The tariff the API answers with; defaults to the two-row fixture above. */
  detail?: CommissionTariffDetail;
  /** The URL query the page opens with. */
  searchParams?: string;
}

function renderClient(scope: ScopeOptions = {}, view: ViewOptions = {}): ReturnType<typeof render> {
  const detail = view.detail ?? detailResponse();
  server.use(http.get(DETAIL_URL, () => HttpResponse.json(detail)));
  return render(
    <NuqsTestHarness initialSearchParams={view.searchParams ?? ''}>
      <TestScope orgId={ORG_ID} storeId={STORE_ID} {...scope}>
        <CommissionTariffDetailClient orgId={ORG_ID} storeId={STORE_ID} tariffId={TARIFF_ID} />
      </TestScope>
    </NuqsTestHarness>,
  );
}

async function waitForLoaded(): Promise<void> {
  await waitFor(() => expect(screen.getAllByText(PRODUCT).length).toBeGreaterThan(0));
}

describe('CommissionTariffDetailClient - access', () => {
  it('shows a read-only member the notice and the stored band, with no write control', async () => {
    renderClient({ role: MemberRole.VIEWER });
    await waitForLoaded();

    expect(screen.getByText(NOTICE)).toBeInTheDocument();
    expect(screen.queryAllByRole('button', { name: PAGE.actions.export })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: PAGE.templates.delete })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: PAGE.smartSelect.label })).toHaveLength(0);

    // No band can be chosen: neither an unselected nor a selected band has a select target.
    expect(screen.queryAllByRole('button', { name: TABLE.selectBand })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: TABLE.bandSelected })).toHaveLength(0);
    // The stored band still reads as selected, as plain text.
    expect(screen.getAllByText(TABLE.bandSelected).length).toBeGreaterThan(0);

    // Every custom price input (desktop table + mobile cards) is disabled and invites nothing.
    const inputs = screen.getAllByLabelText(new RegExp(`^${TABLE.customPrice} — `));
    expect(inputs.length).toBeGreaterThan(0);
    for (const input of inputs) {
      expect(input).toBeDisabled();
      expect(input).not.toHaveAttribute('placeholder');
    }
    expect(screen.queryByText(TABLE.enterPrice)).toBeNull();
    expect(screen.queryAllByText(TABLE.customPriceHint)).toHaveLength(0);
  });

  it('offers the lowest writing role export, delete and band selection, with no notice', async () => {
    renderClient({ role: MemberRole.MEMBER });
    await waitForLoaded();

    expect(screen.getByRole('button', { name: PAGE.actions.export })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: PAGE.templates.delete })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: TABLE.selectBand }).length).toBeGreaterThan(0);
    expect(screen.queryByText(NOTICE)).toBeNull();
  });
});

// --- Row set identity (decision K2) ---

const tPagination = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.pagination',
});
const REMOVE_FILTER = trMessages.common.advancedFilter.removeFilter;

/** Three pages at DataTable's page size of 10. */
const PAGED_ROW_COUNT = 25;
/** Every paged title holds it; it has no `I`, which Turkish lower-casing would make dotless. */
const SEARCH_TERM = 'paged';
/** `SEARCH_TERM` in capitals: the same normalized term, so the same matches. */
const UPPER_CASE_SEARCH_TERM = 'PAGED';
const FIRST_RANGE = 'First range';
const SECOND_RANGE = 'Second range';
// These walk 25 rows through several steps: past the default 5 s cap on a loaded machine.
const LONG_FLOW_TIMEOUT_MS = 15_000;

/** A period of 25 profitable rows with no stored band, every title matching `SEARCH_TERM`. */
function pagedPeriod(
  id: string,
  dateRangeLabel: string,
): CommissionTariffDetail['periods'][number] {
  return {
    id,
    dateRangeLabel,
    dayCount: 3,
    validity: 'active',
    items: Array.from({ length: PAGED_ROW_COUNT }, (_, index) => ({
      ...detailItem(),
      id: `${id}-item-${index + 1}`,
      productTitle: `Paged product ${String(index + 1).padStart(2, '0')}`,
      selectedBand: null,
    })),
  };
}

/** Two periods of 25 rows each, so a period switch keeps three pages too. */
function pagedResponse(): CommissionTariffDetail {
  return {
    ...detailResponse(),
    periods: [pagedPeriod('period-one', FIRST_RANGE), pagedPeriod('period-two', SECOND_RANGE)],
  };
}

/** The first match: the toolbar and the period tabs render once for the table, once for cards. */
function firstOf(elements: HTMLElement[]): HTMLElement {
  const [element] = elements;
  if (element === undefined) throw new Error('No matching element');
  return element;
}

/** The numbered page button of DataTablePagination, by its catalog label. */
function pageButton(page: number): HTMLElement {
  return screen.getByRole('button', { name: tPagination('page', { page: String(page) }) });
}

function searchBox(): HTMLElement {
  return firstOf(screen.getAllByPlaceholderText(PAGE.search));
}

function periodTab(rangeLabel: string): HTMLElement {
  return firstOf(screen.getAllByRole('tab', { name: (name) => name.includes(rangeLabel) }));
}

/** Waits for the paged tariff, then opens page 2 of the table. */
async function openPageTwo(user: ReturnType<typeof render>['user']): Promise<void> {
  await user.click(await screen.findByRole('button', { name: tPagination('page', { page: '2' }) }));
  expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
}

describe('CommissionTariffDetailClient - row set identity (decision K2)', () => {
  it(
    'returns to page 1 when a search is entered on page 2',
    async () => {
      const { user } = renderClient({}, { detail: pagedResponse() });
      await openPageTwo(user);

      // Every row matches, so the search keeps all 3 pages: only the row set key moves the page.
      await user.click(searchBox());
      await user.paste(SEARCH_TERM);

      await waitFor(() => expect(searchBox()).toHaveValue(SEARCH_TERM));
      expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
    },
    LONG_FLOW_TIMEOUT_MS,
  );

  it(
    'keeps page 2 when the search term only gains a trailing space',
    async () => {
      const { user } = renderClient(
        {},
        { detail: pagedResponse(), searchParams: `q=${SEARCH_TERM}` },
      );
      await openPageTwo(user);

      // The key reads the normalized term, which the trailing space does not change.
      await user.type(searchBox(), ' ');

      await waitFor(() => expect(searchBox()).toHaveValue(`${SEARCH_TERM} `));
      expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
    },
    LONG_FLOW_TIMEOUT_MS,
  );

  it(
    'keeps page 2 when the search term only changes letter case',
    async () => {
      const { user } = renderClient(
        {},
        { detail: pagedResponse(), searchParams: `q=${SEARCH_TERM}` },
      );
      await openPageTwo(user);

      // One paste over the whole term, so no partial term passes through the key on the way.
      await user.tripleClick(searchBox());
      await user.paste(UPPER_CASE_SEARCH_TERM);

      await waitFor(() => expect(searchBox()).toHaveValue(UPPER_CASE_SEARCH_TERM));
      expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
    },
    LONG_FLOW_TIMEOUT_MS,
  );

  it(
    'returns to page 1 when a filter chip is removed on page 2',
    async () => {
      const { user } = renderClient(
        {},
        { detail: pagedResponse(), searchParams: 'profit=profitable' },
      );
      await openPageTwo(user);

      // Every row is profitable, so dropping the chip keeps all 3 pages.
      await user.click(firstOf(screen.getAllByRole('button', { name: REMOVE_FILTER })));

      await waitFor(() =>
        expect(screen.queryAllByRole('button', { name: REMOVE_FILTER })).toHaveLength(0),
      );
      expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
    },
    LONG_FLOW_TIMEOUT_MS,
  );

  it(
    'returns to page 1 when another period tab is opened on page 2',
    async () => {
      const { user } = renderClient({}, { detail: pagedResponse() });
      await openPageTwo(user);

      // The second period also holds 25 rows, so only the row set key moves the page.
      await user.click(periodTab(SECOND_RANGE));

      await waitFor(() => expect(periodTab(SECOND_RANGE)).toHaveAttribute('aria-selected', 'true'));
      expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
    },
    LONG_FLOW_TIMEOUT_MS,
  );

  it(
    'keeps page 2 when a band is picked on a visible row',
    async () => {
      const { user } = renderClient({}, { detail: pagedResponse() });
      await openPageTwo(user);

      const table = within(screen.getByRole('table'));
      await user.click(firstOf(table.getAllByRole('button', { name: TABLE.selectBand })));

      await waitFor(() =>
        expect(table.getAllByRole('button', { name: TABLE.bandSelected })).toHaveLength(1),
      );
      expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
    },
    LONG_FLOW_TIMEOUT_MS,
  );
});
