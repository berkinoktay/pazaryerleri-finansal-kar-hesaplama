import { NuqsTestHarness } from '../../../helpers/nuqs';
import { createTranslator } from 'next-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// `CurrentScopeProvider` (mounted through `TestScope`) imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

import { CostProfileType } from '@/features/costs/types/cost-profile.types';
import type { TodayProductRow } from '@/features/live-performance/api/get-live-today-products.api';
import { LiveTodayProducts } from '@/features/live-performance/components/live-today-products';

import trMessages from '../../../../messages/tr.json';
import { makeCostProfile, makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { render, screen, waitFor, within } from '../../../helpers/render';
import { server, http, HttpResponse } from '../../../helpers/msw';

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
  type: CostProfileType.PACKAGING,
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
const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});
const tDetach = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.detachConfirm',
});
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCopy = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common.copy' });

// The identifier copy buttons of the product cell read data; they are the only
// buttons a member who cannot write may still see in a row.
const READ_ONLY_ROW_BUTTONS = [
  tCopy('copy', { label: tToday('stockCodeLabel') }),
  tCopy('copy', { label: tToday('barcodeLabel') }),
];

const IMPACT_URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;
const PACKAGING_PROFILE_URL = `${API}/organizations/${ORG_ID}/cost-profiles/${PACKAGING_PROFILE.id}`;

// Desi fixtures (the backend owns the missing flag; the web never derives it):
//   v-top  -> marketplace desi 2.5 (shown as "2,5")
//   v-mid  -> missing desi ("Desi Gir" action)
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
function renderTable(role: NonNullable<TestScopeProps['role']> = 'OWNER') {
  return render(
    <TestScope role={role} orgId={ORG_ID} storeId={STORE_ID}>
      <NuqsTestHarness>
        <LiveTodayProducts orgId={ORG_ID} storeId={STORE_ID} />
      </NuqsTestHarness>
    </TestScope>,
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
      return HttpResponse.json({ detached: 1 });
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

// The costed top seller's cost trigger, named by the product.
function costEditButtonName(): string {
  const top = response.data[0];
  if (top === undefined) throw new Error('fixture has no top seller');
  return tToday('costEditAria', { product: top.productName });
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
    expect(screen.getAllByRole('button', { name: /Maliyet Ekle/ })).toHaveLength(2);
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
    // For a member who can write the amount is the cost popover's trigger: one
    // button whose text is the formatted amount (its name is the edit label).
    const buttons = within(costCell).getAllByRole('button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent(/42,00/);
  });

  it('a costed row opens the cost popover from its amount', async () => {
    serveCostedRowPopover();
    const { user } = renderTable();

    const topRow = await findRow('8690000000001');
    await user.click(within(topRow).getByRole('button', { name: costEditButtonName() }));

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

  it('editing the amount from the live cell refreshes the live data', async () => {
    const { getCalls, patchBodies } = serveCostedRowPopover();
    const { user } = renderTable();

    const topRow = await findRow('8690000000001');
    const readsBeforeSave = getCalls();
    await user.click(within(topRow).getByRole('button', { name: costEditButtonName() }));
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
          linkedProductCount: 0,
          otherProductCount: 0,
          sharedAcrossProducts: false,
          otherProducts: [],
        }),
      ),
    );
    const { user } = renderTable();

    const topRow = await findRow('8690000000001');
    await user.click(within(topRow).getByRole('button', { name: costEditButtonName() }));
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

  it('a VIEWER sees cost and desi as text and no button in any row', async () => {
    server.use(http.get(URL, () => HttpResponse.json(response)));
    renderTable('VIEWER');

    // v-top: costed; v-mid: cost and desi missing; v-low1: cost missing.
    const costedRow = await findRow('8690000000001');
    const missingRow = await findRow('8690000000002');
    const costMissingRow = await findRow('8690000000003');
    for (const row of [costedRow, missingRow, costMissingRow]) {
      // Only the identifier copy buttons remain: no cost or desi write control.
      const names = within(row)
        .queryAllByRole('button')
        .map((button) => button.getAttribute('aria-label'));
      expect(names).toEqual(READ_ONLY_ROW_BUTTONS);
    }

    const costColumn = trMessages.livePerformance.todayProducts.columns.cost;
    const desiColumn = trMessages.livePerformance.todayProducts.columns.desi;
    expect(within(cellUnder(costedRow, costColumn)).getByText(/42,00/)).toBeInTheDocument();
    expect(
      within(cellUnder(missingRow, costColumn)).getByText(tToday('costMissingReadOnly')),
    ).toBeInTheDocument();
    expect(
      within(cellUnder(costMissingRow, costColumn)).getByText(tToday('costMissingReadOnly')),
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
    expect(within(ghostRow).queryByRole('button', { name: /Maliyet Ekle/ })).toBeNull();
    expect(within(cellUnder(ghostRow, 'Maliyet')).getByText('—')).toBeInTheDocument();
  });

  it('shows the desi value, a Desi Gir action for a missing desi and a dash for an unresolved row', async () => {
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
      within(cellUnder(midRow, 'Desi')).getByRole('button', { name: 'Desi Gir' }),
    ).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Desi Gir' })).toHaveLength(1);

    // Digital product without desi: not missing, so a dash and no action.
    const digitalRow = await findRow('Düşük Ürün');
    expect(within(cellUnder(digitalRow, 'Desi')).getByText('—')).toBeInTheDocument();

    // Unresolved barcode: no variant to edit, so a dash in both columns, no action.
    const ghostRow = await findRow('GHOST-1');
    expect(within(cellUnder(ghostRow, 'Desi')).getByText('—')).toBeInTheDocument();
    expect(within(cellUnder(ghostRow, 'Maliyet')).getByText('—')).toBeInTheDocument();
    expect(within(ghostRow).queryByRole('button', { name: 'Desi Gir' })).toBeNull();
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
    await user.click(within(midRow).getByRole('button', { name: 'Desi Gir' }));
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
        HttpResponse.json({ attached: 1 }),
      ),
    );

    const { user } = renderTable();

    // v-mid is cost-missing; its barcode keeps the lookup ASCII.
    const midRow = await findRow('8690000000002');
    expect(getCalls).toBe(1);
    await user.click(within(midRow).getByRole('button', { name: /Maliyet Ekle/ }));
    await user.click(await screen.findByRole('option', { name: /Paketleme/ }));

    await waitFor(() => expect(getCalls).toBe(2));
  });

  it('keeps the cost and desi actions in their columns only on a wide screen', async () => {
    server.use(http.get(URL, () => HttpResponse.json(response)));
    renderTable();

    // v-mid: cost and desi missing.
    const midRow = await findRow('8690000000002');
    const productCell = productCellOf(midRow, '8690000000002');
    expect(within(productCell).queryByRole('button', { name: tToday('addCostButton') })).toBeNull();
    expect(within(productCell).queryByRole('button', { name: tToday('addDesiButton') })).toBeNull();
    expect(within(midRow).getAllByRole('button', { name: tToday('addCostButton') })).toHaveLength(
      1,
    );
    expect(within(midRow).getAllByRole('button', { name: tToday('addDesiButton') })).toHaveLength(
      1,
    );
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
        await within(productCell).findByRole('button', { name: tToday('addCostButton') }),
      ).toBeInTheDocument();
      expect(
        within(productCell).getByRole('button', { name: tToday('addDesiButton') }),
      ).toBeInTheDocument();
      // The columns keep their own actions.
      expect(
        within(cellUnder(midRow, tToday('columns.cost'))).getByRole('button', {
          name: tToday('addCostButton'),
        }),
      ).toBeInTheDocument();

      // v-low1: only the cost is missing (a digital product's desi is not).
      const costOnlyRow = await findRow('8690000000003');
      const costOnlyCell = productCellOf(costOnlyRow, '8690000000003');
      expect(
        within(costOnlyCell).getByRole('button', { name: tToday('addCostButton') }),
      ).toBeInTheDocument();
      expect(
        within(costOnlyCell).queryByRole('button', { name: tToday('addDesiButton') }),
      ).toBeNull();

      // v-top: costed with a known desi. The cost control still shows inline (its amount as
      // the edit trigger, so a first profile attached on a phone keeps its popover); no desi.
      const topRow = await findRow('8690000000001');
      const topCell = productCellOf(topRow, '8690000000001');
      expect(within(topCell).queryByRole('button', { name: tToday('addCostButton') })).toBeNull();
      expect(
        within(topCell).getByRole('button', {
          name: tToday('costEditAria', { product: 'En Çok Satan' }),
        }),
      ).toBeInTheDocument();
      expect(within(topCell).queryByRole('button', { name: tToday('addDesiButton') })).toBeNull();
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
        await within(productCell).findByRole('button', { name: tToday('addCostButton') }),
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
        await within(productCell).findByText(tToday('costMissingReadOnly')),
      ).toBeInTheDocument();
      expect(within(productCell).getByText(tToday('desiMissingReadOnly'))).toBeInTheDocument();
      const names = within(midRow)
        .queryAllByRole('button')
        .map((button) => button.getAttribute('aria-label'));
      expect(names).toEqual(READ_ONLY_ROW_BUTTONS);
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
