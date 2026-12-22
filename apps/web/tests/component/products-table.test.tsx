import { formatCurrency } from '@pazarsync/utils';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

// `CurrentScopeProvider` (mounted through `TestScope`) imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

import { ProductVariantStatus } from '@pazarsync/db/enums';

import type { ProductWithVariants } from '@/features/products/api/list-products.api';
import { ProductsTable } from '@/features/products/components/products-table';
import { FORMATS } from '@/i18n/formats';

import trMessages from '../../messages/tr.json';
import { TestScope, type TestScopeProps } from '@/../tests/helpers/current-scope';

// Shared builders under this file's historical local names, so the test
// bodies below (and later edits to them) keep reading unchanged.
import {
  MISSING_DESI_FIELDS,
  makeProductWithVariants as makeProduct,
  makeVariantSummary as makeVariant,
} from '@/../tests/helpers/product-fixtures';
import { http, HttpResponse, server } from '@/../tests/helpers/msw';
import { render, screen, waitFor, within } from '@/../tests/helpers/render';

// Stripped-down translations covering only what ProductsTable + its
// children read. Keeps the test deterministic without loading the full
// tr.json blob into the test harness.
const messages = {
  products: {
    columns: {
      title: 'Ürün',
      properties: 'Özellikler',
      brand: 'Marka',
      category: 'Kategori',
      productMainId: 'Model',
      stockCode: 'Stok Kodu',
      barcode: 'Barkod',
      color: 'Renk',
      size: 'Beden',
      variants: 'Varyant',
      delivery: 'Teslimat',
      salePrice: 'Fiyat',
      stock: 'Stok',
      status: 'Durum',
    },
    delivery: trMessages.products.delivery,
    statusBadge: trMessages.products.statusBadge,
    statusReasons: trMessages.products.statusReasons,
    table: {
      variantDelisted: 'Delisted',
    },
    multiVariantPlaceholder: '{n} varyant',
    empty: { filtered: 'Filtreyle eşleşen ürün yok.' },
    a11y: { expandRow: 'Varyantları göster', collapseRow: 'Varyantları gizle' },
    filters: {
      searchPlaceholder: 'Ürün adı, model kodu, stok kodu, barkod ile ara…',
      statusOptions: trMessages.products.filters.statusOptions,
    },
    facets: {
      brand: {
        trigger: '+ Marka',
        active: 'Marka: {name}',
        clear: 'Markayı temizle',
        search: 'Marka ara…',
        noResults: 'Sonuç yok',
      },
      category: {
        trigger: '+ Kategori',
        active: 'Kategori: {name}',
        clear: 'Kategoriyi temizle',
        search: 'Kategori ara…',
        noResults: 'Sonuç yok',
      },
      status: {
        trigger: '+ Durum',
        active: 'Durum: {label}',
        clear: 'Durumu temizle',
      },
    },
    // The cost entry cell and its popover read the whole subtree.
    costCell: trMessages.products.costCell,
  },
  // The cost entry cell's dialogs (quick cost conflict, clear confirmation,
  // today's-impact lines) and its field error texts.
  costs: trMessages.costs,
  todayImpact: trMessages.todayImpact,
  common: {
    ...trMessages.common,
    copy: {
      copy: '{label} kopyala',
      copied: '{label} kopyalandı',
    },
    dataTable: {
      empty: { title: 'Sonuç yok', description: 'Filtreleri değiştir.' },
      toolbar: {
        searchPlaceholder: 'Ara…',
        clear: 'Temizle',
        import: 'İçeri aktar',
        export: 'Dışarı aktar',
        toggleColumns: 'Sütunlar',
        visibleColumns: 'Görünür sütunlar',
        pinLeft: 'Sola sabitle',
        pinRight: 'Sağa sabitle',
      },
      pagination: {
        rowsOf: '{shown} / {total} satır',
        rowsPerPage: 'Sayfa başına',
        pageOf: 'Sayfa {page} / {total}',
        first: 'İlk sayfa',
        previous: 'Önceki sayfa',
        next: 'Sonraki sayfa',
        last: 'Son sayfa',
      },
    },
  },
};

const noop = (): void => {};

const baseProps = {
  orgId: '00000000-0000-0000-0000-000000000001',
  storeId: '00000000-0000-0000-0000-000000000002',
  loading: false,
  pagination: { page: 1, perPage: 25, total: 1, totalPages: 1 },
  rowSetKey: 'list-query-a',
  q: '',
  overrideMissing: null,
  sort: '-platformModifiedAt' as const,
  filterFields: [],
  filterRows: [],
  onFiltersApply: noop,
  // Override-state tab strip lives inside the DataTable shell now —
  // the table owns rendering, the page client owns URL state.
  overrideTab: 'all' as const,
  overrideCounts: undefined,
  facetsLoading: false,
  onOverrideTabChange: noop,
  onSearchChange: noop,
  onSortChange: noop,
  onPageChange: noop,
  onPerPageChange: noop,
};

// The table reads the member's capabilities (`useCan`), so every render, and
// every rerender (it replaces the whole tree), sits inside a TestScope.
function tableTree(
  data: ProductWithVariants[],
  role: TestScopeProps['role'] = 'OWNER',
): React.ReactElement {
  return (
    <NextIntlClientProvider locale="tr" messages={messages} formats={FORMATS}>
      <TestScope role={role}>
        <ProductsTable {...baseProps} data={data} />
      </TestScope>
    </NextIntlClientProvider>
  );
}

function renderTable(data: ProductWithVariants[], role: TestScopeProps['role'] = 'OWNER') {
  return render(tableTree(data, role));
}

describe('ProductsTable', () => {
  const deliveryMessages = trMessages.products.delivery;
  const statusBadgeMessages = trMessages.products.statusBadge;

  // Text content of the table row that renders `identifier` (a stock code or model code).
  function rowText(identifier: string): string {
    return screen.getByText(identifier).closest('tr')?.textContent ?? '';
  }

  it('shows the status badge and its reason button on a single-variant parent row', () => {
    renderTable([
      makeProduct({
        id: 'p-locked-solo',
        variantCount: 1,
        variants: [
          makeVariant({
            id: 'v-locked-solo',
            stockCode: 'STK-LOCKED-SOLO',
            status: ProductVariantStatus.LOCKED,
            statusReason: 'CRITICAL_SALE_PRICE_CHANGE',
            quantity: 4,
            delistedAt: null,
          }),
        ],
      }),
    ]);

    expect(rowText('STK-LOCKED-SOLO')).toContain(statusBadgeMessages.locked);
    expect(
      screen.getByRole('button', {
        name: statusBadgeMessages.reasonAria.replace('{label}', statusBadgeMessages.locked),
      }),
    ).toBeInTheDocument();
  });

  it('splits not-on-sale variant rows into out-of-stock and closed badges', async () => {
    const { user } = renderTable([
      makeProduct({
        id: 'p-stock-split',
        variantCount: 3,
        variants: [
          makeVariant({
            id: 'v-out',
            stockCode: 'STK-OUT',
            status: ProductVariantStatus.NOT_ON_SALE,
            quantity: 0,
            delistedAt: null,
          }),
          makeVariant({
            id: 'v-closed',
            stockCode: 'STK-CLOSED',
            status: ProductVariantStatus.NOT_ON_SALE,
            quantity: 6,
            delistedAt: null,
          }),
          makeVariant({
            id: 'v-on',
            stockCode: 'STK-ON',
            status: ProductVariantStatus.ON_SALE,
            quantity: 6,
            delistedAt: null,
          }),
        ],
      }),
    ]);
    // Collapsed, the multi-variant parent row only shows the aggregate count.
    expect(screen.queryByText(statusBadgeMessages.outOfStock)).toBeNull();
    expect(screen.queryByText(statusBadgeMessages.closed)).toBeNull();

    await user.click(screen.getByRole('button', { name: messages.products.a11y.expandRow }));

    expect(rowText('STK-OUT')).toContain(statusBadgeMessages.outOfStock);
    expect(rowText('STK-CLOSED')).toContain(statusBadgeMessages.closed);
    expect(rowText('STK-ON')).not.toContain(statusBadgeMessages.outOfStock);
    expect(rowText('STK-ON')).not.toContain(statusBadgeMessages.closed);
  });

  it('shows the delisted badge instead of the status badge on a single-variant parent row', () => {
    renderTable([
      makeProduct({
        id: 'p-delisted-solo',
        variantCount: 1,
        variants: [
          makeVariant({
            id: 'v-delisted-solo',
            stockCode: 'STK-DELISTED-SOLO',
            status: ProductVariantStatus.LOCKED,
            statusReason: 'CRITICAL_SALE_PRICE_CHANGE',
            delistedAt: '2026-10-20T09:00:00Z',
          }),
        ],
      }),
    ]);

    const text = rowText('STK-DELISTED-SOLO');
    expect(text).toContain(messages.products.table.variantDelisted);
    expect(text).not.toContain(statusBadgeMessages.locked);
  });

  it('renders delivery badges from deliveryDuration', () => {
    renderTable([
      makeProduct({
        id: 'p-today',
        variantCount: 1,
        variants: [makeVariant({ id: 'v-today', stockCode: 'STK-TODAY', deliveryDuration: 0 })],
      }),
      makeProduct({
        id: 'p-tomorrow',
        variantCount: 1,
        variants: [
          makeVariant({ id: 'v-tomorrow', stockCode: 'STK-TOMORROW', deliveryDuration: 1 }),
        ],
      }),
      makeProduct({
        id: 'p-later',
        variantCount: 1,
        variants: [makeVariant({ id: 'v-later', stockCode: 'STK-LATER', deliveryDuration: 3 })],
      }),
      makeProduct({
        id: 'p-unknown',
        color: 'White',
        variantCount: 1,
        variants: [
          makeVariant({
            id: 'v-unknown',
            stockCode: 'STK-UNKNOWN',
            size: 'M',
            salePrice: '100.00',
            deliveryDuration: null,
          }),
        ],
      }),
      makeProduct({
        id: 'p-mixed',
        productMainId: 'PMID-MIXED',
        variantCount: 2,
        variants: [
          makeVariant({ id: 'v-mixed-a', stockCode: 'STK-MIXED-A', deliveryDuration: 0 }),
          makeVariant({ id: 'v-mixed-b', stockCode: 'STK-MIXED-B', deliveryDuration: 1 }),
        ],
      }),
    ]);

    expect(rowText('STK-TODAY')).toContain(deliveryMessages.today);
    expect(rowText('STK-TOMORROW')).toContain(deliveryMessages.tomorrow);
    expect(rowText('STK-LATER')).toContain(deliveryMessages.inDays.replace('{days}', '3'));
    // Size, color and price are set on this row, so its only em dash is the delivery cell.
    expect(rowText('STK-UNKNOWN')).toContain('\u2014');
    expect(rowText('PMID-MIXED')).toContain(deliveryMessages.mixed);
  });

  it('renders single-variant products flat (no chevron)', () => {
    const product = makeProduct({
      title: 'Solo Product',
      variantCount: 1,
      variants: [makeVariant({ stockCode: 'STK-SOLO', barcode: 'BC-SOLO' })],
      imageUrls: [
        'https://cdn.example.com/solo-first.jpg',
        'https://cdn.example.com/solo-second.jpg',
      ],
    });
    renderTable([product]);
    expect(screen.getByText('Solo Product')).toBeInTheDocument();
    // The row thumbnail is the product's first image.
    expect(screen.getByRole('img', { name: 'Solo Product' })).toHaveAttribute(
      'src',
      'https://cdn.example.com/solo-first.jpg',
    );
    expect(screen.getByText('BC-SOLO')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Varyantları göster' })).toBeNull();
  });

  it('renders multi-variant parent with count chip; clicking expands variant rows', async () => {
    const product = makeProduct({
      title: 'Multi Product',
      variantCount: 2,
      variants: [
        makeVariant({ id: 'v-2a', size: 'S', stockCode: 'STK-S' }),
        makeVariant({ id: 'v-2b', size: 'L', stockCode: 'STK-L' }),
      ],
      imageUrls: [
        'https://cdn.example.com/multi-first.jpg',
        'https://cdn.example.com/multi-second.jpg',
      ],
    });
    const { user } = renderTable([product]);
    const trigger = screen.getByRole('button', { name: 'Varyantları göster' });
    // Count chip surfaces variantCount up-front (no need to expand to find out)
    expect(trigger).toHaveTextContent('2');
    // Parent's Beden cell shows the aggregate "N varyant" summary, not
    // a chip per size — Trendyol's panel does the same when the variant
    // count is high; long size strings would otherwise wrap into a
    // tall, busy stack.
    expect(screen.getByText('2 varyant')).toBeInTheDocument();
    // The actual sizes are NOT mapped onto the parent row.
    expect(screen.queryByText('S')).toBeNull();
    expect(screen.queryByText('L')).toBeNull();

    await user.click(trigger);
    // Variant rows now visible — assert by stock codes
    expect(screen.getByText(/STK-S/)).toBeInTheDocument();
    expect(screen.getByText(/STK-L/)).toBeInTheDocument();
    // Variant rows carry data-depth='1' (DataTable contract)
    const variantRow = screen.getByText(/STK-S/).closest('tr');
    expect(variantRow?.getAttribute('data-depth')).toBe('1');
    // Once expanded, each variant sub-row renders its own size chip.
    expect(screen.getByText('S')).toBeInTheDocument();
    // The parent row and both variant sub-rows show the product's first image.
    const thumbnails = screen.getAllByRole('img', { name: 'Multi Product' });
    expect(thumbnails).toHaveLength(3);
    for (const thumbnail of thumbnails) {
      expect(thumbnail).toHaveAttribute('src', 'https://cdn.example.com/multi-first.jpg');
    }
    expect(screen.getByText('L')).toBeInTheDocument();
  });

  it('renders Renk column from product.color on parent rows', () => {
    const product = makeProduct({
      title: 'Colorful Product',
      color: 'Antrasit',
      variantCount: 1,
      variants: [makeVariant()],
    });
    renderTable([product]);
    expect(screen.getByText('Antrasit')).toBeInTheDocument();
  });

  it('renders em-dash placeholder when product.color is null', () => {
    const product = makeProduct({
      title: 'Colorless Product',
      color: null,
      variantCount: 1,
      variants: [makeVariant({ size: null })],
    });
    renderTable([product]);
    // Both Beden and Renk fall back to em-dash; getAllByText handles it.
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(1);
  });

  it('parent Beden cell shows only the variant count, not individual sizes', () => {
    const product = makeProduct({
      title: 'Many Sizes',
      variantCount: 6,
      variants: [
        makeVariant({ id: 'v-1', size: 'XS' }),
        makeVariant({ id: 'v-2', size: 'S' }),
        makeVariant({ id: 'v-3', size: 'M' }),
        makeVariant({ id: 'v-4', size: 'L' }),
        makeVariant({ id: 'v-5', size: 'XL' }),
        makeVariant({ id: 'v-6', size: 'XXL' }),
      ],
    });
    renderTable([product]);
    // The cell collapses to "N varyant" (matches Trendyol's seller-panel
    // pattern for products with many variants — the actual sizes are
    // available in the expanded sub-rows).
    expect(screen.getByText('6 varyant')).toBeInTheDocument();
    // None of the individual sizes leak into the parent row.
    expect(screen.queryByText('XS')).toBeNull();
    expect(screen.queryByText('S')).toBeNull();
    expect(screen.queryByText('M')).toBeNull();
    expect(screen.queryByText('L')).toBeNull();
    expect(screen.queryByText('XL')).toBeNull();
    expect(screen.queryByText('XXL')).toBeNull();
    // No "+N" overflow chip on the parent either — the count text
    // already conveys cardinality.
    expect(screen.queryByText('+2')).toBeNull();
  });

  it('shows the empty-state slot when data is empty', () => {
    render(
      <NextIntlClientProvider locale="tr" messages={messages} formats={FORMATS}>
        <TestScope>
          <ProductsTable
            {...baseProps}
            orgId="00000000-0000-0000-0000-000000000001"
            data={[]}
            empty={<div>Filtreyle eşleşen ürün yok.</div>}
          />
        </TestScope>
      </NextIntlClientProvider>,
    );
    expect(screen.getByText('Filtreyle eşleşen ürün yok.')).toBeInTheDocument();
  });

  it('renders 0 stock with destructive color and >0 with default', () => {
    const product = makeProduct({
      title: 'Stock Tier Product',
      variantCount: 1,
      // A non-zero desi keeps the stock cell the only "0" on the row.
      variants: [
        makeVariant({ quantity: 0, dimensionalWeight: '1.20', syncedDimensionalWeight: '1.20' }),
      ],
    });
    renderTable([product]);
    const cell = screen.getByText('0');
    // Destructive class signals "out of stock" — see StockCount in
    // products-table.tsx for the tier ladder.
    expect(cell.className).toMatch(/text-destructive/);
  });

  it('renders low stock (1-9) with warning tone', () => {
    const product = makeProduct({
      title: 'Low Stock Product',
      variantCount: 1,
      variants: [makeVariant({ quantity: 5 })],
    });
    renderTable([product]);
    const cell = screen.getByText('5');
    expect(cell.className).toMatch(/text-warning/);
  });

  it('offers "Desi gir" on the collapsed row of a product whose variants all miss desi', () => {
    const product = makeProduct({
      title: 'All Missing Desi',
      variantCount: 2,
      variants: [
        makeVariant({ id: 'v-m1', size: 'S', stockCode: 'STK-M1', ...MISSING_DESI_FIELDS }),
        makeVariant({ id: 'v-m2', size: 'M', stockCode: 'STK-M2', ...MISSING_DESI_FIELDS }),
      ],
    });
    // Rendered with the full tr.json catalog from the shared render helper.
    render(
      <TestScope>
        <ProductsTable {...baseProps} data={[product]} />
      </TestScope>,
    );
    // One call to action for the whole product while its variant rows are collapsed.
    expect(
      screen.getAllByRole('button', { name: trMessages.products.desiCell.addDesi }),
    ).toHaveLength(1);
  });

  it('shows the known desi on the collapsed row when only some variants miss desi', () => {
    const product = makeProduct({
      title: 'Partly Missing Desi',
      variantCount: 2,
      variants: [
        makeVariant({
          id: 'v-k',
          size: 'S',
          stockCode: 'STK-K',
          dimensionalWeight: '1.50',
          syncedDimensionalWeight: '1.50',
        }),
        makeVariant({ id: 'v-m', size: 'M', stockCode: 'STK-M', ...MISSING_DESI_FIELDS }),
      ],
    });
    render(
      <TestScope>
        <ProductsTable {...baseProps} data={[product]} />
      </TestScope>,
    );
    expect(screen.getByText('1,5')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: trMessages.products.desiCell.addDesi })).toBeNull();
  });

  it('renders the delisted badge only on delisted variant sub-rows', async () => {
    const product = makeProduct({
      title: 'Freshness Product',
      variantCount: 2,
      variants: [
        makeVariant({
          id: 'v-del',
          size: 'S',
          stockCode: 'STK-DEL',
          delistedAt: '2026-05-01T09:00:00Z',
        }),
        makeVariant({ id: 'v-live', size: 'L', stockCode: 'STK-LIVE', delistedAt: null }),
      ],
    });
    const { user } = renderTable([product]);
    // Collapsed: variant sub-rows (and their badges) are not rendered yet.
    expect(screen.queryByText('Delisted')).toBeNull();

    await user.click(screen.getByRole('button', { name: 'Varyantları göster' }));

    // Exactly one badge, and it lives on the delisted variant's row — the
    // listed sibling stays chip-free (there is no positive counterpart).
    const badges = screen.getAllByText('Delisted');
    expect(badges).toHaveLength(1);
    const delistedRow = screen.getByText(/STK-DEL/).closest('tr');
    const listedRow = screen.getByText(/STK-LIVE/).closest('tr');
    expect(delistedRow?.textContent).toContain('Delisted');
    expect(listedRow?.textContent).not.toContain('Delisted');
  });
});

describe('ProductsTable cost entry cell', () => {
  // Copy comes from the catalog so these tests stay ASCII.
  const tCostCell = createTranslator({
    locale: 'tr',
    messages: trMessages,
    namespace: 'products.costCell',
  });
  const editButtonName = (product: string): string => tCostCell('editAria', { product });
  const addCostButtonName = (product: string): string => tCostCell('addCostAria', { product });
  const detailsButtonName = (product: string): string => tCostCell('detailsAria', { product });
  const QUICK_COSTS_URL = `http://localhost:3001/v1/organizations/${baseProps.orgId}/quick-costs`;

  function rowOf(identifier: string): HTMLElement {
    const row = screen.getByText(identifier).closest('tr');
    if (row === null) throw new Error(`No table row renders ${identifier}`);
    return row;
  }

  // A single-variant product whose purchase cost is a quick amount.
  function costedSolo(id: string, title: string, currentCostTry: string): ProductWithVariants {
    return makeProduct({
      id: `p-${id}`,
      title,
      variantCount: 1,
      variants: [
        makeVariant({
          id: `v-${id}`,
          stockCode: `STK-${id.toUpperCase()}`,
          costStatus: 'OK',
          currentCostTry,
          profileCount: 1,
          quickAmount: { amountGross: currentCostTry, vatRate: 20 },
        }),
      ],
    });
  }

  it('renders the entry cell on a single-variant row and on variant sub-rows; missing follows the status field', async () => {
    const { user } = renderTable([
      costedSolo('solo', 'Solo Shirt', '150.00'),
      makeProduct({
        id: 'p-multi',
        title: 'Multi Shirt',
        variantCount: 3,
        variants: [
          makeVariant({
            id: 'v-costed',
            size: 'S',
            stockCode: 'STK-COSTED',
            costStatus: 'OK',
            currentCostTry: '80.00',
            profileCount: 1,
            quickAmount: { amountGross: '80.00', vatRate: 20 },
          }),
          // The status field decides missing, never the profile count.
          makeVariant({
            id: 'v-missing',
            size: 'M',
            stockCode: 'STK-MISSING',
            costStatus: 'NO_PURCHASE_COST',
            currentCostTry: null,
            profileCount: 1,
          }),
          // An extra expense alone: the backend sends its total, yet the variant has no
          // purchase cost, so the cell shows the add-cost face and hides the total.
          makeVariant({
            id: 'v-extra-only',
            size: 'L',
            stockCode: 'STK-EXTRA-ONLY',
            costStatus: 'NO_PURCHASE_COST',
            currentCostTry: '4.00',
            profileCount: 1,
          }),
        ],
      }),
    ]);

    expect(
      within(rowOf('STK-SOLO')).getByRole('button', { name: editButtonName('Solo Shirt') }),
    ).toHaveTextContent(formatCurrency('150.00'));
    expect(
      within(rowOf('STK-SOLO')).getByRole('button', { name: detailsButtonName('Solo Shirt') }),
    ).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: messages.products.a11y.expandRow }));

    // Each size reads apart: the sub-row labels carry the variant's size.
    const sizeS = tCostCell('variantLabel', { product: 'Multi Shirt', size: 'S' });
    const sizeM = tCostCell('variantLabel', { product: 'Multi Shirt', size: 'M' });
    expect(
      within(rowOf('STK-COSTED')).getByRole('button', { name: editButtonName(sizeS) }),
    ).toHaveTextContent(formatCurrency('80.00'));
    const missingButton = within(rowOf('STK-MISSING')).getByRole('button', {
      name: addCostButtonName(sizeM),
    });
    expect(missingButton).toHaveTextContent(tCostCell('addCost'));
    expect(missingButton).not.toHaveTextContent(formatCurrency('80.00'));

    const sizeL = tCostCell('variantLabel', { product: 'Multi Shirt', size: 'L' });
    const extraOnlyRow = rowOf('STK-EXTRA-ONLY');
    expect(
      within(extraOnlyRow).getByRole('button', { name: addCostButtonName(sizeL) }),
    ).toHaveTextContent(tCostCell('addCost'));
    expect(within(extraOnlyRow).queryByRole('button', { name: editButtonName(sizeL) })).toBeNull();
    expect(extraOnlyRow).not.toHaveTextContent(formatCurrency('4.00'));
  });

  it('both cost call sites align their digits to the details button', async () => {
    // Two shared profiles and no quick amount: the cell shows a count chip of 2.
    const twoProfiles = {
      costStatus: 'OK',
      currentCostTry: '80.00',
      profileCount: 2,
      quickAmount: null,
    } as const;
    const { user } = renderTable([
      makeProduct({
        id: 'p-solo',
        title: 'Solo Shirt',
        variantCount: 1,
        variants: [makeVariant({ id: 'v-solo', stockCode: 'STK-SOLO', ...twoProfiles })],
      }),
      // Equal totals, so the parent row itself shows no chip.
      makeProduct({
        id: 'p-multi',
        title: 'Multi Shirt',
        variantCount: 2,
        variants: [
          makeVariant({ id: 'v-two', size: 'S', stockCode: 'STK-TWO', ...twoProfiles }),
          makeVariant({
            id: 'v-one',
            size: 'M',
            stockCode: 'STK-ONE',
            costStatus: 'OK',
            currentCostTry: '80.00',
            profileCount: 1,
            quickAmount: { amountGross: '80.00', vatRate: 20 },
          }),
        ],
      }),
    ]);
    await user.click(screen.getByRole('button', { name: messages.products.a11y.expandRow }));

    const sizeS = tCostCell('variantLabel', { product: 'Multi Shirt', size: 'S' });
    const rows: ReadonlyArray<readonly [string, string]> = [
      ['STK-SOLO', 'Solo Shirt'],
      ['STK-TWO', sizeS],
    ];
    for (const [stockCode, label] of rows) {
      const row = rowOf(stockCode);
      expect(within(row).getByText(tCostCell('profileCount', { count: 2 }))).toBeInTheDocument();
      const amount = within(row).getByRole('button', { name: editButtonName(label) });
      expect(amount.nextElementSibling).toBe(
        within(row).getByRole('button', { name: detailsButtonName(label) }),
      );
    }
  });

  it('a refetch with new row data keeps a typed, unsaved draft', async () => {
    const { user, rerender } = renderTable([
      costedSolo('a', 'Product A', '150.00'),
      costedSolo('b', 'Product B', '90.00'),
    ]);

    await user.click(
      within(rowOf('STK-A')).getByRole('button', { name: editButtonName('Product A') }),
    );
    const input = within(rowOf('STK-A')).getByRole('textbox', {
      name: tCostCell('purchaseInput'),
    });
    await user.clear(input);
    await user.type(input, '175');

    // The same ids come back with another total on the other row.
    rerender(
      tableTree([costedSolo('a', 'Product A', '150.00'), costedSolo('b', 'Product B', '95.00')]),
    );

    expect(
      within(rowOf('STK-A')).getByRole('textbox', { name: tCostCell('purchaseInput') }),
    ).toHaveValue('175');
    expect(
      within(rowOf('STK-B')).getByRole('button', { name: editButtonName('Product B') }),
    ).toHaveTextContent(formatCurrency('95.00'));
  });

  it('Enter and Escape typed in the cell field reach the cell', async () => {
    const puts: unknown[] = [];
    server.use(
      http.put(QUICK_COSTS_URL, async ({ request }) => {
        puts.push(await request.json());
        return HttpResponse.json({ changedVariantCount: 1, bufferEntriesPromoted: 0 });
      }),
    );
    const { user } = renderTable([costedSolo('solo', 'Solo Shirt', '150.00')]);
    const editButton = (): HTMLElement =>
      screen.getByRole('button', { name: editButtonName('Solo Shirt') });
    const field = (): HTMLElement =>
      screen.getByRole('textbox', { name: tCostCell('purchaseInput') });

    await user.click(editButton());
    await user.clear(field());
    await user.type(field(), '175{Escape}');
    expect(screen.queryByRole('textbox', { name: tCostCell('purchaseInput') })).toBeNull();
    expect(puts).toHaveLength(0);

    await user.click(editButton());
    await user.clear(field());
    await user.type(field(), '175{Enter}');
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({
      target: { kind: 'VARIANTS', variantIds: ['v-solo'] },
      amountGross: '175.00',
      detachPurchaseProfiles: false,
    });
  });

  it('a viewer gets the cost as text, a details button on a costed row and no write button', () => {
    renderTable(
      [
        costedSolo('solo', 'Solo Shirt', '150.00'),
        makeProduct({
          id: 'p-bare',
          title: 'Bare Shirt',
          variantCount: 1,
          variants: [makeVariant({ id: 'v-bare', stockCode: 'STK-BARE' })],
        }),
      ],
      'VIEWER',
    );

    for (const product of ['Solo Shirt', 'Bare Shirt']) {
      expect(screen.queryByRole('button', { name: editButtonName(product) })).toBeNull();
      expect(screen.queryByRole('button', { name: addCostButtonName(product) })).toBeNull();
    }
    // The costed row opens the read-only breakdown; the missing row has no button.
    expect(
      within(rowOf('STK-SOLO')).getByRole('button', { name: detailsButtonName('Solo Shirt') }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: detailsButtonName('Bare Shirt') })).toBeNull();
    expect(rowOf('STK-SOLO')).toHaveTextContent(formatCurrency('150.00'));
    expect(rowOf('STK-BARE')).toHaveTextContent(tCostCell('missingReadOnly'));
  });
});

describe('ProductsTable store switch', () => {
  it('saves desi to the new store after a store switch re-renders the table', async () => {
    const nextStoreId = '00000000-0000-0000-0000-000000000003';
    const desiMessages = trMessages.products.desiCell;
    const requestedStoreIds: string[] = [];
    server.use(
      http.patch(
        'http://localhost:3001/v1/organizations/:orgId/stores/:storeId/products/variants/:variantId/dimensional-weight',
        ({ params }) => {
          requestedStoreIds.push(String(params['storeId']));
          return HttpResponse.json({
            id: 'v-desi',
            dimensionalWeight: '2',
            syncedDimensionalWeight: '0',
            isDimensionalWeightOverridden: true,
            isDimensionalWeightMissing: false,
          });
        },
      ),
    );
    const data = [
      makeProduct({
        id: 'p-desi',
        variantCount: 1,
        variants: [makeVariant({ id: 'v-desi', stockCode: 'STK-DESI', ...MISSING_DESI_FIELDS })],
      }),
    ];

    // Rendered with the full tr.json catalog from the shared render helper.
    const { rerender, user } = render(
      <TestScope>
        <ProductsTable {...baseProps} data={data} />
      </TestScope>,
    );
    // A store switch runs router.refresh(): the page re-renders this table with
    // the new storeId instead of remounting it.
    rerender(
      <TestScope>
        <ProductsTable {...baseProps} storeId={nextStoreId} data={data} />
      </TestScope>,
    );

    await user.click(screen.getByRole('button', { name: desiMessages.addDesi }));
    await user.type(screen.getByLabelText(desiMessages.popover.title), '2');
    await user.click(screen.getByRole('button', { name: desiMessages.popover.save }));

    await waitFor(() => expect(requestedStoreIds).toEqual([nextStoreId]));
  });
});

// Decision K2: a selection is valid only on the visible page; a new list query clears it.
describe('ProductsTable selection', () => {
  const tTable = createTranslator({
    locale: 'tr',
    messages: trMessages,
    namespace: 'common.dataTable',
  });
  /** The sr-only live region text DataTable announces for a selection of `count` rows. */
  const selectedText = (count: number): string => tTable('selection.selectedCount', { count });
  // Every row checkbox shares one label.
  const rowCheckboxes = (): HTMLElement[] =>
    screen.getAllByRole('checkbox', { name: trMessages.products.a11y.selectRow });

  function soloProduct(id: string): ProductWithVariants {
    return makeProduct({
      id: `p-${id}`,
      title: `Product ${id}`,
      variantCount: 1,
      variants: [makeVariant({ id: `v-${id}`, stockCode: `STK-${id.toUpperCase()}` })],
    });
  }

  // Rendered with the full tr.json catalog from the shared render helper.
  function selectionTree(data: ProductWithVariants[], rowSetKey: string): React.ReactElement {
    return (
      <TestScope>
        <ProductsTable {...baseProps} rowSetKey={rowSetKey} data={data} />
      </TestScope>
    );
  }

  it('announces one selected row for a selected product with three variants', async () => {
    const product = makeProduct({
      id: 'p-multi',
      title: 'Multi Product',
      variantCount: 3,
      variants: [
        makeVariant({ id: 'v-s', size: 'S', stockCode: 'STK-S' }),
        makeVariant({ id: 'v-m', size: 'M', stockCode: 'STK-M' }),
        makeVariant({ id: 'v-l', size: 'L', stockCode: 'STK-L' }),
      ],
    });
    const { user } = render(selectionTree([product], 'list-query-a'));

    const [checkbox] = rowCheckboxes();
    if (checkbox === undefined) throw new Error('No row checkbox rendered');
    await user.click(checkbox);

    expect(screen.getByText(selectedText(1))).toBeInTheDocument();
    expect(screen.queryByText(selectedText(4))).not.toBeInTheDocument();
  });

  it('clears the selection when the list query changes', async () => {
    const data = [soloProduct('a'), soloProduct('b')];
    const { user, rerender } = render(selectionTree(data, 'list-query-a'));

    const [first] = rowCheckboxes();
    if (first === undefined) throw new Error('No row checkbox rendered');
    await user.click(first);
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    // A new search, filter, tab, sort, page or store: same rows here, another query.
    rerender(selectionTree(data, 'list-query-b'));

    expect(rowCheckboxes()[0]).not.toBeChecked();
    expect(screen.queryByText(selectedText(1))).not.toBeInTheDocument();
  });

  it('keeps the selection when the same list query refetches', async () => {
    const data = [soloProduct('a'), soloProduct('b')];
    const { user, rerender } = render(selectionTree(data, 'list-query-a'));

    const [first] = rowCheckboxes();
    if (first === undefined) throw new Error('No row checkbox rendered');
    await user.click(first);
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    // A refetch: a fresh array of the same rows, under the same key.
    rerender(selectionTree([...data], 'list-query-a'));

    expect(rowCheckboxes()[0]).toBeChecked();
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();
  });
});

// Decision K3: a viewer sees no write control. Every bulk action writes, so a viewer gets no
// row selection at all.
describe('ProductsTable viewer', () => {
  function soloProduct(id: string): ProductWithVariants {
    return makeProduct({
      id: `p-${id}`,
      title: `Product ${id}`,
      variantCount: 1,
      variants: [makeVariant({ id: `v-${id}`, stockCode: `STK-${id.toUpperCase()}` })],
    });
  }

  it('a viewer gets no selection checkboxes', () => {
    // Rendered with the full tr.json catalog from the shared render helper.
    render(
      <TestScope role="VIEWER">
        <ProductsTable {...baseProps} data={[soloProduct('a'), soloProduct('b')]} />
      </TestScope>,
    );

    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByRole('checkbox', { name: trMessages.products.a11y.selectAll })).toBeNull();
  });

  it('a member still gets the selection checkboxes', () => {
    render(
      <TestScope role="MEMBER">
        <ProductsTable {...baseProps} data={[soloProduct('a'), soloProduct('b')]} />
      </TestScope>,
    );

    expect(
      screen.getByRole('checkbox', { name: trMessages.products.a11y.selectAll }),
    ).toBeInTheDocument();
  });

  it('a viewer gets desi as text and no desi button', async () => {
    const desiCell = trMessages.products.desiCell;
    const rowOf = (text: string): HTMLElement => {
      const row = screen.getByText(text).closest('tr');
      if (row === null) throw new Error(`No table row renders ${text}`);
      return row;
    };
    const known = makeProduct({
      id: 'p-k',
      title: 'Known Desi',
      variantCount: 1,
      variants: [
        makeVariant({
          id: 'v-k',
          stockCode: 'STK-K',
          dimensionalWeight: '1.50',
          syncedDimensionalWeight: '1.50',
        }),
      ],
    });
    const missing = makeProduct({
      id: 'p-m',
      title: 'Missing Desi',
      variantCount: 1,
      variants: [makeVariant({ id: 'v-m', stockCode: 'STK-M', ...MISSING_DESI_FIELDS })],
    });
    const allMissing = makeProduct({
      id: 'p-am',
      title: 'All Missing Desi',
      variantCount: 2,
      variants: [
        makeVariant({ id: 'v-am1', size: 'S', stockCode: 'STK-AM1', ...MISSING_DESI_FIELDS }),
        makeVariant({ id: 'v-am2', size: 'M', stockCode: 'STK-AM2', ...MISSING_DESI_FIELDS }),
      ],
    });
    const { user } = render(
      <TestScope role="VIEWER">
        <ProductsTable {...baseProps} data={[known, missing, allMissing]} />
      </TestScope>,
    );

    expect(screen.queryAllByRole('button', { name: desiCell.addDesi })).toHaveLength(0);
    expect(rowOf('STK-K')).toHaveTextContent('1,5');
    expect(within(rowOf('STK-K')).queryByRole('button', { name: '1,5' })).toBeNull();
    expect(rowOf('STK-M')).toHaveTextContent(desiCell.missingReadOnly);
    expect(rowOf('All Missing Desi')).toHaveTextContent(desiCell.missingReadOnly);

    // The expanded variant sub-rows render their desi through their own call site.
    await user.click(screen.getByRole('button', { name: trMessages.products.a11y.expandRow }));

    expect(rowOf('STK-AM1')).toHaveTextContent(desiCell.missingReadOnly);
    expect(rowOf('STK-AM2')).toHaveTextContent(desiCell.missingReadOnly);
    expect(screen.queryAllByRole('button', { name: desiCell.addDesi })).toHaveLength(0);
  });
});
