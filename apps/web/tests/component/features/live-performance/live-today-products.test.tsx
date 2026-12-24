import { NuqsTestHarness } from '../../../helpers/nuqs';
import { createTranslator } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `CurrentScopeProvider` (mounted through `TestScope`) imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

import { formatCurrency } from '@pazarsync/utils';
import type { QueryClient } from '@tanstack/react-query';

import { CostChargeBasis, CostProfileType } from '@/features/costs/types/cost-profile.types';
import type { TodayProductRow } from '@/features/live-performance/api/get-live-today-products.api';
import { LiveTodayProducts } from '@/features/live-performance/components/live-today-products';
import { liveKeys } from '@/features/live-performance/query-keys';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile, makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import {
  act,
  createTestQueryClient,
  render,
  screen,
  waitFor,
  within,
} from '../../../helpers/render';
import { server, http, HttpResponse } from '../../../helpers/msw';
import { spyOnScrollIntoView } from '../../../helpers/scroll-into-view';

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-000000000002';
const API = 'http://localhost:3001/v1';
const URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-products`;
const MISSING_DESI_PATCH_URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/products/variants/v-mid/dimensional-weight`;

// One store profile the cost popover can attach (mirrors cost-cell-popover.test.tsx).
const PACKAGING_PROFILE = makeCostProfile({
  id: 'profile-uuid-002',
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Paketleme',
  type: CostProfileType.OTHER,
  amountGross: '10.00',
  vatRate: 18,
});

const desiPopover = trMessages.products.desiCell.popover;

// Turkish copy comes from the catalog so the new tests stay ASCII.
const tToday = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'livePerformance.todayProducts',
});
const tCostCell = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell',
});
const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});
const tConflict = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickConflict',
});
const tDetach = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.detachConfirm',
});
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCopy = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common.copy' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

// The identifier copy buttons of the product cell read data; they are the only
// buttons a member who cannot write may still see in a row.
const READ_ONLY_ROW_BUTTONS = [
  tCopy('copy', { label: tToday('stockCodeLabel') }),
  tCopy('copy', { label: tToday('barcodeLabel') }),
];

const IMPACT_URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;
const PACKAGING_PROFILE_URL = `${API}/organizations/${ORG_ID}/cost-profiles/${PACKAGING_PROFILE.id}`;
const QUICK_COSTS_URL = `${API}/organizations/${ORG_ID}/quick-costs`;

// The purchase profile a profile-linked row takes its cost from (the 409 names it).
const PURCHASE_PROFILE = makeCostProfile({
  id: 'profile-uuid-001',
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Purchase Profile',
  amountGross: '12.00',
  vatRate: 20,
});
const PURCHASE_PROFILE_URL = `${API}/organizations/${ORG_ID}/cost-profiles/${PURCHASE_PROFILE.id}`;

// Desi fixtures (the backend owns the missing flag; the web never derives it):
//   v-top  -> marketplace desi 2.5 (shown as "2,5")
//   v-mid  -> missing desi ("Desi gir" action)
//   v-low1 -> digital product without desi (not missing, shown as a dash)
//   v-low2 -> seller desi of 0 (a real desi, shown as "0")
const response = {
  data: [
    {
      variantId: 'v-top',
      barcode: '8690000000001',
      stockCode: 'STK-TOP',
      productName: 'En Çok Satan',
      thumbUrl: null,
      orderCount: 9,
      unitsSold: 14,
      revenue: '3600.00',
      costStatus: 'costed',
      currentCostTry: '42.00',
      profileCount: 1,
      sharedProfileCount: 1,
      quickAmount: null,
      unresolved: false,
      vendorMissing: false,
      dimensionalWeight: '2.5',
      syncedDimensionalWeight: '2.5',
      isDimensionalWeightOverridden: false,
      isDimensionalWeightMissing: false,
    },
    {
      variantId: 'v-mid',
      barcode: '8690000000002',
      stockCode: 'STK-MID',
      productName: 'Orta Ürün',
      thumbUrl: null,
      orderCount: 3,
      unitsSold: 5,
      revenue: '900.00',
      costStatus: 'missing',
      currentCostTry: null,
      profileCount: 0,
      sharedProfileCount: 0,
      quickAmount: null,
      unresolved: false,
      vendorMissing: false,
      dimensionalWeight: null,
      syncedDimensionalWeight: null,
      isDimensionalWeightOverridden: false,
      isDimensionalWeightMissing: true,
    },
    {
      variantId: 'v-low1',
      barcode: '8690000000003',
      stockCode: 'STK-LOW1',
      productName: 'Düşük Ürün',
      thumbUrl: null,
      orderCount: 2,
      unitsSold: 3,
      revenue: '300.00',
      costStatus: 'missing',
      currentCostTry: null,
      profileCount: 0,
      sharedProfileCount: 0,
      quickAmount: null,
      unresolved: false,
      vendorMissing: false,
      dimensionalWeight: null,
      syncedDimensionalWeight: null,
      isDimensionalWeightOverridden: false,
      isDimensionalWeightMissing: false,
    },
    {
      variantId: 'v-low2',
      barcode: '8690000000005',
      stockCode: 'STK-LOW2',
      productName: 'En Düşük Ürün',
      thumbUrl: null,
      orderCount: 1,
      unitsSold: 2,
      revenue: '200.00',
      costStatus: 'costed',
      currentCostTry: '12.00',
      profileCount: 1,
      sharedProfileCount: 1,
      quickAmount: null,
      unresolved: false,
      vendorMissing: false,
      dimensionalWeight: '0',
      syncedDimensionalWeight: null,
      isDimensionalWeightOverridden: true,
      isDimensionalWeightMissing: false,
    },
  ] satisfies TodayProductRow[],
};

// Every render mounts the real scope provider; the role drives the table's write gating.
// Pass a QueryClient when the test drives a refetch itself.
function renderTable(
  role: NonNullable<TestScopeProps['role']> = 'OWNER',
  queryClient?: QueryClient,
) {
  return render(
    <TestScope role={role} orgId={ORG_ID} storeId={STORE_ID}>
      <NuqsTestHarness>
        <LiveTodayProducts orgId={ORG_ID} storeId={STORE_ID} />
      </NuqsTestHarness>
    </TestScope>,
    { queryClient },
  );
}

async function findRow(text: string): Promise<HTMLElement> {
  const row = (await screen.findAllByText(text))[0]?.closest('tr');
  if (!(row instanceof HTMLElement)) throw new Error(`row "${text}" not found`);
  return row;
}

// The body cell of `row` under the column whose (non-sortable) header reads `header`.
function cellUnder(row: HTMLElement, header: string): HTMLElement {
  const index = screen
    .getAllByRole('columnheader')
    .findIndex((th) => th.textContent?.trim() === header);
  const cell = within(row).getAllByRole('cell')[index];
  if (index === -1 || !(cell instanceof HTMLElement)) {
    throw new Error(`no "${header}" cell in the row`);
  }
  return cell;
}

// The costed top seller (v-top) carries the packaging profile. Serves its
// popover (attached and store profiles), counts the today-products reads, and
// keeps the PATCH bodies and the detach count.
function serveCostedRowPopover(): {
  getCalls: () => number;
  patchBodies: unknown[];
  detachCalls: () => number;
} {
  let getCalls = 0;
  let detachCalls = 0;
  const patchBodies: unknown[] = [];
  server.use(
    http.get(URL, () => {
      getCalls += 1;
      return HttpResponse.json(response);
    }),
    http.get(`${API}/organizations/${ORG_ID}/variants/v-top/cost-profiles`, () =>
      HttpResponse.json(
        makeVariantCostProfilesResponse({ data: [PACKAGING_PROFILE], currentCostTry: '10.00' }),
      ),
    ),
    http.get(`${API}/organizations/${ORG_ID}/cost-profiles`, () =>
      HttpResponse.json({ data: [PACKAGING_PROFILE], meta: { nextCursor: null, hasMore: false } }),
    ),
    http.patch(PACKAGING_PROFILE_URL, async ({ request }) => {
      const body: unknown = await request.json();
      patchBodies.push(body);
      return HttpResponse.json({ ...PACKAGING_PROFILE, amountGross: '12.50' });
    }),
    http.post(`${API}/organizations/${ORG_ID}/cost-profile-attachments/detach`, () => {
      detachCalls += 1;
      return HttpResponse.json({ detached: 1, changedVariantCount: 1 });
    }),
  );
  return { getCalls: () => getCalls, patchBodies, detachCalls: () => detachCalls };
}

// The product (identity) cell of `row`, found through the barcode it shows.
function productCellOf(row: HTMLElement, barcode: string): HTMLElement {
  const cell = within(row).getAllByText(barcode)[0]?.closest('td');
  if (!(cell instanceof HTMLElement)) throw new Error(`no product cell for "${barcode}"`);
  return cell;
}

// A viewport below the 768px breakpoint of useIsMobile.
const PHONE_WIDTH = 375;

function stubPhoneViewport(): void {
  vi.stubGlobal('innerWidth', PHONE_WIDTH);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: true,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  }));
}

// The fixture row of `variantId`, so a test reads names from the fixture and never types them.
function fixtureRow(variantId: string): TodayProductRow {
  const row = response.data.find((candidate) => candidate.variantId === variantId);
  if (row === undefined) throw new Error(`fixture has no ${variantId}`);
  return row;
}

function productLabelOf(variantId: string): string {
  const row = fixtureRow(variantId);
  return row.productName ?? row.barcode;
}

// The cost cell's amount button on a costed row: a click opens the in-row purchase cost field.
const editName = (variantId: string): string =>
  tCostCell('editAria', { product: productLabelOf(variantId) });
// The same button on a cost-missing row, named by its visible add-cost label first.
const addCostName = (variantId: string): string =>
  tCostCell('addCostAria', { product: productLabelOf(variantId) });
// The cost cell's details button: a click opens the cost popover.
const detailsName = (variantId: string): string =>
  tCostCell('detailsAria', { product: productLabelOf(variantId) });

// The whole fixture with one row replaced by `overrides` (same variant id).
function withRow(
  variantId: string,
  overrides: Partial<TodayProductRow>,
): { data: TodayProductRow[] } {
  return {
    data: response.data.map((row) =>
      row.variantId === variantId ? { ...row, ...overrides } : row,
    ),
  };
}

interface QuickReply {
  status: number;
  body: Record<string, unknown>;
}

const QUICK_SAVED: QuickReply = {
  status: 200,
  body: { changedVariantCount: 1, bufferEntriesPromoted: 0 },
};
const QUICK_CONFLICT: QuickReply = {
  status: 409,
  body: {
    ...problemApiError(409, 'QUICK_COST_PURCHASE_PROFILE_CONFLICT', {
      profileIds: [PURCHASE_PROFILE.id],
      allLinksSingleQuantity: true,
    }).problem,
  },
};

// Serves the today-products list (a counted GET answering `list()`), the quick-cost
// write (`reply` every time) and the conflict dialog's profile and preview reads.
// Records every PUT body.
function serveQuickCost(options: {
  list?: () => { data: TodayProductRow[] };
  reply?: QuickReply;
}): { getCalls: () => number; puts: unknown[] } {
  let getCalls = 0;
  const puts: unknown[] = [];
  const reply = options.reply ?? QUICK_SAVED;
  server.use(
    http.get(URL, () => {
      getCalls += 1;
      return HttpResponse.json(options.list?.() ?? response);
    }),
    http.put(QUICK_COSTS_URL, async ({ request }) => {
      puts.push(await request.json());
      return HttpResponse.json(reply.body, { status: reply.status });
    }),
    http.get(PURCHASE_PROFILE_URL, () => HttpResponse.json(PURCHASE_PROFILE)),
    http.post(IMPACT_URL, () =>
      HttpResponse.json({
        businessDate: '2026-01-01',
        changedOrderCount: 2,
        uncalculableOrderCount: 0,
        recalculatedOrderCount: 2,
        linkedProductCount: 1,
        linkedVariantCount: 1,
        linkedNotOnSaleVariantCount: 0,
        otherProductCount: 0,
        sharedAcrossProducts: false,
        otherProducts: [],
      }),
    ),
  );
  return { getCalls: () => getCalls, puts };
}

// The PUT body of a single-row entry: no vatRate, so the server applies the default.
function singleRowPut(variantId: string, amountGross: string): Record<string, unknown> {
  return {
    target: { kind: 'VARIANTS', variantIds: [variantId] },
    amountGross,
    detachPurchaseProfiles: false,
  };
}

describe('LiveTodayProducts', () => {
  it('renders one row per product with a podium medal on the top seller, copyable identifiers, costed current cost and a cost-missing CTA', async () => {
    server.use(http.get(URL, () => HttpResponse.json(response)));

    render(
      <TestScope orgId={ORG_ID} storeId={STORE_ID}>
        <NuqsTestHarness>
          <LiveTodayProducts orgId={ORG_ID} storeId={STORE_ID} />
        </NuqsTestHarness>
      </TestScope>,
    );

    await waitFor(() => expect(screen.getByText('En Çok Satan')).toBeInTheDocument());
    // Top seller (highest units) gets rank 1 — the medal exposes its rank to AT.
    expect(screen.getByText('1. sıra')).toBeInTheDocument();
    // Identity cell exposes both copyable identifiers (CopyableValue → button).
    // Every product row renders its own pair, so scope to the top seller's row.
    const topRow = screen.getByText('En Çok Satan').closest('tr');
    if (!(topRow instanceof HTMLElement)) throw new Error('top seller row not found');
    expect(within(topRow).getByRole('button', { name: 'Stok Kodu kopyala' })).toBeInTheDocument();
    expect(within(topRow).getByRole('button', { name: 'Barkod kopyala' })).toBeInTheDocument();
    // Cost-missing products surface the inline add-cost action (two missing rows in the fixture).
    const addCostButtons = screen
      .getAllByRole('button')
      .filter((button) => button.textContent === tCostCell('addCost'));
    expect(addCostButtons).toHaveLength(2);
    // Rank 4+ rows show a plain number, not a medal (no rankLabel sr-only text).
    // Scope to the 4th seller's row — the FilterTabs "Tümü" count badge also reads 4.
    const rank4Row = screen.getByText('En Düşük Ürün').closest('tr');
    if (!(rank4Row instanceof HTMLElement)) throw new Error('rank-4 row not found');
    expect(within(rank4Row).getByText('4')).toBeInTheDocument();
    expect(within(rank4Row).queryByText('4. sıra')).toBeNull();
  });

  it("shows the backend's current cost on a costed row", async () => {
    server.use(http.get(URL, () => HttpResponse.json(response)));
    renderTable();

    // v-top is costed; its barcode keeps the lookup ASCII.
    const topRow = await findRow('8690000000001');
    const costCell = cellUnder(topRow, trMessages.livePerformance.todayProducts.columns.cost);
    expect(within(costCell).getByText(/42,00/)).toBeInTheDocument();
    // For a member who can write the amount is the in-row entry button (named by
    // the edit label), next to the details button that opens the cost popover.
    expect(within(costCell).getAllByRole('button')).toHaveLength(2);
    expect(within(costCell).getByRole('button', { name: editName('v-top') })).toHaveTextContent(
      /42,00/,
    );
    expect(within(costCell).getByRole('button', { name: detailsName('v-top') })).toBeVisible();
  });

  it('a costed row opens the cost popover from its details button', async () => {
    serveCostedRowPopover();
    const { user } = renderTable();

    const topRow = await findRow('8690000000001');
    await user.click(within(topRow).getByRole('button', { name: detailsName('v-top') }));

    // The attached profile row of the popover, with its edit and remove actions.
    expect(
      await screen.findByRole('button', {
        name: tPopover('editAmountLabel', { name: PACKAGING_PROFILE.name }),
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', {
        name: tPopover('removeLabel', { name: PACKAGING_PROFILE.name }),
      }),
    ).toBeInTheDocument();
  });

  it('editing a profile amount in the live cell popover refreshes the live data', async () => {
    const { getCalls, patchBodies } = serveCostedRowPopover();
    const { user } = renderTable();

    const topRow = await findRow('8690000000001');
    const readsBeforeSave = getCalls();
    await user.click(within(topRow).getByRole('button', { name: detailsName('v-top') }));
    await user.click(
      await screen.findByRole('button', {
        name: tPopover('editAmountLabel', { name: PACKAGING_PROFILE.name }),
      }),
    );
    const input = screen.getByLabelText(tPopover('amountInputLabel'));
    await user.clear(input);
    await user.type(input, '12,50{Enter}');

    await waitFor(() => expect(patchBodies).toHaveLength(1));
    // Only the amount: the PATCH schema no longer defaults an omitted vatRate.
    expect(patchBodies[0]).toEqual({ amountGross: '12.50' });
    await waitFor(() => expect(getCalls()).toBeGreaterThan(readsBeforeSave));
  });

  it('detaching the last cost from the live cell asks first', async () => {
    const { detachCalls } = serveCostedRowPopover();
    // Removing the only cost leaves one of today's orders without one.
    server.use(
      http.post(IMPACT_URL, () =>
        HttpResponse.json({
          businessDate: '2026-01-01',
          changedOrderCount: 1,
          uncalculableOrderCount: 1,
          recalculatedOrderCount: 0,
          linkedProductCount: 0,
          linkedVariantCount: 1,
          linkedNotOnSaleVariantCount: 0,
          otherProductCount: 0,
          sharedAcrossProducts: false,
          otherProducts: [],
        }),
      ),
    );
    const { user } = renderTable();

    const topRow = await findRow('8690000000001');
    await user.click(within(topRow).getByRole('button', { name: detailsName('v-top') }));
    await user.click(
      await screen.findByRole('button', {
        name: tPopover('removeLabel', { name: PACKAGING_PROFILE.name }),
      }),
    );

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tDetach('title'))).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('uncalculableCost', { count: 1 }))).toBeInTheDocument();
    expect(detachCalls()).toBe(0);
  });

  it('a VIEWER sees cost and desi as text, no write button, and a details button on a costed row', async () => {
    server.use(http.get(URL, () => HttpResponse.json(response)));
    renderTable('VIEWER');

    // v-top: costed; v-mid: cost and desi missing; v-low1: cost missing.
    const costedRow = await findRow('8690000000001');
    const missingRow = await findRow('8690000000002');
    const costMissingRow = await findRow('8690000000003');
    const buttonNames = (row: HTMLElement): (string | null)[] =>
      within(row)
        .queryAllByRole('button')
        .map((button) => button.getAttribute('aria-label'));
    // No cost or desi write control: the identifier copy buttons, and on the costed row the
    // details button that opens the read-only cost breakdown.
    expect(buttonNames(costedRow)).toEqual([...READ_ONLY_ROW_BUTTONS, detailsName('v-top')]);
    for (const row of [missingRow, costMissingRow]) {
      expect(buttonNames(row)).toEqual(READ_ONLY_ROW_BUTTONS);
    }

    const costColumn = trMessages.livePerformance.todayProducts.columns.cost;
    const desiColumn = trMessages.livePerformance.todayProducts.columns.desi;
    expect(within(cellUnder(costedRow, costColumn)).getByText(/42,00/)).toBeInTheDocument();
    expect(
      within(cellUnder(missingRow, costColumn)).getByText(tCostCell('missingReadOnly')),
    ).toBeInTheDocument();
    expect(
      within(cellUnder(costMissingRow, costColumn)).getByText(tCostCell('missingReadOnly')),
    ).toBeInTheDocument();
    expect(
      within(cellUnder(missingRow, desiColumn)).getByText(tToday('desiMissingReadOnly')),
    ).toBeInTheDocument();
  });

  it('shows no stock code copy button when the stock code is an empty string', async () => {
    // Trendyol sync stores a variant without a stock code as '' (not null).
    const [top, ...rest] = response.data;
    if (top === undefined) throw new Error('fixture has no top seller');
    server.use(
      http.get(URL, () => HttpResponse.json({ data: [{ ...top, stockCode: '' }, ...rest] })),
    );
    renderTable();

    const topRow = await findRow('En Çok Satan');
    expect(within(topRow).queryByRole('button', { name: 'Stok Kodu kopyala' })).toBeNull();
    expect(within(topRow).getByRole('button', { name: 'Barkod kopyala' })).toBeInTheDocument();
  });

  it('çözülemeyen satır barkod kimliği + rozetle görünür; attach CTA yerine nötr çizgi', async () => {
    const unresolvedResponse = {
      data: [
        ...response.data,
        {
          variantId: null,
          barcode: 'GHOST-1',
          stockCode: null,
          productName: null,
          thumbUrl: null,
          orderCount: 1,
          unitsSold: 1,
          revenue: '45.00',
          costStatus: 'missing',
          currentCostTry: null,
          profileCount: 0,
          sharedProfileCount: 0,
          quickAmount: null,
          unresolved: true,
          vendorMissing: false,
          dimensionalWeight: null,
          syncedDimensionalWeight: null,
          isDimensionalWeightOverridden: false,
          isDimensionalWeightMissing: false,
        } satisfies TodayProductRow,
      ],
    };
    server.use(http.get(URL, () => HttpResponse.json(unresolvedResponse)));

    render(
      <TestScope orgId={ORG_ID} storeId={STORE_ID}>
        <NuqsTestHarness>
          <LiveTodayProducts orgId={ORG_ID} storeId={STORE_ID} />
        </NuqsTestHarness>
      </TestScope>,
    );

    // Kimlik ham barkoda düşer + rozet — satır asla sessizce kaybolmaz
    // (görünürlük sözleşmesi, spec 2026-06-12 §7).
    await waitFor(() => expect(screen.getAllByText('GHOST-1').length).toBeGreaterThan(0));
    expect(screen.getByText('Eşleşme bekliyor')).toBeInTheDocument();
    const ghostRow = screen.getAllByText('GHOST-1')[0]?.closest('tr');
    if (!(ghostRow instanceof HTMLElement)) throw new Error('unresolved row not found');
    // Variant yok → maliyet bağlanamaz: CTA yerine nötr çizgi.
    expect(
      within(cellUnder(ghostRow, tToday('columns.cost'))).queryAllByRole('button'),
    ).toHaveLength(0);
    expect(within(cellUnder(ghostRow, 'Maliyet')).getByText('—')).toBeInTheDocument();
  });

  it('shows the desi value, a Desi gir action for a missing desi and a dash for an unresolved row', async () => {
    server.use(
      http.get(URL, () =>
        HttpResponse.json({
          data: [
            ...response.data,
            {
              variantId: null,
              barcode: 'GHOST-1',
              stockCode: null,
              productName: null,
              thumbUrl: null,
              orderCount: 1,
              unitsSold: 1,
              revenue: '45.00',
              costStatus: 'missing',
              currentCostTry: null,
              profileCount: 0,
              sharedProfileCount: 0,
              quickAmount: null,
              unresolved: true,
              vendorMissing: false,
              dimensionalWeight: null,
              syncedDimensionalWeight: null,
              isDimensionalWeightOverridden: false,
              isDimensionalWeightMissing: false,
            } satisfies TodayProductRow,
          ],
        }),
      ),
    );

    renderTable();

    const topRow = await findRow('En Çok Satan');
    expect(within(cellUnder(topRow, 'Desi')).getByText('2,5')).toBeInTheDocument();

    const midRow = await findRow('Orta Ürün');
    expect(
      within(cellUnder(midRow, 'Desi')).getByRole('button', { name: 'Desi gir' }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Desi gir' })).toHaveLength(1);

    // Digital product without desi: not missing, so a dash and no action.
    const digitalRow = await findRow('Düşük Ürün');
    expect(within(cellUnder(digitalRow, 'Desi')).getByText('—')).toBeInTheDocument();

    // Unresolved barcode: no variant to edit, so a dash in both columns, no action.
    const ghostRow = await findRow('GHOST-1');
    expect(within(cellUnder(ghostRow, 'Desi')).getByText('—')).toBeInTheDocument();
    expect(within(cellUnder(ghostRow, 'Maliyet')).getByText('—')).toBeInTheDocument();
    expect(within(ghostRow).queryByRole('button', { name: 'Desi gir' })).toBeNull();
  });

  it('shows a seller desi of 0 as 0, not as an action', async () => {
    server.use(http.get(URL, () => HttpResponse.json(response)));

    renderTable();

    const zeroRow = await findRow('En Düşük Ürün');
    const desiCell = cellUnder(zeroRow, 'Desi');
    expect(within(desiCell).getByText('0')).toBeInTheDocument();
    expect(within(desiCell).queryByRole('button')).toBeNull();
  });

  it('filters to missing-desi products on the Desi bekleyen tab', async () => {
    server.use(http.get(URL, () => HttpResponse.json(response)));

    const { user } = renderTable();

    await findRow('En Çok Satan');
    const desiTab = screen.getByRole('tab', { name: /Desi bekleyen/ });
    // Only v-mid is flagged missing: the digital row and the 0-desi row are not.
    expect(within(desiTab).getByText('1')).toBeInTheDocument();

    await user.click(desiTab);

    await waitFor(() => expect(screen.queryByText('En Çok Satan')).toBeNull());
    expect(screen.getByText('Orta Ürün')).toBeInTheDocument();
    expect(screen.queryByText('Düşük Ürün')).toBeNull();
    expect(screen.queryByText('En Düşük Ürün')).toBeNull();
  });

  it('refreshes the live data after a desi save', async () => {
    let getCalls = 0;
    server.use(
      http.get(URL, () => {
        getCalls += 1;
        return HttpResponse.json(response);
      }),
      http.patch(MISSING_DESI_PATCH_URL, () =>
        HttpResponse.json({
          id: 'v-mid',
          dimensionalWeight: '1.5',
          syncedDimensionalWeight: null,
          isDimensionalWeightOverridden: true,
          isDimensionalWeightMissing: false,
        }),
      ),
    );

    const { user } = renderTable();

    const midRow = await findRow('Orta Ürün');
    expect(getCalls).toBe(1);
    await user.click(within(midRow).getByRole('button', { name: 'Desi gir' }));
    await user.type(screen.getByLabelText(desiPopover.title), '1,5');
    await user.click(screen.getByRole('button', { name: desiPopover.save }));

    await waitFor(() => expect(getCalls).toBe(2));
  });

  it('refreshes the live data after a cost attach', async () => {
    let getCalls = 0;
    server.use(
      http.get(URL, () => {
        getCalls += 1;
        return HttpResponse.json(response);
      }),
      http.get(`${API}/organizations/${ORG_ID}/variants/v-mid/cost-profiles`, () =>
        HttpResponse.json(makeVariantCostProfilesResponse()),
      ),
      http.get(`${API}/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json({
          data: [PACKAGING_PROFILE],
          meta: { nextCursor: null, hasMore: false },
        }),
      ),
      http.post(`${API}/organizations/${ORG_ID}/cost-profile-attachments/attach`, () =>
        HttpResponse.json({ attached: 1, changedVariantCount: 1 }),
      ),
    );

    const { user } = renderTable();

    // v-mid is cost-missing; its barcode keeps the lookup ASCII.
    const midRow = await findRow('8690000000002');
    expect(getCalls).toBe(1);
    await user.click(within(midRow).getByRole('button', { name: detailsName('v-mid') }));
    await user.click(await screen.findByRole('option', { name: /Paketleme/ }));

    await waitFor(() => expect(getCalls).toBe(2));
  });

  it('keeps the cost and desi actions in their columns only on a wide screen', async () => {
    server.use(http.get(URL, () => HttpResponse.json(response)));
    renderTable();

    // v-mid: cost and desi missing.
    const midRow = await findRow('8690000000002');
    const productCell = productCellOf(midRow, '8690000000002');
    expect(within(productCell).queryByRole('button', { name: addCostName('v-mid') })).toBeNull();
    expect(within(productCell).queryByRole('button', { name: tToday('addDesiButton') })).toBeNull();
    expect(within(midRow).getAllByRole('button', { name: addCostName('v-mid') })).toHaveLength(1);
    expect(within(midRow).getAllByRole('button', { name: tToday('addDesiButton') })).toHaveLength(
      1,
    );

    // v-top: its known desi stays in the Desi column; the product cell repeats nothing.
    const topRow = await findRow('8690000000001');
    const topCell = productCellOf(topRow, '8690000000001');
    expect(within(topCell).queryByText(tToday('columns.desi'))).toBeNull();
    expect(within(topCell).queryByText('2,5')).toBeNull();
    expect(within(cellUnder(topRow, tToday('columns.desi'))).getByText('2,5')).toBeInTheDocument();
  });

  describe('in-row cost entry', () => {
    it('a missing row: the alert add-cost button opens the field; Enter saves without a VAT rate and reads the list again', async () => {
      const traffic = serveQuickCost({});
      const { user } = renderTable();

      const midRow = await findRow('8690000000002');
      const costCell = cellUnder(midRow, tToday('columns.cost'));
      const addCost = within(costCell).getByRole('button', { name: addCostName('v-mid') });
      // The alert tone: the add-cost label next to the warning icon.
      expect(addCost).toHaveTextContent(tCostCell('addCost'));
      expect(addCost.querySelector('.text-warning')).not.toBeNull();
      const readsBeforeSave = traffic.getCalls();

      await user.click(addCost);
      expect(
        within(costCell).getByRole('textbox', { name: tCostCell('purchaseInput') }),
      ).toHaveValue('');
      await user.keyboard('150{Enter}');

      await waitFor(() => expect(traffic.puts).toHaveLength(1));
      expect(traffic.puts[0]).toEqual(singleRowPut('v-mid', '150.00'));
      await waitFor(() => expect(traffic.getCalls()).toBeGreaterThan(readsBeforeSave));
    });

    it('a costed quick-only row edits its purchase cost in the cell', async () => {
      const traffic = serveQuickCost({
        list: () => withRow('v-top', { quickAmount: { amountGross: '42.00', vatRate: 20 } }),
      });
      const { user } = renderTable();

      const topRow = await findRow('8690000000001');
      await user.click(within(topRow).getByRole('button', { name: editName('v-top') }));
      // Seeded with the quick amount (two decimals) and selected, so the typed amount
      // replaces it.
      expect(within(topRow).getByRole('textbox', { name: tCostCell('purchaseInput') })).toHaveValue(
        '42,00',
      );
      await user.keyboard('45{Enter}');

      await waitFor(() => expect(traffic.puts).toHaveLength(1));
      expect(traffic.puts[0]).toEqual(singleRowPut('v-top', '45.00'));
    });

    it('a costed row whose cost comes from a profile edits in the cell; its 409 opens the conflict dialog', async () => {
      const traffic = serveQuickCost({ reply: QUICK_CONFLICT });
      const { user } = renderTable();

      // v-low2: costed through one profile, no quick amount.
      const row = await findRow('8690000000005');
      await user.click(within(row).getByRole('button', { name: editName('v-low2') }));
      expect(within(row).getByRole('textbox', { name: tCostCell('purchaseInput') })).toHaveValue(
        '',
      );
      await user.keyboard('15{Enter}');

      expect(
        await screen.findByRole('dialog', { name: tConflict('single.title', { count: 1 }) }),
      ).toBeVisible();
      expect(traffic.puts).toEqual([singleRowPut('v-low2', '15.00')]);
      // The field stays with the typed amount (hidden: the modal hides the table from the
      // accessibility tree), so a Cancel returns to it.
      expect(
        within(row).getByRole('textbox', { name: tCostCell('purchaseInput'), hidden: true }),
      ).toHaveValue('15');
    });

    it('a row that flips from missing to costed in a refetch keeps its open conflict dialog', async () => {
      let flipped = false;
      const traffic = serveQuickCost({
        reply: QUICK_CONFLICT,
        list: () =>
          flipped
            ? withRow('v-mid', {
                costStatus: 'costed',
                currentCostTry: '12.00',
                profileCount: 1,
                sharedProfileCount: 1,
              })
            : response,
      });
      const queryClient = createTestQueryClient();
      const { user } = renderTable('OWNER', queryClient);

      const midRow = await findRow('8690000000002');
      // Read before the modal opens: it hides the table from role queries.
      const costCell = cellUnder(midRow, tToday('columns.cost'));
      await user.click(within(costCell).getByRole('button', { name: addCostName('v-mid') }));
      await user.keyboard('15{Enter}');
      const dialog = await screen.findByRole('dialog', {
        name: tConflict('single.title', { count: 1 }),
      });

      flipped = true;
      const readsBeforeRefetch = traffic.getCalls();
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: liveKeys.all });
      });

      // The refetch landed; the cell is still editing under the dialog, with the typed amount.
      expect(traffic.getCalls()).toBeGreaterThan(readsBeforeRefetch);
      expect(
        within(costCell).getByRole('textbox', { name: tCostCell('purchaseInput'), hidden: true }),
      ).toHaveValue('15');
      expect(screen.getByRole('dialog', { name: tConflict('single.title', { count: 1 }) })).toBe(
        dialog,
      );

      // Cancel returns to the field; Escape there discards the draft and shows the row's
      // refetched face: costed now, with its amount.
      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() =>
        expect(
          within(costCell).getByRole('textbox', { name: tCostCell('purchaseInput') }),
        ).toHaveFocus(),
      );
      await user.keyboard('{Escape}');
      expect(within(costCell).getByRole('button', { name: editName('v-mid') })).toHaveTextContent(
        /12,00/,
      );
    });

    it('a costed row without a variant shows its amount as text and no button', async () => {
      server.use(
        http.get(URL, () =>
          HttpResponse.json({
            data: [
              {
                ...fixtureRow('v-top'),
                variantId: null,
                barcode: 'GHOST-2',
                productName: null,
                unresolved: true,
              },
            ],
          }),
        ),
      );
      renderTable();

      const ghostRow = await findRow('GHOST-2');
      const costCell = cellUnder(ghostRow, tToday('columns.cost'));
      expect(within(costCell).getByText(/42,00/)).toBeInTheDocument();
      expect(within(costCell).queryAllByRole('button')).toHaveLength(0);
    });

    it('opening the column field scrolls the controls inside the cost cell into view once', async () => {
      serveQuickCost({});
      const scroll = spyOnScrollIntoView();
      try {
        const { user } = renderTable();

        const midRow = await findRow('8690000000002');
        const costCell = cellUnder(midRow, tToday('columns.cost'));
        await user.click(within(costCell).getByRole('button', { name: addCostName('v-mid') }));

        expect(scroll.calls).toHaveLength(1);
        expect(scroll.calls[0]?.options).toEqual({ block: 'nearest', inline: 'nearest' });
        const target = scroll.targetAt(0);
        // Inside the cost cell, not the cell itself: only the cost controls scroll.
        expect(costCell).toContainElement(target);
        expect(target).not.toBe(costCell);
        expect(target).toContainElement(
          within(costCell).getByRole('textbox', { name: tCostCell('purchaseInput') }),
        );
      } finally {
        scroll.restore();
      }
    });
  });

  describe('on a phone', () => {
    beforeEach(() => stubPhoneViewport());
    afterEach(() => vi.unstubAllGlobals());

    it('shows the missing cost and desi actions inside the product cell', async () => {
      server.use(http.get(URL, () => HttpResponse.json(response)));
      renderTable();

      // v-mid: cost and desi missing, so both actions sit under the identity line.
      const midRow = await findRow('8690000000002');
      const productCell = productCellOf(midRow, '8690000000002');
      expect(
        await within(productCell).findByRole('button', { name: addCostName('v-mid') }),
      ).toHaveTextContent(tCostCell('addCost'));
      expect(
        within(productCell).getByRole('button', { name: tToday('addDesiButton') }),
      ).toBeInTheDocument();
      // The cost and desi columns are hidden on a phone (happy-dom loads no CSS, so the
      // marker is the proof), so the product cell holds the only visible copy.
      const phoneHiddenHeaders = screen
        .getAllByRole('columnheader')
        .filter((header) => header.hasAttribute('data-phone-hidden'))
        .map((header) => header.textContent?.trim());
      expect(phoneHiddenHeaders).toEqual([tToday('columns.cost'), tToday('columns.desi')]);
      expect(cellUnder(midRow, tToday('columns.cost'))).toHaveAttribute('data-phone-hidden');
      expect(cellUnder(midRow, tToday('columns.desi'))).toHaveAttribute('data-phone-hidden');

      // v-low1: only the cost is missing (a digital product's desi is not).
      const costOnlyRow = await findRow('8690000000003');
      const costOnlyCell = productCellOf(costOnlyRow, '8690000000003');
      expect(
        within(costOnlyCell).getByRole('button', { name: addCostName('v-low1') }),
      ).toHaveTextContent(tCostCell('addCost'));
      expect(
        within(costOnlyCell).queryByRole('button', { name: tToday('addDesiButton') }),
      ).toBeNull();

      // v-top: costed with a known desi. The cost control still shows inline (its amount as
      // the entry button, so a cost typed or a first profile attached on a phone keeps its
      // field, popover and dialogs); no add-cost label and no desi action (its known desi is
      // text, covered by the next test).
      const topRow = await findRow('8690000000001');
      const topCell = productCellOf(topRow, '8690000000001');
      expect(within(topCell).getByRole('button', { name: editName('v-top') })).toHaveTextContent(
        /42,00/,
      );
      expect(within(topCell).queryByText(tCostCell('addCost'))).toBeNull();
      expect(within(topCell).queryByRole('button', { name: tToday('addDesiButton') })).toBeNull();
    });

    it('shows a known desi once in the product cell on a phone', async () => {
      server.use(
        http.get(URL, () =>
          HttpResponse.json({
            data: [
              ...response.data,
              // An unresolved barcode: no variant, so nothing to show under its identity line.
              {
                ...fixtureRow('v-low1'),
                variantId: null,
                barcode: 'GHOST-1',
                stockCode: null,
                productName: null,
                unitsSold: 1,
                unresolved: true,
              } satisfies TodayProductRow,
            ],
          }),
        ),
      );
      renderTable();

      const desiLabel = tToday('columns.desi');
      const addDesi = tToday('addDesiButton');

      // v-top: a known desi of 2.5 shows once, next to its label.
      const topRow = await findRow('8690000000001');
      const topCell = productCellOf(topRow, '8690000000001');
      expect(await within(topCell).findAllByText('2,5')).toHaveLength(1);
      expect(within(topCell).getAllByText(desiLabel)).toHaveLength(1);

      // v-low2: a seller desi of 0 is a known value, so text and no action.
      const zeroRow = await findRow('8690000000005');
      const zeroCell = productCellOf(zeroRow, '8690000000005');
      expect(within(zeroCell).getByText(desiLabel)).toBeInTheDocument();
      expect(within(zeroCell).getByText('0')).toBeInTheDocument();
      expect(within(zeroCell).queryByRole('button', { name: addDesi })).toBeNull();

      // v-low1: a digital product has no desi, so neither a value nor an action.
      const digitalRow = await findRow('8690000000003');
      const digitalCell = productCellOf(digitalRow, '8690000000003');
      expect(within(digitalCell).queryByText(desiLabel)).toBeNull();
      expect(within(digitalCell).queryByRole('button', { name: addDesi })).toBeNull();

      // v-mid: a missing desi shows its action and no value.
      const midRow = await findRow('8690000000002');
      const midCell = productCellOf(midRow, '8690000000002');
      expect(within(midCell).getByRole('button', { name: addDesi })).toBeInTheDocument();
      expect(within(midCell).queryByText(desiLabel)).toBeNull();

      // The unresolved row: no sub-line, only its barcode copy button.
      const ghostRow = await findRow('GHOST-1');
      const ghostCell = productCellOf(ghostRow, 'GHOST-1');
      expect(within(ghostCell).queryByText(tToday('columns.cost'))).toBeNull();
      expect(within(ghostCell).queryByText(desiLabel)).toBeNull();
      expect(
        within(ghostCell)
          .queryAllByRole('button')
          .map((button) => button.getAttribute('aria-label')),
      ).toEqual([tCopy('copy', { label: tToday('barcodeLabel') })]);
    });

    it('saves a desi from the product cell on a phone and reads the list again', async () => {
      let getCalls = 0;
      server.use(
        http.get(URL, () => {
          getCalls += 1;
          return HttpResponse.json(response);
        }),
        http.patch(MISSING_DESI_PATCH_URL, () =>
          HttpResponse.json({
            id: 'v-mid',
            dimensionalWeight: '1.5',
            syncedDimensionalWeight: null,
            isDimensionalWeightOverridden: true,
            isDimensionalWeightMissing: false,
          }),
        ),
      );

      const { user } = renderTable();

      const midRow = await findRow('8690000000002');
      expect(getCalls).toBe(1);
      // The desi column is hidden on a phone, so the product cell's action is the one a seller taps.
      expect(cellUnder(midRow, tToday('columns.desi'))).toHaveAttribute('data-phone-hidden');
      const productCell = productCellOf(midRow, '8690000000002');
      await user.click(
        await within(productCell).findByRole('button', { name: tToday('addDesiButton') }),
      );
      await user.type(screen.getByLabelText(desiPopover.title), '1,5');
      await user.click(screen.getByRole('button', { name: desiPopover.save }));

      await waitFor(() => expect(getCalls).toBe(2));
    });

    it('the inline cost control is the same entry and saves with its confirm button', async () => {
      const traffic = serveQuickCost({});
      const { user } = renderTable();

      const midRow = await findRow('8690000000002');
      const productCell = productCellOf(midRow, '8690000000002');
      await user.click(
        await within(productCell).findByRole('button', { name: addCostName('v-mid') }),
      );
      expect(
        within(productCell).getByRole('button', { name: detailsName('v-mid') }),
      ).toBeInTheDocument();
      await user.keyboard('150');
      // No Enter: the iOS decimal keypad has none, so the confirm button saves.
      await user.click(within(productCell).getByRole('button', { name: tCostCell('saveAria') }));

      await waitFor(() => expect(traffic.puts).toHaveLength(1));
      expect(traffic.puts[0]).toEqual(singleRowPut('v-mid', '150.00'));
    });

    it('opening the inline field scrolls its controls inside the product cell into view', async () => {
      serveQuickCost({});
      const scroll = spyOnScrollIntoView();
      try {
        const { user } = renderTable();

        const midRow = await findRow('8690000000002');
        const productCell = productCellOf(midRow, '8690000000002');
        await user.click(
          await within(productCell).findByRole('button', { name: addCostName('v-mid') }),
        );

        expect(scroll.calls).toEqual([
          expect.objectContaining({
            options: expect.objectContaining({ block: 'nearest', inline: 'nearest' }),
          }),
        ]);
        const target = scroll.targetAt(0);
        // Inside the product cell, not the cell itself: on a phone that cell is wider than
        // the screen, so only the cost controls scroll and the product identity stays out.
        expect(productCell).toContainElement(target);
        expect(target).not.toBe(productCell);
        expect(within(target).queryAllByText('8690000000002')).toHaveLength(0);
        expect(target).toContainElement(
          within(productCell).getByRole('button', { name: tCostCell('saveAria') }),
        );
        expect(target).toContainElement(
          within(productCell).getByRole('button', { name: detailsName('v-mid') }),
        );
      } finally {
        scroll.restore();
      }
    });

    it('opens the cost popover from the inline cost action', async () => {
      server.use(
        http.get(URL, () => HttpResponse.json(response)),
        http.get(`${API}/organizations/${ORG_ID}/variants/v-mid/cost-profiles`, () =>
          HttpResponse.json(makeVariantCostProfilesResponse()),
        ),
        http.get(`${API}/organizations/${ORG_ID}/cost-profiles`, () =>
          HttpResponse.json({
            data: [PACKAGING_PROFILE],
            meta: { nextCursor: null, hasMore: false },
          }),
        ),
      );
      const { user } = renderTable();

      const midRow = await findRow('8690000000002');
      const productCell = productCellOf(midRow, '8690000000002');
      await user.click(
        await within(productCell).findByRole('button', { name: detailsName('v-mid') }),
      );

      // The same popover the column action opens: the store profile to attach.
      expect(
        await screen.findByRole('option', { name: new RegExp(PACKAGING_PROFILE.name) }),
      ).toBeInTheDocument();
    });

    it('shows a VIEWER the missing inputs as text in the product cell, with no button', async () => {
      server.use(http.get(URL, () => HttpResponse.json(response)));
      renderTable('VIEWER');

      const midRow = await findRow('8690000000002');
      const productCell = productCellOf(midRow, '8690000000002');
      expect(
        await within(productCell).findByText(tCostCell('missingReadOnly')),
      ).toBeInTheDocument();
      expect(within(productCell).getByText(tToday('desiMissingReadOnly'))).toBeInTheDocument();
      const names = within(midRow)
        .queryAllByRole('button')
        .map((button) => button.getAttribute('aria-label'));
      expect(names).toEqual(READ_ONLY_ROW_BUTTONS);
    });

    it('shows a VIEWER the known desi as text in the product cell', async () => {
      server.use(http.get(URL, () => HttpResponse.json(response)));
      renderTable('VIEWER');

      // v-top: costed with a known desi. The desi is text next to its label.
      const topRow = await findRow('8690000000001');
      const topCell = productCellOf(topRow, '8690000000001');
      expect(await within(topCell).findByText('2,5')).toBeInTheDocument();
      expect(within(topCell).getByText(tToday('columns.desi'))).toBeInTheDocument();
      // Scoped to the product cell: the hidden cost column keeps its own details button
      // mounted. The cell has the copy buttons and the inline cost details button, no write.
      const names = within(topCell)
        .queryAllByRole('button')
        .map((button) => button.getAttribute('aria-label'));
      expect(names).toEqual([...READ_ONLY_ROW_BUTTONS, detailsName('v-top')]);

      // v-mid: a missing desi stays the muted read-only line.
      const midRow = await findRow('8690000000002');
      const midCell = productCellOf(midRow, '8690000000002');
      expect(within(midCell).getByText(tToday('desiMissingReadOnly'))).toBeInTheDocument();
    });

    it('shows a VIEWER the read-only cost breakdown from the inline details button of a costed row', async () => {
      server.use(
        http.get(URL, () => HttpResponse.json(response)),
        http.get(`${API}/organizations/${ORG_ID}/variants/v-top/cost-profiles`, () =>
          HttpResponse.json(
            makeVariantCostProfilesResponse({ data: [PACKAGING_PROFILE], currentCostTry: '42.00' }),
          ),
        ),
      );
      const { user } = renderTable('VIEWER');

      // v-top: costed. The inline cost shows as text with its details button, no write button.
      const topRow = await findRow('8690000000001');
      const topCell = productCellOf(topRow, '8690000000001');
      const details = await within(topCell).findByRole('button', { name: detailsName('v-top') });
      expect(within(topCell).queryByRole('button', { name: editName('v-top') })).toBeNull();

      await user.click(details);

      const panel = await screen.findByRole('dialog', { name: productLabelOf('v-top') });
      expect(await within(panel).findByText(PACKAGING_PROFILE.name)).toBeInTheDocument();
      expect(
        within(panel).getByRole('region', { name: tPopover('sections.extras') }),
      ).toBeInTheDocument();
      // Read only: no field, no select, no action.
      expect(within(panel).queryByRole('textbox')).toBeNull();
      expect(within(panel).queryByRole('combobox')).toBeNull();
      expect(within(panel).queryAllByRole('button')).toHaveLength(0);
    });

    it('keeps the unit total in the row and explains a per-order expense in its window', async () => {
      server.use(
        http.get(URL, () => HttpResponse.json(response)),
        http.get(`${API}/organizations/${ORG_ID}/variants/v-top/cost-profiles`, () =>
          HttpResponse.json(
            makeVariantCostProfilesResponse({
              data: [{ ...PACKAGING_PROFILE, chargeBasis: CostChargeBasis.PER_ORDER }],
              currentCostTry: '42.00',
              perOrderCostTry: '10.00',
            }),
          ),
        ),
      );
      const { user } = renderTable('VIEWER');

      const topRow = await findRow('8690000000001');
      const topCell = productCellOf(topRow, '8690000000001');
      await user.click(await within(topCell).findByRole('button', { name: detailsName('v-top') }));

      const unitTotal = await screen.findByRole('group', {
        name: tPopover('totalWithoutPerOrder'),
      });
      expect(await within(unitTotal).findByText(formatCurrency('42.00'))).toBeInTheDocument();
      const perOrder = screen.getByRole('group', { name: tPopover('perOrderTotal') });
      expect(within(perOrder).getByText(formatCurrency('10.00'))).toBeInTheDocument();
      expect(within(topCell).getByText(formatCurrency('42.00'))).toBeInTheDocument();
      expect(screen.queryByText(formatCurrency('52.00'))).toBeNull();
    });
  });

  it('filters to cost-missing products when the "Maliyet bekleyen" tab is selected', async () => {
    server.use(http.get(URL, () => HttpResponse.json(response)));

    const { user } = render(
      <TestScope orgId={ORG_ID} storeId={STORE_ID}>
        <NuqsTestHarness>
          <LiveTodayProducts orgId={ORG_ID} storeId={STORE_ID} />
        </NuqsTestHarness>
      </TestScope>,
    );

    await waitFor(() => expect(screen.getByText('En Çok Satan')).toBeInTheDocument());

    await user.click(screen.getByRole('tab', { name: /Maliyet bekleyen/ }));

    // The costed products leave the table; the cost-missing ones stay.
    await waitFor(() => expect(screen.queryByText('En Çok Satan')).toBeNull());
    expect(screen.queryByText('En Düşük Ürün')).toBeNull();
    expect(screen.getByText('Orta Ürün')).toBeInTheDocument();
    expect(screen.getByText('Düşük Ürün')).toBeInTheDocument();
  });
});

const OTHER_STORE_ID = '00000000-0000-0000-0000-000000000003';
const OTHER_STORE_URL = `${API}/organizations/${ORG_ID}/stores/${OTHER_STORE_ID}/live-performance/today-products`;

const tNav = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.pagination',
});

/** The numbered page button of DataTablePagination, by its catalog label. */
function pageButton(page: number): HTMLElement {
  return screen.getByRole('button', { name: tNav('page', { page: String(page) }) });
}

/** The product tab whose accessible name (label plus count chip) carries `label`. */
function productsTab(label: string): HTMLElement {
  return screen.getByRole('tab', { name: (accessibleName) => accessibleName.includes(label) });
}

/**
 * The toolbar search box. It has no label, so its catalog placeholder is the only stable handle
 * (a placeholder does not feed the accessible name `getByRole` matches on).
 */
function searchBox(): HTMLElement {
  return screen.getByPlaceholderText(tToday('searchPlaceholder'));
}

/**
 * Puts `text` into the empty search box in one input event. Fast per-key typing races the nuqs
 * testing adapter's URL flush and drops keys, so the paging tests paste instead.
 */
async function enterSearch(user: ReturnType<typeof render>['user'], text: string): Promise<void> {
  await user.click(searchBox());
  await user.paste(text);
}

/** Whether a product row with this exact name is on the visible page. */
function isListed(productName: string): boolean {
  return screen.queryAllByText(productName).length > 0;
}

/**
 * `n` products named `<prefix> product 1..n`; the first `missingCount` lack a cost. Units sold
 * fall with the number, so the default units-sold sort keeps the numbering order.
 */
function makeProductRows(prefix: string, n: number, missingCount: number): TodayProductRow[] {
  return Array.from({ length: n }, (_, i): TodayProductRow => {
    const missing = i < missingCount;
    return {
      variantId: `${prefix}-v-${i + 1}`,
      barcode: `${prefix}-bc-${i + 1}`,
      stockCode: null,
      productName: `${prefix} product ${i + 1}`,
      thumbUrl: null,
      orderCount: 1,
      unitsSold: n - i,
      revenue: '100.00',
      costStatus: missing ? 'missing' : 'costed',
      currentCostTry: missing ? null : '10.00',
      profileCount: missing ? 0 : 1,
      sharedProfileCount: missing ? 0 : 1,
      quickAmount: null,
      unresolved: false,
      vendorMissing: false,
      dimensionalWeight: '1',
      syncedDimensionalWeight: '1',
      isDimensionalWeightOverridden: false,
      isDimensionalWeightMissing: false,
    };
  });
}

function renderPagedTable(storeId: string, queryClient?: QueryClient) {
  return render(
    <TestScope orgId={ORG_ID} storeId={storeId}>
      <NuqsTestHarness>
        <LiveTodayProducts orgId={ORG_ID} storeId={storeId} />
      </NuqsTestHarness>
    </TestScope>,
    { queryClient },
  );
}

// 25 products = 3 pages at the default page size of 10; 15 of them lack a cost, so the
// cost-missing tab still has 2 pages and page 2 would survive a tab switch on its own.
describe('LiveTodayProducts - paging', () => {
  it('returns to page 1 when the product tab changes', async () => {
    server.use(http.get(URL, () => HttpResponse.json({ data: makeProductRows('Paged', 25, 15) })));
    const { user } = renderPagedTable(STORE_ID);

    await waitFor(() => expect(isListed('Paged product 1')).toBe(true));
    await user.click(pageButton(2));
    expect(isListed('Paged product 11')).toBe(true);

    await user.click(productsTab(tToday('tabs.missing')));

    await waitFor(() => expect(pageButton(1)).toHaveAttribute('aria-current', 'page'));
    expect(isListed('Paged product 1')).toBe(true);
    expect(isListed('Paged product 11')).toBe(false);
  });

  it('returns to page 1 when the store changes', async () => {
    server.use(
      http.get(URL, () => HttpResponse.json({ data: makeProductRows('Paged', 25, 0) })),
      http.get(OTHER_STORE_URL, () => HttpResponse.json({ data: makeProductRows('Other', 25, 0) })),
    );
    const { user, rerender } = renderPagedTable(STORE_ID);

    await waitFor(() => expect(isListed('Paged product 1')).toBe(true));
    await user.click(pageButton(2));
    expect(isListed('Paged product 11')).toBe(true);

    // A store switch re-renders the same table with a new store (no remount).
    rerender(
      <TestScope orgId={ORG_ID} storeId={OTHER_STORE_ID}>
        <NuqsTestHarness>
          <LiveTodayProducts orgId={ORG_ID} storeId={OTHER_STORE_ID} />
        </NuqsTestHarness>
      </TestScope>,
    );

    await waitFor(() => expect(isListed('Other product 1')).toBe(true));
    expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
    expect(isListed('Other product 11')).toBe(false);
  });

  it('stays on page 2 when a refetch brings changed products under the same filters', async () => {
    // The first read serves 25 products; every later read serves 26 (a new order for a new
    // product), so the refetch hands the table a new row array while store, tab and search stay.
    let reads = 0;
    server.use(
      http.get(URL, () => {
        reads += 1;
        return HttpResponse.json({ data: makeProductRows('Paged', reads === 1 ? 25 : 26, 0) });
      }),
    );
    const queryClient = createTestQueryClient();
    const { user } = renderPagedTable(STORE_ID, queryClient);

    await waitFor(() => expect(isListed('Paged product 1')).toBe(true));
    await user.click(pageButton(2));
    const readsBeforeRefetch = reads;

    await act(async () => {
      await queryClient.invalidateQueries({ queryKey: liveKeys.all });
    });

    expect(reads).toBeGreaterThan(readsBeforeRefetch);
    // The new rows reached the table: the all-products tab counts 26.
    await waitFor(() => expect(productsTab(tToday('tabs.all'))).toHaveAccessibleName(/26/));
    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
    expect(isListed('Paged product 11')).toBe(true);
    expect(isListed('Paged product 1')).toBe(false);
  });

  it('returns to page 1 when the search changes', async () => {
    server.use(http.get(URL, () => HttpResponse.json({ data: makeProductRows('Paged', 25, 0) })));
    const { user } = renderPagedTable(STORE_ID);

    await waitFor(() => expect(isListed('Paged product 1')).toBe(true));
    await user.click(pageButton(2));
    expect(isListed('Paged product 11')).toBe(true);

    // Matches product 1 and products 10-19: 11 rows on 2 pages, so page 2 would still exist
    // (it would show product 19 alone and hide the first 10 matches).
    await enterSearch(user, 'product 1');

    await waitFor(() => expect(pageButton(1)).toHaveAttribute('aria-current', 'page'));
    expect(isListed('Paged product 1')).toBe(true);
    expect(isListed('Paged product 19')).toBe(false);
  });

  it('keeps the page when the search only gains a trailing space', async () => {
    server.use(http.get(URL, () => HttpResponse.json({ data: makeProductRows('Paged', 25, 0) })));
    const { user } = renderPagedTable(STORE_ID);

    await waitFor(() => expect(isListed('Paged product 1')).toBe(true));
    // Every product matches, so the search keeps all 3 pages.
    await enterSearch(user, 'Paged');
    await user.click(pageButton(2));
    expect(isListed('Paged product 11')).toBe(true);

    // A single key cannot race the adapter's URL flush.
    await user.type(searchBox(), ' ');

    // The box re-renders from the URL state, so the new term has reached the table.
    expect(searchBox()).toHaveValue('Paged ');
    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
    expect(isListed('Paged product 11')).toBe(true);
  });

  it('keeps the page when the search only changes letter case', async () => {
    server.use(http.get(URL, () => HttpResponse.json({ data: makeProductRows('Paged', 25, 0) })));
    const { user } = renderPagedTable(STORE_ID);

    await waitFor(() => expect(isListed('Paged product 1')).toBe(true));
    // Every product matches either way, so the search keeps all 3 pages.
    await enterSearch(user, 'paged');
    await user.click(pageButton(2));
    expect(isListed('Paged product 11')).toBe(true);

    // Replace the whole term in one input event (select all, then paste).
    await user.tripleClick(searchBox());
    await user.paste('PAGED');

    expect(searchBox()).toHaveValue('PAGED');
    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
    expect(isListed('Paged product 11')).toBe(true);
  });
});
