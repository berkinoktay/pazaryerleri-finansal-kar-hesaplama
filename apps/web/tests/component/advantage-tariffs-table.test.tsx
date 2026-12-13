import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it } from 'vitest';

import { AdvantageTariffsTable } from '@/features/campaigns/components/advantage-tariffs-table';
import type {
  AdvantageBand,
  AdvantageTariffRow,
  NonNullStarTierKey,
} from '@/features/campaigns/lib/adapt-advantage-tariff';
import type {
  AdvantageCustomChoice,
  AdvantageCustomPriceMap,
  AdvantageSelectionMap,
  AdvantageSelectionState,
} from '@/features/campaigns/lib/advantage-bulk-actions';
import { type CampaignAccess, UPLOAD_GATES } from '@/features/campaigns/lib/campaign-access';
import { CampaignAccessProvider } from '@/features/campaigns/lib/campaign-access-context';
import { TariffScopeProvider } from '@/features/campaigns/lib/tariff-scope';

import { render, screen, waitFor, within } from '../helpers/render';
import { HttpResponse, http, server } from '../helpers/msw';
import trMessages from '../../messages/tr.json';

const TABLE_MESSAGES = trMessages.productLabelsPage.table;

const SCOPE = {
  orgId: '00000000-0000-0000-0000-000000000001',
  storeId: '00000000-0000-0000-0000-000000000002',
  tariffId: '00000000-0000-0000-0000-000000000003',
};

const ESTIMATE_ENDPOINT = `http://localhost:3001/v1/organizations/${SCOPE.orgId}/stores/${SCOPE.storeId}/advantage-tariffs/${SCOPE.tariffId}/items/:itemId/estimate`;

/**
 * Mock the debounced what-if estimate to resolve with a fixed profit + commission.
 * The Advantage estimate has NO band ceiling — the typed price alone drives it — so the
 * response mirrors {@link EstimateAdvantagePriceResult} (no `bandKey`, plus a
 * `commissionSource`). The custom cell only commits when `result.price` echoes the typed
 * price, so the mock always answers "500.00".
 */
function mockEstimate(netProfit: string, commissionPct = '13.10'): void {
  server.use(
    http.post(ESTIMATE_ENDPOINT, () =>
      HttpResponse.json({
        itemId: 'r1',
        price: '500.00',
        commissionPct,
        commissionSource: 'band',
        calculable: true,
        reason: null,
        breakdown: { netProfit, saleMarginPct: '40.00' },
      }),
    ),
  );
}

/** One star tier rendered as a band-like option. */
function tier(key: NonNullStarTierKey, overrides: Partial<AdvantageBand> = {}): AdvantageBand {
  return {
    key,
    price: '777.09',
    commissionPct: '19.00',
    netProfit: '10.00',
    marginPct: '2.00',
    ...overrides,
  };
}

// The row's three star tiers. Their profit is LOW (10) so no tier — nor the current price
// (50) — can win the "En kârlı" race once a far-higher custom estimate lands; the typed
// custom price is then the sole winner. Advantage has no ceiling, so the typed 500 is
// always accepted by the MoneyInput.
const THREE_TIERS: readonly AdvantageBand[] = [tier('tier1'), tier('tier2'), tier('tier3')];

const row: AdvantageTariffRow = {
  id: 'r1',
  barcode: '123',
  stockCode: 'M1',
  productTitle: 'Test Ürün',
  imageUrl: null,
  category: 'Bayrak',
  brand: 'Marka',
  size: null,
  stock: null,
  currentPrice: '800.00',
  customerPrice: '800.00',
  hasCommissionTariff: true,
  currentCommissionPct: '19.00',
  currentNetProfit: '50.00',
  currentMarginPct: '6.25',
  calculable: true,
  reason: null,
  selectedTier: null,
  customPrice: null,
  bands: THREE_TIERS,
  commissionBands: null,
};

// The four-band commission ladder Trendyol resolves for a banded product. Top-down
// (band1 → band4): open above / two windows / open below. The estimate mock answers
// "500.00" via a band, which lands in band1 ("₺450,00 ve üzeri").
const BANDED_ROW: AdvantageTariffRow = {
  ...row,
  commissionBands: [
    { lowerLimit: '450.00', upperLimit: null, commissionPct: '19.0000' },
    { lowerLimit: '300.00', upperLimit: '449.99', commissionPct: '13.1000' },
    { lowerLimit: '200.00', upperLimit: '299.99', commissionPct: '10.7000' },
    { lowerLimit: null, upperLimit: '199.99', commissionPct: '6.5000' },
  ],
};

// A row where nothing is strictly profitable — current (-30) and every tier (-10) lose —
// so the "En kârlı" mark must never appear even after a (still-losing) estimate.
const LOSS_ROW: AdvantageTariffRow = {
  ...row,
  currentNetProfit: '-30.00',
  currentMarginPct: '-4.00',
  bands: [
    tier('tier1', { netProfit: '-10.00', marginPct: '-2.00' }),
    tier('tier2', { netProfit: '-10.00', marginPct: '-2.00' }),
    tier('tier3', { netProfit: '-10.00', marginPct: '-2.00' }),
  ],
};

// A row whose SERVER value is a custom price — proves a deliberate clear (null draft)
// beats even a persisted seed on remount, not just an absent one.
const SEEDED_ROW: AdvantageTariffRow = { ...row, customPrice: '150.00' };

// A row that carries only its FIRST tier (Avantaj), with the MIDDLE tier (Çok Avantaj)
// absent — Advantage-specific: a product need not qualify for every tier. The absent
// tier's cell must render a mute em-dash and offer nothing to select.
const PARTIAL_TIER_ROW: AdvantageTariffRow = {
  ...row,
  bands: [tier('tier1'), tier('tier3')],
};

// Two rows so a choice on ROW B can be shown NOT to disturb ROW A's cell state. Row A
// keeps id 'r1' so the shared estimate mock (which echoes itemId 'r1') applies to its
// typed what-if price.
const ROW_A: AdvantageTariffRow = { ...row, id: 'r1', productTitle: 'Test Ürün 1' };
const ROW_B: AdvantageTariffRow = { ...row, id: 'r2', productTitle: 'Test Ürün 2' };
const TWO_ROWS: readonly AdvantageTariffRow[] = [ROW_A, ROW_B];

// Stable references, exactly like the detail-client holds `selection`/`customPrices`
// in useState and its handlers in useCallback. A fresh `{}` or `() => {}` per render
// would land in the `columns` deps and remount every cell on its own — masking whether
// the fix under test (streaming `bestById` through context) actually holds.
const ROWS: readonly AdvantageTariffRow[] = [row];
const EMPTY_SELECTION: AdvantageSelectionMap = {};
const EMPTY_CUSTOM_PRICES: AdvantageCustomPriceMap = {};
const noop = (): void => {};
/** The default row set identity; only the row set tests below change it. */
const ROW_SET_KEY = 'row-set';

/**
 * Mirror of the detail-client's ref-based draft store: uncommitted what-if prices live
 * in a `Map` ref (not state) so they survive a cell unmounting without re-rendering the
 * table on every keystroke. Both callbacks are identity-stable, exactly as the real
 * client's `useCallback([])` handlers, so wiring them here keeps `columns` stable.
 */
function useCustomDraftStore(): {
  getCustomDraft: (rowId: string) => string | null | undefined;
  onCustomDraftChange: (rowId: string, price: string | null) => void;
} {
  const ref = React.useRef(new Map<string, string | null>());
  const getCustomDraft = React.useCallback(
    (rowId: string): string | null | undefined => ref.current.get(rowId),
    [],
  );
  const onCustomDraftChange = React.useCallback((rowId: string, price: string | null): void => {
    ref.current.set(rowId, price);
  }, []);
  return { getCustomDraft, onCustomDraftChange };
}

/** The custom-price option card (the nearest `TariffOptionCard` above the price input). */
function customCard(): HTMLElement {
  const input = screen.getByPlaceholderText(/fiyat girin/i);
  const card = input.closest('.isolate');
  if (!(card instanceof HTMLElement)) throw new Error('custom price card not found');
  return card;
}

/** The `<tr>` for the product with the given title. */
function rowByTitle(title: string): HTMLElement {
  const tr = screen.getByText(title).closest('tr');
  if (!(tr instanceof HTMLElement)) throw new Error(`row not found: ${title}`);
  return tr;
}

/** The custom-price option card inside a specific row. */
function customCardIn(rowEl: HTMLElement): HTMLElement {
  const input = within(rowEl).getByPlaceholderText(/fiyat girin/i);
  const card = input.closest('.isolate');
  if (!(card instanceof HTMLElement)) throw new Error('custom price card not found');
  return card;
}

/**
 * Mirror of the detail-client's live-estimate wiring: it holds `customEstimates` in
 * state and feeds them back through `onCustomEstimate` with the same identity guard.
 * Selection + custom prices stay empty (the seller hasn't committed anything — the bug
 * reproduces during LIVE typing, before any commit re-seeds the input).
 */
function TableHarness({
  rows = ROWS,
  selection = EMPTY_SELECTION,
  rowSetKey = ROW_SET_KEY,
}: {
  rows?: readonly AdvantageTariffRow[];
  selection?: AdvantageSelectionMap;
  rowSetKey?: string;
}): React.ReactElement {
  const [customEstimates, setCustomEstimates] = React.useState<Record<string, string | null>>({});
  const handleCustomEstimate = React.useCallback(
    (rowId: string, netProfit: string | null): void => {
      setCustomEstimates((prev) =>
        prev[rowId] === netProfit ? prev : { ...prev, [rowId]: netProfit },
      );
    },
    [],
  );
  const { getCustomDraft, onCustomDraftChange } = useCustomDraftStore();
  return (
    <TariffScopeProvider scope={SCOPE}>
      <AdvantageTariffsTable
        rows={rows}
        selection={selection}
        customPrices={EMPTY_CUSTOM_PRICES}
        customEstimates={customEstimates}
        onSelectTier={noop}
        onSelectCustom={noop}
        onDeselectCustom={noop}
        onCustomEstimate={handleCustomEstimate}
        getCustomDraft={getCustomDraft}
        onCustomDraftChange={onCustomDraftChange}
        hasActiveFilters={false}
        onClearFilters={noop}
        rowSetKey={rowSetKey}
      />
    </TariffScopeProvider>
  );
}

/**
 * Full mirror of the detail-client's edit state: `selection` + `customPrices` in ONE
 * `choices` object, its select/deselect handlers identity-stable `useCallback([])` with
 * functional updates, plus the live-estimate feedback. This is what makes the regression
 * meaningful — a choice on any row drives real state exactly as production does, so the
 * test proves the table survives it without remounting a sibling's cell. The tier choice
 * and the custom price are MUTUALLY EXCLUSIVE per row.
 */
function StatefulTableHarness({
  rows,
}: {
  rows: readonly AdvantageTariffRow[];
}): React.ReactElement {
  const [choices, setChoices] = React.useState<AdvantageSelectionState>({
    selection: {},
    customPrices: {},
  });
  const [customEstimates, setCustomEstimates] = React.useState<Record<string, string | null>>({});

  const handleSelectTier = React.useCallback((rowId: string, key: NonNullStarTierKey): void => {
    setChoices((prev) => {
      const isSame = prev.selection[rowId] === key && prev.customPrices[rowId] == null;
      return {
        selection: { ...prev.selection, [rowId]: isSame ? null : key },
        customPrices:
          prev.customPrices[rowId] == null
            ? prev.customPrices
            : { ...prev.customPrices, [rowId]: null },
      };
    });
  }, []);
  const handleSelectCustom = React.useCallback(
    (rowId: string, choice: AdvantageCustomChoice): void => {
      setChoices((prev) => ({
        selection:
          prev.selection[rowId] == null ? prev.selection : { ...prev.selection, [rowId]: null },
        customPrices: { ...prev.customPrices, [rowId]: choice },
      }));
    },
    [],
  );
  const handleDeselectCustom = React.useCallback((rowId: string): void => {
    setChoices((prev) => ({
      selection: prev.selection,
      customPrices:
        prev.customPrices[rowId] == null
          ? prev.customPrices
          : { ...prev.customPrices, [rowId]: null },
    }));
  }, []);
  const handleCustomEstimate = React.useCallback(
    (rowId: string, netProfit: string | null): void => {
      setCustomEstimates((prev) =>
        prev[rowId] === netProfit ? prev : { ...prev, [rowId]: netProfit },
      );
    },
    [],
  );
  const { getCustomDraft, onCustomDraftChange } = useCustomDraftStore();

  return (
    <TariffScopeProvider scope={SCOPE}>
      <AdvantageTariffsTable
        rows={rows}
        selection={choices.selection}
        customPrices={choices.customPrices}
        customEstimates={customEstimates}
        onSelectTier={handleSelectTier}
        onSelectCustom={handleSelectCustom}
        onDeselectCustom={handleDeselectCustom}
        onCustomEstimate={handleCustomEstimate}
        getCustomDraft={getCustomDraft}
        onCustomDraftChange={onCustomDraftChange}
        hasActiveFilters={false}
        onClearFilters={noop}
        rowSetKey={ROW_SET_KEY}
      />
    </TariffScopeProvider>
  );
}

/**
 * Conditionally mounts the table behind a toggle button — the exact thing DataTable
 * pagination does to off-page rows (and a filter / tab switch does to the whole set):
 * it UNMOUNTS the cell, wiping its local input state. The ref-based draft store lives
 * in this harness (above the toggle), so it outlives the table and re-seeds the input
 * on remount. `customEstimates` also lives here, mirroring the detail-client's ownership.
 */
function DraftPersistenceHarness({
  rows,
}: {
  rows: readonly AdvantageTariffRow[];
}): React.ReactElement {
  const { getCustomDraft, onCustomDraftChange } = useCustomDraftStore();
  const [customEstimates, setCustomEstimates] = React.useState<Record<string, string | null>>({});
  const handleCustomEstimate = React.useCallback(
    (rowId: string, netProfit: string | null): void => {
      setCustomEstimates((prev) =>
        prev[rowId] === netProfit ? prev : { ...prev, [rowId]: netProfit },
      );
    },
    [],
  );
  const [mounted, setMounted] = React.useState(true);
  return (
    <TariffScopeProvider scope={SCOPE}>
      <button type="button" onClick={() => setMounted((prev) => !prev)}>
        toggle
      </button>
      {mounted ? (
        <AdvantageTariffsTable
          rows={rows}
          selection={EMPTY_SELECTION}
          customPrices={EMPTY_CUSTOM_PRICES}
          customEstimates={customEstimates}
          onSelectTier={noop}
          onSelectCustom={noop}
          onDeselectCustom={noop}
          onCustomEstimate={handleCustomEstimate}
          getCustomDraft={getCustomDraft}
          onCustomDraftChange={onCustomDraftChange}
          hasActiveFilters={false}
          onClearFilters={noop}
          rowSetKey={ROW_SET_KEY}
        />
      ) : null}
    </TariffScopeProvider>
  );
}

describe('AdvantageTariffsTable — live what-if estimate', () => {
  it('keeps the typed custom price when a live estimate lands (remount regression)', async () => {
    // The winning figure — far above the current price + every tier, so once the live
    // estimate returns the "En kârlı" marker moves to the custom card.
    mockEstimate('345.00');
    const { user } = render(<TableHarness />);

    // Type a what-if price. Reporting the live estimate back up used to rebuild the
    // TanStack `columns`, which remounted the cell and wiped this very input mid-type.
    const input = screen.getByPlaceholderText(/fiyat girin/i);
    await user.type(input, '500');

    // Wait until the live estimate lands and crowns the custom card the winner.
    await waitFor(() => expect(within(customCard()).getByText(/en kârlı/i)).toBeInTheDocument(), {
      timeout: 3000,
    });

    // The bug's fingerprint: with the remount, this assertion failed because the input
    // reset to empty the instant the estimate returned. It must still hold "500".
    expect(screen.getByDisplayValue('500')).toBeInTheDocument();
  });
});

describe('AdvantageTariffsTable - reading a typed custom price', () => {
  it('typing "12.5" estimates price "12.50"', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.post(ESTIMATE_ENDPOINT, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json({
          itemId: 'r1',
          price: '12.50',
          commissionPct: '13.10',
          commissionSource: 'band',
          calculable: true,
          reason: null,
          breakdown: { netProfit: '1.00', saleMarginPct: '8.00' },
        });
      }),
    );
    const { user } = render(<TableHarness />);

    // A dot followed by one or two digits is the decimal separator, not a thousands group.
    await user.type(screen.getByPlaceholderText(TABLE_MESSAGES.enterPrice), '12.5');

    await waitFor(() => expect(bodies).toContainEqual({ price: '12.50' }));
    expect(bodies).not.toContainEqual({ price: '125.00' });
  });
});

describe("AdvantageTariffsTable — the 'En kârlı' mark follows the live estimate", () => {
  it('moves the mark to the custom card once the live estimate wins the row', async () => {
    mockEstimate('345.00');
    const { user } = render(<TableHarness />);

    // Before typing: the current baseline (50) beats every tier (10) → the current cell
    // wears the mark, the custom card does not.
    expect(screen.getByText(/en kârlı/i)).toBeInTheDocument();
    expect(within(customCard()).queryByText(/en kârlı/i)).toBeNull();

    // Type a what-if price; its live estimate (345) beats both current and every tier.
    await user.type(screen.getByPlaceholderText(/fiyat girin/i), '500');

    // The mark lands in the custom card, driven by the LIVE (still-uncommitted) estimate.
    await waitFor(() => expect(within(customCard()).getByText(/en kârlı/i)).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it('never crowns a fully-losing row, even after the live estimate resolves', async () => {
    // current (-30) and every tier (-10) lose; the estimate also returns a loss (-5).
    mockEstimate('-5.00');
    const { user } = render(<TableHarness rows={[LOSS_ROW]} />);

    // Nothing is strictly profitable → no mark anywhere.
    expect(screen.queryByText(/en kârlı/i)).toBeNull();

    await user.type(screen.getByPlaceholderText(/fiyat girin/i), '500');

    // Wait for the estimate to resolve — the custom foot "Bu fiyatı seç" only enables once
    // the what-if estimate for the typed price is in (calculable, even at a loss).
    await waitFor(
      () => expect(screen.getByRole('button', { name: /bu fiyatı seç/i })).toBeEnabled(),
      { timeout: 3000 },
    );

    // The loss estimate is still not strictly positive, so the row stays unmarked.
    expect(screen.queryByText(/en kârlı/i)).toBeNull();
  });
});

describe('AdvantageTariffsTable — a choice never remounts a sibling row', () => {
  it("keeps ROW A's half-typed custom price when ROW B selects a tier", async () => {
    // ROW A's live estimate wins its row (far above current + every tier) so we can wait
    // on the badge landing in its custom card — proof the estimate has resolved.
    mockEstimate('345.00');
    const { user } = render(<StatefulTableHarness rows={TWO_ROWS} />);

    // Type a what-if price into ROW A's custom input (uncommitted draft — the bug wiped
    // exactly this, since an uncommitted draft has no committed price to re-seed from).
    const inputA = within(rowByTitle('Test Ürün 1')).getByPlaceholderText(/fiyat girin/i);
    await user.type(inputA, '500');

    // Wait until ROW A's estimate resolves and crowns its custom card the winner.
    await waitFor(
      () =>
        expect(
          within(customCardIn(rowByTitle('Test Ürün 1'))).getByText(/en kârlı/i),
        ).toBeInTheDocument(),
      { timeout: 3000 },
    );

    // Select a tier on ROW B. This updates `selection` in the harness — the trigger that
    // (with the bug) rebuilt the table columns and remounted EVERY cell, wiping ROW A's
    // still-open input.
    const rowBTiers = within(rowByTitle('Test Ürün 2')).getAllByRole('button', {
      name: /bu kademeyi seç/i,
    });
    await user.click(rowBTiers[0]);

    // ROW A's draft must survive a choice made on ROW B.
    expect(within(rowByTitle('Test Ürün 1')).getByDisplayValue('500')).toBeInTheDocument();
  });

  it("keeps ROW A's COMMITTED custom price and its estimate when ROW B selects a tier", async () => {
    mockEstimate('345.00');
    const { user } = render(<StatefulTableHarness rows={TWO_ROWS} />);

    // Type, wait for the estimate, then COMMIT the custom price.
    const inputA = within(rowByTitle('Test Ürün 1')).getByPlaceholderText(/fiyat girin/i);
    await user.type(inputA, '500');
    await waitFor(
      () =>
        expect(
          within(rowByTitle('Test Ürün 1')).getByRole('button', { name: /bu fiyatı seç/i }),
        ).toBeEnabled(),
      { timeout: 3000 },
    );
    await user.click(
      within(rowByTitle('Test Ürün 1')).getByRole('button', { name: /bu fiyatı seç/i }),
    );
    // Committed → the custom foot now reads "Seçildi".
    expect(
      within(rowByTitle('Test Ürün 1')).getByRole('button', { name: /seçildi/i }),
    ).toBeInTheDocument();

    // Select a tier on ROW B.
    const rowBTiers = within(rowByTitle('Test Ürün 2')).getAllByRole('button', {
      name: /bu kademeyi seç/i,
    });
    await user.click(rowBTiers[0]);

    // The committed amount survives, and — because the cell re-rendered rather than
    // remounting — so does its live estimate: the commission hint (derived from
    // `lastResult`) stays. A remount would drop `lastResult` back to null, restoring the
    // "Bir fiyat girin, komisyonu görün" placeholder hint.
    const rowAAfter = rowByTitle('Test Ürün 1');
    expect(within(rowAAfter).getByDisplayValue('500')).toBeInTheDocument();
    expect(within(customCardIn(rowAAfter)).queryByText(/bir fiyat girin/i)).toBeNull();
  });
});

describe('AdvantageTariffsTable — draft survives a pagination unmount', () => {
  it('restores a still-typed, uncommitted custom price after an unmount/remount', async () => {
    mockEstimate('345.00');
    const { user } = render(<DraftPersistenceHarness rows={ROWS} />);

    // Type an uncommitted what-if price (no committed/server value backs it — the exact
    // case the bug lost, since only a committed price used to re-seed).
    await user.type(screen.getByPlaceholderText(/fiyat girin/i), '500');
    expect(screen.getByDisplayValue('500')).toBeInTheDocument();

    // Unmount the whole table (what pagination does to off-page rows) …
    await user.click(screen.getByRole('button', { name: /toggle/i }));
    expect(screen.queryByPlaceholderText(/fiyat girin/i)).toBeNull();

    // … then bring it back. The draft, kept in the parent's ref, re-seeds the input.
    await user.click(screen.getByRole('button', { name: /toggle/i }));
    expect(screen.getByDisplayValue('500')).toBeInTheDocument();
  });

  it('keeps a deliberately-cleared input empty across an unmount/remount, ignoring the server price', async () => {
    mockEstimate('345.00');
    // The row's server value is a custom price (150), so the input mounts pre-filled.
    const { user } = render(<DraftPersistenceHarness rows={[SEEDED_ROW]} />);
    const input = screen.getByPlaceholderText(/fiyat girin/i);
    expect(input).toHaveValue('150');

    // Clear it — a deliberate clear recorded as a null draft.
    await user.clear(input);

    // Unmount + remount.
    await user.click(screen.getByRole('button', { name: /toggle/i }));
    await user.click(screen.getByRole('button', { name: /toggle/i }));

    // The null draft wins over the persisted 150 — the remount stays empty.
    expect(screen.getByPlaceholderText(/fiyat girin/i)).toHaveValue('');
  });
});

const tPagination = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.pagination',
});

/** The numbered page button of DataTablePagination, by its catalog label. */
function pageButton(page: number): HTMLElement {
  return screen.getByRole('button', { name: tPagination('page', { page: String(page) }) });
}

/** 25 rows: three pages at DataTable's page size of 10. */
const PAGED_ROWS: readonly AdvantageTariffRow[] = Array.from({ length: 25 }, (_, index) => ({
  ...row,
  id: `paged-${index + 1}`,
  productTitle: `Paged product ${String(index + 1).padStart(2, '0')}`,
}));

describe('AdvantageTariffsTable - row set identity', () => {
  it('returns to page 1 when the row set key changes', async () => {
    const { user, rerender } = render(<TableHarness rows={PAGED_ROWS} rowSetKey="filters-a" />);
    await user.click(pageButton(2));
    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');

    // Same rows: only the key (a search or filter change in the detail client) differs.
    rerender(<TableHarness rows={PAGED_ROWS} rowSetKey="filters-b" />);

    expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
  });
});

describe('AdvantageTariffsTable — a tier card is exclusive with a custom price', () => {
  it('joins a tier when its card is clicked', async () => {
    mockEstimate('345.00');
    const { user } = render(<StatefulTableHarness rows={ROWS} />);

    // Every tier starts un-joined ("Bu kademeyi seç"); clicking the first tier's card
    // chooses it.
    const tiers = screen.getAllByRole('button', { name: /bu kademeyi seç/i });
    await user.click(tiers[0]);

    // The chosen tier's overlay now reads "Seçildi" and is pressed.
    expect(screen.getByRole('button', { name: /seçildi/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
  });

  it('cancels a committed custom price when a tier card is clicked (XOR)', async () => {
    mockEstimate('345.00');
    const { user } = render(<StatefulTableHarness rows={ROWS} />);

    // Commit a custom price first.
    await user.type(screen.getByPlaceholderText(/fiyat girin/i), '500');
    await waitFor(
      () => expect(screen.getByRole('button', { name: /bu fiyatı seç/i })).toBeEnabled(),
      { timeout: 3000 },
    );
    await user.click(screen.getByRole('button', { name: /bu fiyatı seç/i }));
    // Custom is committed → the only "Seçildi" button is its foot.
    expect(screen.getByRole('button', { name: /seçildi/i })).toBeInTheDocument();

    // Now click a tier card. A row has ONE join, so the custom price yields to the tier
    // (mutually exclusive).
    const tiers = screen.getAllByRole('button', { name: /bu kademeyi seç/i });
    await user.click(tiers[0]);

    // The tier is now the joined option …
    expect(screen.getByRole('button', { name: /seçildi/i })).toHaveAttribute(
      'aria-pressed',
      'true',
    );
    // … and the custom price is no longer selected (its commit button is back).
    expect(screen.getByRole('button', { name: /bu fiyatı seç/i })).toBeInTheDocument();
  });
});

describe('AdvantageTariffsTable — commission-band hint on the custom-price cell', () => {
  it('labels the commission band the typed price lands in once the estimate returns', async () => {
    mockEstimate('345.00', '19.00');
    const { user } = render(<TableHarness rows={[BANDED_ROW]} />);

    // Before typing: no range label, just the placeholder hint.
    expect(screen.queryByText(/ve üzeri/i)).toBeNull();

    // Type a what-if price; its band (500 → band1 "₺450,00 ve üzeri") is named once the
    // estimate lands. The band the price falls in is found CLIENT-side (comparison only).
    await user.type(screen.getByPlaceholderText(/fiyat girin/i), '500');
    await waitFor(() => expect(screen.getByText(/₺450,00 ve üzeri/)).toBeInTheDocument(), {
      timeout: 3000,
    });
  });

  it('opens a popover listing every commission band with its rate', async () => {
    mockEstimate('345.00');
    const { user } = render(<TableHarness rows={[BANDED_ROW]} />);

    // The ⓘ now rides at the END of the derived range line, so it only appears once a typed
    // price has a band-sourced estimate. Type a price and wait for the range line to land.
    await user.type(screen.getByPlaceholderText(/fiyat girin/i), '500');
    await waitFor(() => expect(screen.getByText(/₺450,00 ve üzeri/)).toBeInTheDocument(), {
      timeout: 3000,
    });

    await user.click(screen.getByRole('button', { name: /komisyon bantlarını göster/i }));

    // The popover lists the four bands top-down, each with its window + commission. Scope
    // the assertions to the popover: band1's window ("₺450,00 ve üzeri") also shows in the
    // derived range line, so a page-wide getByText would match it twice.
    const popover = within(screen.getByRole('dialog'));
    expect(popover.getByText('Ürün komisyon teklifleri')).toBeInTheDocument();
    expect(popover.getByText('₺450,00 ve üzeri')).toBeInTheDocument();
    expect(popover.getByText('₺300,00–₺449,99')).toBeInTheDocument();
    expect(popover.getByText('₺199,99 ve altı')).toBeInTheDocument();
    // The lowest band's commission renders in the Turkish percent convention.
    expect(popover.getByText('%6,50')).toBeInTheDocument();
  });

  it('renders no commission-band hint for a category-sourced row (no ladder)', () => {
    mockEstimate('345.00');
    // The base `row` has commissionBands === null (category rate) — no ladder to show.
    render(<TableHarness rows={[row]} />);
    expect(screen.queryByRole('button', { name: /komisyon bantlarını göster/i })).toBeNull();
  });
});

describe('AdvantageTariffsTable — a missing tier renders a mute em-dash', () => {
  it('shows an unselectable em-dash for a tier the product does not carry', () => {
    mockEstimate('345.00');
    render(<TableHarness rows={[PARTIAL_TIER_ROW]} />);

    // Cell order matches the column order: product, current, tier1, tier2, tier3, custom.
    // PARTIAL_TIER_ROW carries tier1 + tier3 but NOT tier2 (the middle column).
    const cells = within(rowByTitle('Test Ürün')).getAllByRole('cell');

    // The absent middle tier (tier2) renders a mute em-dash and offers nothing to select.
    expect(cells[3]).toHaveTextContent('—');
    expect(within(cells[3]).queryByRole('button')).toBeNull();

    // The two present tiers ARE selectable cards.
    expect(within(cells[2]).getByRole('button', { name: /bu kademeyi seç/i })).toBeInTheDocument();
    expect(within(cells[4]).getByRole('button', { name: /bu kademeyi seç/i })).toBeInTheDocument();

    // Only the two present tiers offer a select target — the missing one adds none.
    expect(screen.getAllByRole('button', { name: /bu kademeyi seç/i })).toHaveLength(2);
  });
});

const READ_ONLY_ACCESS: CampaignAccess = { canWrite: false, upload: UPLOAD_GATES.HIDDEN };
// ROW A has tier2 stored as its choice; ROW B has nothing chosen.
const ROW_A_TIER_CHOSEN: AdvantageSelectionMap = { [ROW_A.id]: 'tier2' };

describe('AdvantageTariffsTable - read-only member', () => {
  it('offers no select button, disables every custom price input and still shows the chosen tier', () => {
    render(
      <CampaignAccessProvider value={READ_ONLY_ACCESS}>
        <TableHarness rows={TWO_ROWS} selection={ROW_A_TIER_CHOSEN} />
      </CampaignAccessProvider>,
    );

    // No select target anywhere: a selected overlay or foot would carry the selected label.
    expect(screen.queryAllByRole('button', { name: TABLE_MESSAGES.selectTier })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: TABLE_MESSAGES.tierSelected })).toHaveLength(0);
    expect(screen.queryAllByRole('button', { name: TABLE_MESSAGES.selectCustom })).toHaveLength(0);
    // Found by label: a read-only member's input invites nothing, so it has no placeholder.
    const inputs = screen.getAllByLabelText(new RegExp(`^${TABLE_MESSAGES.customPrice} — `));
    expect(inputs).toHaveLength(TWO_ROWS.length);
    for (const input of inputs) {
      expect(input).toBeDisabled();
      expect(input).not.toHaveAttribute('placeholder');
    }

    // The stored choice still reads as selected, on its own row only.
    expect(
      within(rowByTitle(ROW_A.productTitle)).getByText(TABLE_MESSAGES.tierSelected),
    ).toBeInTheDocument();
    expect(
      within(rowByTitle(ROW_B.productTitle)).queryByText(TABLE_MESSAGES.tierSelected),
    ).toBeNull();
  });
});
