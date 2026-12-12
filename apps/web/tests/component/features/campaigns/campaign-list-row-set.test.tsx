import { DiscountType, DiscountValueKind } from '@pazarsync/db/enums';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { AdvantageTariffListItem } from '@/features/campaigns/api/list-advantage-tariffs.api';
import type { DiscountListListItem } from '@/features/campaigns/api/list-discount-lists.api';
import type { FlashProductListItem } from '@/features/campaigns/api/list-flash-products.api';
import type { MarketplaceCampaignListItem } from '@/features/campaigns/api/list-marketplace-campaigns.api';
import type { PlusTariffListItem } from '@/features/campaigns/api/list-plus-tariffs.api';
import type { CommissionTariffListItem } from '@/features/campaigns/api/list-tariffs.api';
import { AdvantageTariffsListView } from '@/features/campaigns/components/advantage-tariffs-list-view';
import { CommissionTariffsListView } from '@/features/campaigns/components/commission-tariffs-list-view';
import { DiscountListsView } from '@/features/campaigns/components/discount-lists-view';
import { FlashProductsListView } from '@/features/campaigns/components/flash-products-list-view';
import { MarketplaceCampaignsListView } from '@/features/campaigns/components/marketplace-campaigns-list-view';
import { PlusTariffsListView } from '@/features/campaigns/components/plus-tariffs-list-view';
import { FULL_CAMPAIGN_ACCESS } from '@/features/campaigns/lib/campaign-access';
import { CampaignAccessProvider } from '@/features/campaigns/lib/campaign-access-context';

import trMessages from '../../../../messages/tr.json';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { render, screen, waitFor } from '../../../helpers/render';

const STORE_ID = '00000000-0000-0000-0000-000000000088';
const OTHER_STORE_ID = '00000000-0000-0000-0000-000000000077';
const UPDATED_AT = '2026-06-30T12:00:00.000Z';

/** Three pages at DataTable's page size of 10. */
const ROW_COUNT = 25;
/** Every fixture name matches it, so a search keeps all three pages. */
const SEARCH_TERM = 'promo';
/**
 * The same letters in upper case. It holds no `I`: Turkish lower-casing turns that into a dotless
 * i, which would make it a different term.
 */
const SEARCH_TERM_OTHER_CASE = 'PROMO';

const tTable = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.dataTable',
});
const tNav = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.pagination',
});

/** `Promo 01` .. `Promo 25`. */
function rowName(index: number): string {
  return `Promo ${String(index + 1).padStart(2, '0')}`;
}

/** Even rows (the first one included) sit in the status the case's tab narrows to. */
function inNarrowedStatus(index: number): boolean {
  return index % 2 === 0;
}

function buildRows<T>(build: (index: number) => T): T[] {
  return Array.from({ length: ROW_COUNT }, (_, index) => build(index));
}

const FLASH_ITEMS = buildRows(
  (index): FlashProductListItem => ({
    id: `flash-${index + 1}`,
    name: rowName(index),
    productCount: 1,
    itemCount: 1,
    selectedCount: 0,
    exported: inNarrowedStatus(index),
    updatedAt: UPDATED_AT,
  }),
);

const DISCOUNT_ITEMS = buildRows(
  (index): DiscountListListItem => ({
    id: `discount-${index + 1}`,
    name: rowName(index),
    discountType: DiscountType.NET,
    valueKind: DiscountValueKind.PERCENT,
    value: '20',
    minBasketAmount: null,
    minQuantity: null,
    buyQuantity: null,
    payQuantity: null,
    nthIndex: null,
    startsAt: null,
    endsAt: null,
    itemCount: 1,
    selectedCount: 0,
    exported: inNarrowedStatus(index),
    updatedAt: UPDATED_AT,
  }),
);

const ADVANTAGE_ITEMS = buildRows(
  (index): AdvantageTariffListItem => ({
    id: `advantage-${index + 1}`,
    name: rowName(index),
    productCount: 1,
    selectedCount: 0,
    exported: inNarrowedStatus(index),
    updatedAt: UPDATED_AT,
  }),
);

const PLUS_ITEMS = buildRows(
  (index): PlusTariffListItem => ({
    id: `plus-${index + 1}`,
    name: rowName(index),
    productCount: 1,
    selectedCount: 0,
    exported: false,
    validity: inNarrowedStatus(index) ? 'active' : 'past',
    weekStartsAt: null,
    weekEndsAt: null,
    updatedAt: UPDATED_AT,
  }),
);

const COMMISSION_ITEMS = buildRows(
  (index): CommissionTariffListItem => ({
    id: `commission-${index + 1}`,
    name: rowName(index),
    productCount: 1,
    selectedCount: 0,
    exported: false,
    validity: inNarrowedStatus(index) ? 'active' : 'past',
    weekStartsAt: null,
    weekEndsAt: null,
    updatedAt: UPDATED_AT,
  }),
);

const MARKETPLACE_ITEMS = buildRows(
  (index): MarketplaceCampaignListItem => ({
    id: `marketplace-${index + 1}`,
    name: rowName(index),
    discountType: DiscountType.NET,
    valueKind: DiscountValueKind.PERCENT,
    value: '10',
    minBasketAmount: null,
    minQuantity: null,
    buyQuantity: null,
    payQuantity: null,
    nthIndex: null,
    trendyolFundingPct: '0',
    startsAt: null,
    endsAt: null,
    itemCount: 1,
    selectedCount: 0,
    exported: inNarrowedStatus(index),
    updatedAt: UPDATED_AT,
  }),
);

const CALLBACKS = {
  onOpen: vi.fn(),
  onCreate: vi.fn(),
  onExport: vi.fn(),
  onDelete: vi.fn(),
};

/** One campaign LIST view, fed 25 rows that all match `SEARCH_TERM`. */
interface ListViewCase {
  name: string;
  /** The view for `storeId`; the rows stay the same object across a store change. */
  view: (storeId: string) => React.ReactElement;
  /** The status tab that narrows the rows to the even ones, the first row still listed. */
  narrowTabLabel: string;
  /** The toolbar search box has no label; its catalog placeholder is the stable handle. */
  searchPlaceholder: string;
  selectRowLabel: string;
}

const CASES: readonly ListViewCase[] = [
  {
    name: 'FlashProductsListView',
    view: (storeId) => (
      <FlashProductsListView storeId={storeId} items={FLASH_ITEMS} {...CALLBACKS} />
    ),
    narrowTabLabel: trMessages.flashProductsPage.list.listStatus.exported,
    searchPlaceholder: trMessages.flashProductsPage.list.search,
    selectRowLabel: trMessages.flashProductsPage.list.selectRow,
  },
  {
    name: 'DiscountListsView',
    view: (storeId) => (
      <DiscountListsView storeId={storeId} items={DISCOUNT_ITEMS} {...CALLBACKS} />
    ),
    narrowTabLabel: trMessages.discountsPage.list.listStatus.exported,
    searchPlaceholder: trMessages.discountsPage.list.search,
    selectRowLabel: trMessages.discountsPage.list.selectRow,
  },
  {
    name: 'AdvantageTariffsListView',
    view: (storeId) => (
      <AdvantageTariffsListView storeId={storeId} items={ADVANTAGE_ITEMS} {...CALLBACKS} />
    ),
    narrowTabLabel: trMessages.productLabelsPage.list.listStatus.exported,
    searchPlaceholder: trMessages.productLabelsPage.list.search,
    selectRowLabel: trMessages.productLabelsPage.list.selectRow,
  },
  {
    name: 'PlusTariffsListView',
    view: (storeId) => <PlusTariffsListView storeId={storeId} items={PLUS_ITEMS} {...CALLBACKS} />,
    narrowTabLabel: trMessages.plusCommissionTariffsPage.listStatus.active,
    searchPlaceholder: trMessages.plusCommissionTariffsPage.list.search,
    selectRowLabel: trMessages.plusCommissionTariffsPage.list.selectRow,
  },
  {
    name: 'CommissionTariffsListView',
    view: (storeId) => (
      <CommissionTariffsListView storeId={storeId} items={COMMISSION_ITEMS} {...CALLBACKS} />
    ),
    narrowTabLabel: trMessages.commissionTariffsPage.listStatus.active,
    searchPlaceholder: trMessages.commissionTariffsPage.list.search,
    selectRowLabel: trMessages.commissionTariffsPage.list.selectRow,
  },
  {
    name: 'MarketplaceCampaignsListView',
    view: (storeId) => (
      <MarketplaceCampaignsListView storeId={storeId} items={MARKETPLACE_ITEMS} {...CALLBACKS} />
    ),
    narrowTabLabel: trMessages.marketplaceCampaignsPage.list.listStatus.exported,
    searchPlaceholder: trMessages.marketplaceCampaignsPage.list.search,
    selectRowLabel: trMessages.marketplaceCampaignsPage.list.selectRow,
  },
];

/** A member who can write (row selection exists only for bulk delete), with URL state. */
function WritableScope({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <NuqsTestHarness>
      <CampaignAccessProvider value={FULL_CAMPAIGN_ACCESS}>{children}</CampaignAccessProvider>
    </NuqsTestHarness>
  );
}

/**
 * The first match. The marketplace campaigns view also mounts its mobile tab strip and search box
 * (CSS hides them, the DOM keeps them), after the desktop table's.
 */
function firstOf(elements: HTMLElement[]): HTMLElement {
  const [first] = elements;
  if (first === undefined) throw new Error('No matching element');
  return first;
}

/** The status tab whose accessible name (label plus count chip) starts with `label`. */
function statusTab(label: string): HTMLElement {
  return firstOf(screen.getAllByRole('tab', { name: (name) => name.startsWith(label) }));
}

function searchBox(listCase: ListViewCase): HTMLElement {
  return firstOf(screen.getAllByPlaceholderText(listCase.searchPlaceholder));
}

/** Checks the first row on the visible page. */
async function selectFirstRow(
  user: ReturnType<typeof render>['user'],
  listCase: ListViewCase,
): Promise<void> {
  await user.click(firstOf(screen.getAllByRole('checkbox', { name: listCase.selectRowLabel })));
}

/** The sr-only live region text DataTable announces for one selected row. */
function oneRowSelected(): HTMLElement | null {
  return screen.queryByText(tTable('selection.selectedCount', { count: 1 }));
}

/** The numbered page button of DataTablePagination, by its catalog label. */
function pageButton(page: number): HTMLElement {
  return screen.getByRole('button', { name: tNav('page', { page: String(page) }) });
}

describe.each(CASES)('<$name> row set identity (decision K2)', (listCase) => {
  it('clears the selection when a status tab narrows the rows', async () => {
    const { user } = render(<WritableScope>{listCase.view(STORE_ID)}</WritableScope>);

    await selectFirstRow(user, listCase);
    expect(oneRowSelected()).toBeInTheDocument();

    await user.click(statusTab(listCase.narrowTabLabel));

    await waitFor(() =>
      expect(statusTab(listCase.narrowTabLabel)).toHaveAttribute('aria-selected', 'true'),
    );
    // The selected first row is still listed, so only the new row set clears the selection.
    expect(screen.getAllByText(rowName(0)).length).toBeGreaterThan(0);
    expect(oneRowSelected()).not.toBeInTheDocument();
  });

  it('returns to page 1 when a search is entered on page 2', async () => {
    const { user } = render(<WritableScope>{listCase.view(STORE_ID)}</WritableScope>);

    await user.click(pageButton(2));
    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');

    // Every row matches, so the search keeps all 3 pages: only the row set key moves the page.
    await user.click(searchBox(listCase));
    await user.paste(SEARCH_TERM);

    await waitFor(() => expect(searchBox(listCase)).toHaveValue(SEARCH_TERM));
    expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
  });

  it('returns to page 1 and clears the selection when the store changes', async () => {
    const { user, rerender } = render(<WritableScope>{listCase.view(STORE_ID)}</WritableScope>);

    await user.click(pageButton(2));
    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
    await selectFirstRow(user, listCase);
    expect(oneRowSelected()).toBeInTheDocument();

    // Same rows, same filters: only the store id in the row set key differs.
    rerender(<WritableScope>{listCase.view(OTHER_STORE_ID)}</WritableScope>);

    expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
    expect(oneRowSelected()).not.toBeInTheDocument();
  });

  it('keeps the page when the search only changes letter case', async () => {
    const { user } = render(<WritableScope>{listCase.view(STORE_ID)}</WritableScope>);

    // Every row matches either way, so the search keeps all 3 pages.
    await user.click(searchBox(listCase));
    await user.paste(SEARCH_TERM);
    await waitFor(() => expect(searchBox(listCase)).toHaveValue(SEARCH_TERM));
    await user.click(pageButton(2));
    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');

    // Replace the whole term in one input event (select all, then paste).
    await user.tripleClick(searchBox(listCase));
    await user.paste(SEARCH_TERM_OTHER_CASE);

    await waitFor(() => expect(searchBox(listCase)).toHaveValue(SEARCH_TERM_OTHER_CASE));
    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
  });

  it('keeps the page when the search only gains a trailing space', async () => {
    const { user } = render(<WritableScope>{listCase.view(STORE_ID)}</WritableScope>);

    // Every row matches either way, so the search keeps all 3 pages.
    await user.click(searchBox(listCase));
    await user.paste(SEARCH_TERM);
    await waitFor(() => expect(searchBox(listCase)).toHaveValue(SEARCH_TERM));
    await user.click(pageButton(2));
    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');

    // The space typed between two words: the trimmed term, and so the key, stays the same.
    await user.type(searchBox(listCase), ' ');

    await waitFor(() => expect(searchBox(listCase)).toHaveValue(`${SEARCH_TERM} `));
    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
  });
});
