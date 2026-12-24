import { COST_WRITE_MAX_VARIANT_IDS, formatCurrency } from '@pazarsync/utils';
import userEvent, { PointerEventsCheckLevel } from '@testing-library/user-event';
import { type JsonBodyType } from 'msw';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it } from 'vitest';

import { costsKeys } from '@/features/costs/hooks/costs-keys';
import type { VatRateLabelKey } from '@/features/costs/lib/quick-amount-draft';
import {
  CostChargeBasis,
  CostProfileType,
  type ListVariantCostProfilesResponse,
} from '@/features/costs/types/cost-profile.types';
import type {
  ProductWithVariants,
  VariantSummary,
} from '@/features/products/api/list-products.api';
import {
  ParentRowCostCell,
  type ParentRowCostCellProps,
} from '@/features/products/components/parent-row-cost-cell';
import { productKeys } from '@/features/products/query-keys';

import trMessages from '../../../../messages/tr.json';
import { problemApiError, validationApiError } from '../../../helpers/api-error';
import { makeCostProfile, makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { hold } from '../../../helpers/hold';
import { server, http, HttpResponse } from '../../../helpers/msw';
import { makeProductWithVariants, makeVariantSummary } from '../../../helpers/product-fixtures';
import { createTestQueryClient, render, screen, waitFor, within } from '../../../helpers/render';
import { spyOnScrollIntoView } from '../../../helpers/scroll-into-view';

// Turkish copy comes from the catalog so the tests stay ASCII.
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
const tParent = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.parentCostCell',
});
const tConflict = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickConflict',
});
const tChargeBasis = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.chargeBasis',
});
const tQuickErrors = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickCost.errors',
});
const tVatRates = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.vatRates',
});
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

// --- Constants ---

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
// The two variants the row lists; the product has a third one the list hides.
const VARIANT_A = 'bbbbbbbb-0000-0000-0000-000000000001';
const VARIANT_B = 'bbbbbbbb-0000-0000-0000-000000000002';
const PRODUCT_TITLE = 'Linen Shirt';
const API = `http://localhost:3001/v1/organizations/${ORG_ID}`;
const QUICK_COSTS_URL = `${API}/quick-costs`;
const ALL_PROFILES_URL = `${API}/cost-profiles`;
const PROFILE_URL = `${API}/cost-profiles/${PROFILE_ID}`;
const ATTACH_URL = `${API}/cost-profile-attachments/attach`;
const IMPACT_URL = `${API}/stores/${STORE_ID}/live-performance/today-order-impact`;
const LISTED_TARGET = { kind: 'VARIANTS', variantIds: [VARIANT_A, VARIANT_B] };

const PROFILE = makeCostProfile({
  id: PROFILE_ID,
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Supplier price',
  amountGross: '25.00',
  vatRate: 18,
});

// --- Variant presets ---

function quick(amountGross: string): Partial<VariantSummary> {
  return {
    costStatus: 'OK',
    currentCostTry: amountGross,
    profileCount: 1,
    quickAmount: { amountGross, vatRate: 20 },
  };
}

const FROM_PROFILE: Partial<VariantSummary> = {
  costStatus: 'OK',
  currentCostTry: '25.00',
  profileCount: 1,
  quickAmount: null,
};

const MISSING: Partial<VariantSummary> = {
  costStatus: 'NO_PURCHASE_COST',
  currentCostTry: null,
  profileCount: 0,
  quickAmount: null,
};

/** A product of three variants whose row lists two (the list trims to the active filter). */
function makeProduct(
  first: Partial<VariantSummary>,
  second: Partial<VariantSummary>,
): ProductWithVariants {
  return makeProductWithVariants({
    id: 'product-uuid-001',
    title: PRODUCT_TITLE,
    variantCount: 3,
    variants: [
      makeVariantSummary({ id: VARIANT_A, size: 'S', ...first }),
      makeVariantSummary({ id: VARIANT_B, size: 'M', ...second }),
    ],
  });
}

// --- Server ---

interface WriteReply {
  status: number;
  body: JsonBodyType;
}

function saved(changedVariantCount = 2): WriteReply {
  return { status: 200, body: { changedVariantCount, bufferEntriesPromoted: 0 } };
}

function conflict(meta: Readonly<Record<string, unknown>>): WriteReply {
  return {
    status: 409,
    body: problemApiError(409, 'QUICK_COST_PURCHASE_PROFILE_CONFLICT', meta).problem,
  };
}

const VAT_REQUIRED: WriteReply = {
  status: 422,
  body: validationApiError([{ field: 'vatRate', code: 'QUICK_COST_VAT_RATE_REQUIRED' }]).problem,
};

interface Traffic {
  puts: unknown[];
  previews: unknown[];
}

// Serves the quick-cost write (answers in order, the last one repeats), the picker's
// profile list, and the conflict dialog's profile read and today's-impact preview.
function serve(puts: WriteReply[] = [saved()]): Traffic {
  const traffic: Traffic = { puts: [], previews: [] };
  server.use(
    http.put(QUICK_COSTS_URL, async ({ request }) => {
      traffic.puts.push(await request.json());
      const reply = puts[Math.min(traffic.puts.length - 1, puts.length - 1)];
      if (reply === undefined) throw new Error('No reply configured');
      return HttpResponse.json(reply.body, { status: reply.status });
    }),
    http.get(ALL_PROFILES_URL, () =>
      HttpResponse.json({ data: [], meta: { nextCursor: null, hasMore: false } }),
    ),
    http.get(PROFILE_URL, () => HttpResponse.json(PROFILE)),
    http.post(IMPACT_URL, async ({ request }) => {
      traffic.previews.push(await request.json());
      return HttpResponse.json({
        businessDate: '2026-01-01',
        changedOrderCount: 2,
        uncalculableOrderCount: 0,
        recalculatedOrderCount: 2,
        linkedProductCount: 1,
        linkedVariantCount: 2,
        linkedNotOnSaleVariantCount: 0,
        otherProductCount: 0,
        sharedAcrossProducts: false,
        otherProducts: [],
      });
    }),
  );
  return traffic;
}

// --- Render helpers ---

function cellTree(
  product: ProductWithVariants,
  overrides: Partial<ParentRowCostCellProps> = {},
): React.ReactElement {
  return (
    <>
      <ParentRowCostCell
        orgId={ORG_ID}
        storeId={STORE_ID}
        product={product}
        canWrite
        {...overrides}
      />
      <button type="button">Outside</button>
    </>
  );
}

function renderCell(
  product: ProductWithVariants,
  overrides: Partial<ParentRowCostCellProps> = {},
): ReturnType<typeof render> {
  return render(cellTree(product, overrides));
}

const amountButton = (): HTMLElement =>
  screen.getByRole('button', { name: tCostCell('editAria', { product: PRODUCT_TITLE }) });
const addCostButton = (): HTMLElement =>
  screen.getByRole('button', { name: tCostCell('addCostAria', { product: PRODUCT_TITLE }) });
const detailsButton = (): HTMLElement =>
  screen.getByRole('button', { name: tCostCell('detailsAria', { product: PRODUCT_TITLE }) });
const amountField = (): HTMLElement =>
  screen.getByRole('textbox', { name: tCostCell('purchaseInput') });
const queryAmountField = (): HTMLElement | null =>
  screen.queryByRole('textbox', { name: tCostCell('purchaseInput') });
const vatSelect = (): HTMLElement => screen.getByRole('combobox', { name: tPopover('vatLabel') });
const popoverSave = (): HTMLElement => screen.getByRole('button', { name: tPopover('saveAmount') });
const differConfirmDialog = (): Promise<HTMLElement> =>
  screen.findByRole('alertdialog', { name: tParent('differConfirm.title') });

/** Opens the VAT select's list; it stays open for the pick that follows. */
async function openVatSelect(user: ReturnType<typeof render>['user']): Promise<void> {
  await user.click(vatSelect());
  await screen.findByRole('option', { name: tVatRates('20') });
}

// The standard rates are labelled with their own `costs.vatRates` copy.
async function pickVatRate(
  user: ReturnType<typeof render>['user'],
  rate: VatRateLabelKey,
): Promise<void> {
  await openVatSelect(user);
  await user.click(screen.getByRole('option', { name: tVatRates(rate) }));
}

const eachOwnOption = (): HTMLElement | null =>
  screen.queryByRole('option', { name: tParent('vatEachOwn') });

/** The element's parent; the cell's order checks walk up from a found node. */
function parentOf(element: Element): HTMLElement {
  const parent = element.parentElement;
  if (parent === null) throw new Error('The element has no parent');
  return parent;
}

// A product whose row lists one variant more than one write accepts, all without a cost.
function overCapProduct(): ProductWithVariants {
  const variants = Array.from({ length: COST_WRITE_MAX_VARIANT_IDS + 1 }, (_, index) =>
    makeVariantSummary({ id: `variant-${index.toString()}`, ...MISSING }),
  );
  return makeProductWithVariants({ id: 'product-uuid-big', title: PRODUCT_TITLE, variants });
}

const tooManyVariantsText = tParent('tooManyVariants', {
  count: COST_WRITE_MAX_VARIANT_IDS + 1,
  max: COST_WRITE_MAX_VARIANT_IDS,
});

// --- Tests ---

describe('ParentRowCostCell display', () => {
  it('a range renders both ends through Currency, with the variant-count chip', () => {
    renderCell(makeProduct(quick('120.00'), quick('180.00')));

    const button = amountButton();
    expect(within(button).getByText(formatCurrency('120.00'))).toHaveAttribute('data-tabular');
    expect(within(button).getByText(formatCurrency('180.00'))).toHaveAttribute('data-tabular');
    expect(screen.getByText('2')).toBeInTheDocument();
  });

  it('one shared cost shows the amount alone; no cost shows add-cost', () => {
    const { unmount } = renderCell(makeProduct(quick('142.50'), quick('142.50')));
    expect(amountButton()).toHaveTextContent(formatCurrency('142.50'));
    expect(screen.queryByText('2')).toBeNull();

    unmount();
    renderCell(makeProduct(MISSING, MISSING));
    expect(addCostButton()).toHaveTextContent(tCostCell('addCost'));
  });

  it('a member who cannot write sees text only, no button', () => {
    const { unmount } = renderCell(makeProduct(quick('120.00'), quick('180.00')), {
      canWrite: false,
    });
    expect(screen.getByText(formatCurrency('120.00'))).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1); // the harness's Outside button

    unmount();
    renderCell(makeProduct(MISSING, MISSING), { canWrite: false });
    expect(screen.getByText(tCostCell('missingReadOnly'))).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('a range puts the variant-count chip before the amount and nothing between the amount and the details button', () => {
    renderCell(makeProduct(quick('120.00'), quick('180.00')));

    const chip = parentOf(screen.getByText('2'));
    const row = parentOf(amountButton());
    expect(row.firstElementChild).toBe(chip);
    expect(row.lastElementChild).toBe(amountButton());
    // The row's column (the amount, then an error line when there is one) meets the details button.
    expect(parentOf(row).nextElementSibling).toBe(detailsButton());
  });

  it('a member who cannot write gets a trailing aria-hidden spacer the size of the details button', () => {
    const { unmount } = renderCell(makeProduct(quick('120.00'), quick('180.00')), {
      canWrite: false,
    });

    const chip = parentOf(screen.getByText('2'));
    const cell = parentOf(chip);
    expect(cell.firstElementChild).toBe(chip);
    const spacer = cell.lastElementChild;
    expect(spacer).toHaveClass('size-7', 'pointer-coarse:size-11');
    expect(spacer).toHaveAttribute('aria-hidden', 'true');
    expect(screen.getAllByRole('button')).toHaveLength(1); // the harness's Outside button

    // The no-cost text has no button beside it on any row, so it gets no spacer.
    unmount();
    renderCell(makeProduct(MISSING, MISSING), { canWrite: false });
    expect(parentOf(screen.getByText(tCostCell('missingReadOnly'))).children).toHaveLength(1);
  });

  it('the chip names its count for screen readers', () => {
    renderCell(makeProduct(quick('120.00'), quick('180.00')));

    const label = screen.getByText(tParent('variantCount', { count: 2 }));
    expect(label).toHaveClass('sr-only');
    const digit = screen.getByText('2');
    expect(digit).toHaveAttribute('aria-hidden', 'true');
    expect(parentOf(label)).toContainElement(digit);
  });

  it('one shared cost with missing variants shows the missing chip before the amount', () => {
    renderCell({ ...makeProduct(quick('90.00'), MISSING), missingCostVariantCount: 1 });

    const chip = screen.getByText(tParent('missingChip', { count: 1 }));
    const row = parentOf(amountButton());
    expect(row.firstElementChild).toBe(chip);
    expect(row.lastElementChild).toBe(amountButton());
    expect(amountButton()).toHaveTextContent(formatCurrency('90.00'));
    expect(chip.id).not.toBe('');
    expect(amountButton().getAttribute('aria-describedby')?.split(' ')).toContain(chip.id);
    expect(amountButton()).toHaveAccessibleDescription(tParent('missingChip', { count: 1 }));
  });

  it('a range with missing variants shows the missing chip and not the variant-count chip', () => {
    renderCell(
      makeProductWithVariants({
        id: 'product-uuid-001',
        title: PRODUCT_TITLE,
        variants: [
          makeVariantSummary({ id: VARIANT_A, size: 'S', ...quick('120.00') }),
          makeVariantSummary({ id: VARIANT_B, size: 'M', ...quick('180.00') }),
          makeVariantSummary({ id: 'bbbbbbbb-0000-0000-0000-000000000003', size: 'L', ...MISSING }),
        ],
        missingCostVariantCount: 1,
      }),
    );

    const chip = screen.getByText(tParent('missingChip', { count: 1 }));
    expect(parentOf(amountButton()).firstElementChild).toBe(chip);
    expect(within(amountButton()).getByText(formatCurrency('120.00'))).toBeInTheDocument();
    expect(within(amountButton()).getByText(formatCurrency('180.00'))).toBeInTheDocument();
    expect(screen.queryByText(tParent('variantCount', { count: 3 }))).toBeNull();
    expect(screen.queryByText('3')).toBeNull();
  });

  it('the missing count is the one the product carries, not one counted from the variants', () => {
    renderCell({ ...makeProduct(quick('90.00'), MISSING), missingCostVariantCount: 4 });

    expect(screen.getByText(tParent('missingChip', { count: 4 }))).toBeInTheDocument();
    expect(screen.queryByText(tParent('missingChip', { count: 1 }))).toBeNull();
  });

  it('nothing costed shows add-cost and no chip', () => {
    renderCell({ ...makeProduct(MISSING, MISSING), missingCostVariantCount: 2 });

    expect(addCostButton()).toHaveTextContent(tCostCell('addCost'));
    expect(screen.queryByText(tParent('missingChip', { count: 2 }))).toBeNull();
    expect(parentOf(addCostButton()).children).toHaveLength(1);
    expect(addCostButton()).not.toHaveAttribute('aria-describedby');
  });

  it('a viewer with nothing costed sees missingReadOnly and no chip', () => {
    renderCell(
      { ...makeProduct(MISSING, MISSING), missingCostVariantCount: 2 },
      { canWrite: false },
    );

    expect(screen.getByText(tCostCell('missingReadOnly'))).toBeInTheDocument();
    expect(screen.queryByText(tParent('missingChip', { count: 2 }))).toBeNull();
    expect(parentOf(screen.getByText(tCostCell('missingReadOnly'))).children).toHaveLength(1);
  });

  it('no missing variant shows no missing chip', () => {
    renderCell({ ...makeProduct(quick('100.00'), quick('100.00')), missingCostVariantCount: 0 });

    const row = parentOf(amountButton());
    expect(row.children).toHaveLength(1);
    expect(row.firstElementChild).toBe(amountButton());
    expect(amountButton()).not.toHaveAttribute('aria-describedby');
  });

  it('a viewer sees the missing chip too', () => {
    renderCell(
      { ...makeProduct(quick('90.00'), MISSING), missingCostVariantCount: 1 },
      { canWrite: false },
    );

    const chip = screen.getByText(tParent('missingChip', { count: 1 }));
    const cell = parentOf(chip);
    expect(cell.firstElementChild).toBe(chip);
    expect(screen.getByText(formatCurrency('90.00'))).toBeInTheDocument();
    // The details-button spacer still closes the row, so the digits keep their line.
    expect(cell.lastElementChild).toHaveAttribute('aria-hidden', 'true');
    expect(cell.lastElementChild).toHaveClass('size-7', 'pointer-coarse:size-11');
    expect(screen.getAllByRole('button')).toHaveLength(1); // the harness's Outside button
  });

  it('carries the touch target classes, and the popover caps its width and height', async () => {
    serve();
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));
    expect(amountButton()).toHaveClass('pointer-coarse:h-11');
    expect(detailsButton()).toHaveClass('pointer-coarse:size-11');

    await user.click(detailsButton());

    // The popover takes its accessible name from its title.
    // With the keyboard open on a phone, Save stays reachable.
    const panel = await screen.findByRole('dialog', { name: tParent('popoverTitle') });
    expect(panel).toHaveClass(
      'max-w-popover-available',
      'max-h-popover-available-height',
      'overflow-y-auto',
    );
  });

  it('a failed profile list shows a load error with a retry, not the empty text; retry loads it', async () => {
    serve();
    server.use(
      http.get(ALL_PROFILES_URL, () =>
        HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 }),
      ),
    );
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(detailsButton());

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(tPopover('profilesLoadError'));
    expect(within(alert).getByRole('button', { name: tCommon('retry') })).toBeInTheDocument();
    expect(screen.queryByText(tParent('applyToAllEmpty'))).toBeNull();
    // An alert with a button is not a valid child of the listbox.
    expect(screen.getByRole('listbox')).not.toContainElement(alert);

    server.use(
      http.get(ALL_PROFILES_URL, () =>
        HttpResponse.json({ data: [PROFILE], meta: { nextCursor: null, hasMore: false } }),
      ),
    );
    await user.click(within(alert).getByRole('button', { name: tCommon('retry') }));

    // The retry button leaves with the error row: the focus moves to the search box.
    expect(screen.getByPlaceholderText(tParent('applyToAllSearch'))).toHaveFocus();
    expect(await screen.findByRole('option', { name: /Supplier price/ })).toBeInTheDocument();
    expect(screen.queryByText(tPopover('profilesLoadError'))).toBeNull();
  });

  it('a per-order option in the picker says so; another one shows its name and amount only', async () => {
    const bag = makeCostProfile({
      id: 'dddddddd-dddd-dddd-dddd-dddddddddddd',
      organizationId: ORG_ID,
      storeId: STORE_ID,
      name: 'Shipping bag',
      type: CostProfileType.OTHER,
      chargeBasis: CostChargeBasis.PER_ORDER,
      amountGross: '4.00',
      vatRate: 20,
    });
    serve();
    server.use(
      http.get(ALL_PROFILES_URL, () =>
        HttpResponse.json({ data: [PROFILE, bag], meta: { nextCursor: null, hasMore: false } }),
      ),
    );
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(detailsButton());

    const bagOption = await screen.findByRole('option', { name: /Shipping bag/ });
    // The note tells the two kinds of expense apart, so it wraps instead of being cut.
    expect(within(bagOption).getByText(tChargeBasis('PER_ORDER'))).not.toHaveClass('truncate');
    expect(within(bagOption).getByText(formatCurrency('4.00'))).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Supplier price/ })).toHaveTextContent(
      `${PROFILE.name}${formatCurrency('25.00')}`,
    );
  });

  it('the row shows the unit totals only, never with a per-order amount added', () => {
    renderCell(
      makeProduct(
        { ...quick('150.00'), profileCount: 2, perOrderCostTry: '4.00' },
        { ...quick('150.00'), profileCount: 2, perOrderCostTry: '4.00' },
      ),
    );

    expect(amountButton()).toHaveTextContent(formatCurrency('150.00'));
    expect(screen.queryByText(formatCurrency('154.00'))).toBeNull();
  });
});

describe('ParentRowCostCell direct entry', () => {
  it('equal quick amounts: one PUT to exactly the listed variants, no VAT rate, no confirm', async () => {
    const traffic = serve();
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(amountButton());
    // The shared amount is seeded with two decimals.
    expect(amountField()).toHaveValue('100,00');
    await user.keyboard('175{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    // The hidden third variant of the product is not in the body.
    expect(traffic.puts[0]).toEqual({
      target: LISTED_TARGET,
      amountGross: '175.00',
      detachPurchaseProfiles: false,
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('different quick amounts ask first: Cancel sends nothing, Confirm sends the PUT', async () => {
    const traffic = serve();
    const { user } = renderCell(makeProduct(quick('100.00'), quick('120.00')));

    await user.click(amountButton());
    expect(amountField()).toHaveValue('');
    await user.keyboard('150{Enter}');

    const dialog = await differConfirmDialog();
    expect(dialog).toHaveTextContent(
      tParent('differConfirm.description', { count: 2, amount: formatCurrency('150.00') }),
    );
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(amountField()).toHaveValue('150');
    // The focus goes back to the field, so the seller can fix the amount or press Escape.
    await waitFor(() => expect(amountField()).toHaveFocus());
    expect(traffic.puts).toHaveLength(0);

    await user.click(screen.getByRole('button', { name: tCostCell('saveAria') }));
    const again = await differConfirmDialog();
    await user.click(within(again).getByRole('button', { name: tParent('differConfirm.confirm') }));

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: LISTED_TARGET,
      amountGross: '150.00',
      detachPurchaseProfiles: false,
    });
    // After the confirmed save the amount button has the focus, so Tab moves to the next row.
    await waitFor(() => expect(queryAmountField()).toBeNull());
    await waitFor(() => expect(amountButton()).toHaveFocus());
  });

  it('after a save it shows the previous display, busy, never the typed amount, until the row changes', async () => {
    serve([saved(2)]);
    const product = makeProduct(quick('100.00'), quick('100.00'));
    const { user, rerender } = renderCell(product);

    await user.click(amountButton());
    await user.keyboard('175{Enter}');

    await waitFor(() => expect(amountButton()).toHaveAttribute('aria-busy', 'true'));
    expect(amountButton()).toHaveTextContent(formatCurrency('100.00'));
    expect(screen.queryByText(formatCurrency('175.00'))).toBeNull();

    // The list refetched: the row lists new variants.
    rerender(cellTree(makeProduct(quick('175.00'), quick('175.00'))));
    expect(amountButton()).toHaveTextContent(formatCurrency('175.00'));
    expect(amountButton()).not.toHaveAttribute('aria-busy');
  });

  it('shows no busy state when the save changed nothing', async () => {
    const traffic = serve([saved(0)]);
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(amountButton());
    await user.keyboard('175{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    await waitFor(() => expect(queryAmountField()).toBeNull());
    expect(amountButton()).not.toHaveAttribute('aria-busy');
  });

  it('equal quick amounts retyped send nothing', async () => {
    const traffic = serve();
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(amountButton());
    await user.keyboard('100{Enter}');

    await waitFor(() => expect(queryAmountField()).toBeNull());
    expect(amountButton()).toHaveFocus();
    expect(traffic.puts).toHaveLength(0);
  });

  it('a listed variant without a quick amount still sends', async () => {
    const traffic = serve();
    const { user } = renderCell(makeProduct(quick('100.00'), MISSING));

    await user.click(amountButton());
    await user.keyboard('100{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: LISTED_TARGET,
      amountGross: '100.00',
      detachPurchaseProfiles: false,
    });
  });

  it('a field reopened before the row refetched still sends the old amount', async () => {
    const traffic = serve([saved(2), saved(2)]);
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(amountButton());
    await user.keyboard('175{Enter}');
    await waitFor(() => expect(amountButton()).toHaveAttribute('aria-busy', 'true'));

    // The row still lists the quick amounts the save replaced: retyping them may undo that save.
    await user.click(amountButton());
    await user.keyboard('100{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(2));
    expect(traffic.puts[1]).toEqual({
      target: LISTED_TARGET,
      amountGross: '100.00',
      detachPurchaseProfiles: false,
    });
  });

  it("the popover sends nothing for the listed amount under each own rate or the variants' rate", async () => {
    const traffic = serve();
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(detailsButton());
    const field = await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });
    await user.clear(field);
    await user.type(field, '100');
    expect(vatSelect()).toHaveTextContent(tParent('vatEachOwn'));
    await user.click(popoverSave());
    expect(traffic.puts).toHaveLength(0);

    // The rate every listed variant already holds changes nothing either.
    await pickVatRate(user, '20');
    await user.click(popoverSave());
    expect(traffic.puts).toHaveLength(0);

    await pickVatRate(user, '10');
    await user.click(popoverSave());

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    // Exactly one write: the two saves before it sent nothing.
    expect(traffic.puts).toEqual([
      {
        target: LISTED_TARGET,
        amountGross: '100.00',
        vatRate: 10,
        detachPurchaseProfiles: false,
      },
    ]);
  });

  it('clicking back into the popover field selects the listed amount, so typing replaces it', async () => {
    const traffic = serve();
    const { user } = renderCell(makeProduct(quick('90.00'), quick('90.00')));

    await user.click(detailsButton());
    const field = await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });
    await waitFor(() => expect(field).toHaveFocus());
    expect(field).toHaveValue('90,00');
    // The focus moves on to the VAT select, and a click brings it back to the field.
    await user.tab();
    expect(vatSelect()).toHaveFocus();
    await user.click(field);
    expect(field).toHaveProperty('selectionStart', 0);
    expect(field).toHaveProperty('selectionEnd', '90,00'.length);
    await user.keyboard('95');
    await user.click(popoverSave());

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: LISTED_TARGET,
      amountGross: '95.00',
      detachPurchaseProfiles: false,
    });
  });

  it('after a popover save changed the amounts, the old amount retyped in the row is sent', async () => {
    const traffic = serve([saved(2), saved(2)]);
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(detailsButton());
    const field = await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });
    await user.clear(field);
    await user.type(field, '175');
    await user.click(popoverSave());
    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(queryAmountField()).toBeNull());

    // The row still lists 100.00 until the list refetches: retyping it may undo the save.
    await user.click(amountButton());
    await user.keyboard('100{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(2));
    expect(traffic.puts[1]).toEqual({
      target: LISTED_TARGET,
      amountGross: '100.00',
      detachPurchaseProfiles: false,
    });
  });

  it('after a row save changed the amounts, the popover sends the old amount retyped', async () => {
    const traffic = serve([saved(2), saved(2)]);
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(amountButton());
    await user.keyboard('175{Enter}');
    await waitFor(() => expect(amountButton()).toHaveAttribute('aria-busy', 'true'));

    await user.click(detailsButton());
    const field = await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });
    await user.clear(field);
    await user.type(field, '100');
    expect(vatSelect()).toHaveTextContent(tParent('vatEachOwn'));
    await user.click(popoverSave());

    await waitFor(() => expect(traffic.puts).toHaveLength(2));
    expect(traffic.puts[1]).toEqual({
      target: LISTED_TARGET,
      amountGross: '100.00',
      detachPurchaseProfiles: false,
    });
  });

  it('after "write to all" changed the amounts, the old amount retyped is sent', async () => {
    const traffic = serve([
      conflict({ profileIds: [PROFILE_ID], conflictingVariantCount: 1, targetVariantCount: 2 }),
      saved(2),
      saved(2),
    ]);
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(amountButton());
    await user.keyboard('175{Enter}');
    const dialog = await screen.findByRole('dialog', { name: tConflict('product.title') });
    await user.click(within(dialog).getByRole('button', { name: tConflict('writeToAll') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(queryAmountField()).toBeNull());
    expect(traffic.puts).toHaveLength(2);

    await user.click(amountButton());
    await user.keyboard('100{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(3));
    expect(traffic.puts[2]).toEqual({
      target: LISTED_TARGET,
      amountGross: '100.00',
      detachPurchaseProfiles: false,
    });
  });

  it('while the products list refetches, the listed amount retyped is sent from the row and the popover', async () => {
    const traffic = serve([saved(0)]);
    const queryClient = createTestQueryClient();
    // A list refetch that a write elsewhere on the page started (a variant sub-row, the bulk
    // dialog): the row may still list amounts that write changed.
    const listFetch = hold();
    void queryClient.prefetchQuery({
      queryKey: [...productKeys.lists(ORG_ID, STORE_ID), { page: 1 }],
      queryFn: async () => {
        await listFetch.promise;
        return null;
      },
    });
    const { user } = render(cellTree(makeProduct(quick('100.00'), quick('100.00'))), {
      queryClient,
    });

    await user.click(amountButton());
    await user.keyboard('100{Enter}');
    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    await waitFor(() => expect(queryAmountField()).toBeNull());

    await user.click(detailsButton());
    const field = await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });
    await user.clear(field);
    await user.type(field, '100');
    await user.click(popoverSave());

    await waitFor(() => expect(traffic.puts).toHaveLength(2));
    expect(traffic.puts[1]).toEqual({
      target: LISTED_TARGET,
      amountGross: '100.00',
      detachPurchaseProfiles: false,
    });
    listFetch.release();
  });

  it('blur keeps a changed draft; "-150" + Enter is refused and sends nothing', async () => {
    const traffic = serve();
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(amountButton());
    await user.keyboard('175');
    await user.click(screen.getByRole('button', { name: 'Outside' }));
    expect(amountField()).toHaveValue('175');

    await user.clear(amountField());
    await user.type(amountField(), '-150{Enter}');
    expect(amountField()).toHaveAttribute('aria-invalid', 'true');
    expect(amountField()).toHaveAccessibleDescription(tPopover('amountInvalid'));
    expect(traffic.puts).toHaveLength(0);
  });

  it('a 13-digit barcode + Enter is refused with the too-large message and sends nothing', async () => {
    const traffic = serve();
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(amountButton());
    await user.clear(amountField());
    await user.type(amountField(), '8690000000017{Enter}');

    expect(amountField()).toHaveAttribute('aria-invalid', 'true');
    expect(amountField()).toHaveAccessibleDescription(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(screen.getByRole('alert')).toHaveTextContent(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(traffic.puts).toHaveLength(0);
  });

  it('a field issue the web does not map shows the generic field message', async () => {
    serve([
      {
        status: 422,
        body: validationApiError([{ field: 'target.variantIds', code: 'SOMETHING_NEW' }]).problem,
      },
    ]);
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(amountButton());
    await user.keyboard('175{Enter}');

    expect(await screen.findByRole('alert')).toHaveTextContent(tQuickErrors('INVALID_FIELD'));
    expect(amountField()).toHaveValue('175');
  });

  it('more listed variants than one write accepts: refused with the variant cap message, nothing sent', async () => {
    const traffic = serve();
    const { user } = renderCell(overCapProduct());

    await user.click(addCostButton());
    await user.keyboard('150{Enter}');

    expect(await screen.findByRole('alert')).toHaveTextContent(tooManyVariantsText);
    expect(amountField()).toHaveAccessibleDescription(tooManyVariantsText);
    expect(traffic.puts).toHaveLength(0);
  });

  it('the popover save over the variant cap shows the same message and sends nothing', async () => {
    const traffic = serve();
    const { user } = renderCell(overCapProduct());

    await user.click(detailsButton());
    await user.type(
      await screen.findByRole('textbox', { name: tCostCell('purchaseInput') }),
      '150',
    );
    await user.click(popoverSave());

    expect(await screen.findByRole('alert')).toHaveTextContent(tooManyVariantsText);
    expect(traffic.puts).toHaveLength(0);
  });

  it('picking a profile over the variant cap closes the popover, shows the same message and attaches nothing', async () => {
    serve();
    const attachBodies: unknown[] = [];
    server.use(
      http.get(ALL_PROFILES_URL, () =>
        HttpResponse.json({ data: [PROFILE], meta: { nextCursor: null, hasMore: false } }),
      ),
      http.post(ATTACH_URL, async ({ request }) => {
        attachBodies.push(await request.json());
        return HttpResponse.json({ attached: 1, changedVariantCount: 1 });
      }),
    );
    const { user } = renderCell(overCapProduct());

    await user.click(detailsButton());
    await user.click(await screen.findByRole('option', { name: /Supplier price/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent(tooManyVariantsText);
    expect(queryAmountField()).toBeNull();
    expect(addCostButton()).toHaveAccessibleDescription(tooManyVariantsText);
    // Lets a request fired by the pick reach the handler before the check.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(attachBodies).toEqual([]);
  });

  it('a refused pick on a partly costed row describes the amount by the refusal and the missing chip', async () => {
    serve();
    server.use(
      http.get(ALL_PROFILES_URL, () =>
        HttpResponse.json({ data: [PROFILE], meta: { nextCursor: null, hasMore: false } }),
      ),
    );
    const costed = makeVariantSummary({ id: 'variant-costed', ...quick('90.00') });
    const big = overCapProduct();
    const missingCount = big.variants.length - 1;
    const { user } = renderCell({
      ...big,
      variants: [costed, ...big.variants.slice(1)],
      missingCostVariantCount: missingCount,
    });

    await user.click(detailsButton());
    await user.click(await screen.findByRole('option', { name: /Supplier price/ }));

    expect(await screen.findByRole('alert')).toHaveTextContent(tooManyVariantsText);
    expect(amountButton()).toHaveAccessibleDescription(
      `${tooManyVariantsText} ${tParent('missingChip', { count: missingCount })}`,
    );
  });

  // On a phone the opened field, its confirm and the details button can sit off-screen.
  it('opening the field scrolls its controls into view once, to the nearest edge', async () => {
    const scroll = spyOnScrollIntoView();
    try {
      const { user, container } = renderCell(makeProduct(quick('100.00'), quick('100.00')));
      expect(scroll.calls).toHaveLength(0);

      await user.click(amountButton());

      expect(scroll.calls).toHaveLength(1);
      expect(scroll.calls[0]?.options).toEqual({ block: 'nearest', inline: 'nearest' });
      const target = scroll.targetAt(0);
      // The cell's own root, mounted straight into the container: no wider ancestor
      // (the products table wraps the cell in its own cell class).
      expect(target.parentElement).toBe(container);
      expect(target).toContainElement(amountField());
      expect(target).toContainElement(screen.getByRole('button', { name: tCostCell('saveAria') }));
      expect(target).toContainElement(detailsButton());
    } finally {
      scroll.restore();
    }
  });

  it('typing and Escape do not scroll again; reopening the field does', async () => {
    const scroll = spyOnScrollIntoView();
    try {
      const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

      await user.click(amountButton());
      await user.keyboard('175');
      expect(scroll.calls).toHaveLength(1);
      await user.keyboard('{Escape}');
      expect(queryAmountField()).toBeNull();
      expect(scroll.calls).toHaveLength(1);

      await user.click(amountButton());
      expect(scroll.calls).toHaveLength(2);
      expect(scroll.targetAt(1)).toContainElement(amountField());
    } finally {
      scroll.restore();
    }
  });

  it('a read-only cell never scrolls; a writable one does when its field opens', async () => {
    const scroll = spyOnScrollIntoView();
    try {
      const { user, unmount } = renderCell(makeProduct(quick('120.00'), quick('180.00')), {
        canWrite: false,
      });
      await user.click(screen.getByText(formatCurrency('120.00')));
      expect(queryAmountField()).toBeNull();
      expect(scroll.calls).toHaveLength(0);

      unmount();
      renderCell(makeProduct(quick('120.00'), quick('180.00')));
      await user.click(amountButton());
      expect(scroll.calls).toHaveLength(1);
    } finally {
      scroll.restore();
    }
  });

  it('cancelling the differ confirm hands the focus back to the field without a new scroll', async () => {
    const traffic = serve();
    const scroll = spyOnScrollIntoView();
    try {
      const { user } = renderCell(makeProduct(quick('100.00'), quick('120.00')));

      await user.click(amountButton());
      expect(scroll.calls).toHaveLength(1);
      await user.keyboard('150{Enter}');
      const dialog = await differConfirmDialog();
      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() => expect(amountField()).toHaveFocus());
      expect(scroll.calls).toHaveLength(1);
      expect(traffic.puts).toHaveLength(0);
    } finally {
      scroll.restore();
    }
  });
});

describe('ParentRowCostCell conflict and VAT', () => {
  it('409 with one profile and equal counts offers the profile update; the preview names a listed variant', async () => {
    const traffic = serve([
      conflict({
        profileIds: [PROFILE_ID],
        conflictingVariantCount: 2,
        targetVariantCount: 2,
        allLinksSingleQuantity: true,
      }),
    ]);
    const { user } = renderCell(makeProduct(FROM_PROFILE, FROM_PROFILE));

    await user.click(amountButton());
    await user.keyboard('150{Enter}');

    const dialog = await screen.findByRole('dialog', { name: tConflict('product.title') });
    expect(
      await within(dialog).findByRole('button', { name: tConflict('updateProfile') }),
    ).toBeInTheDocument();
    await waitFor(() => expect(traffic.previews).toHaveLength(1));
    expect(traffic.previews[0]).toEqual({
      kind: 'COST_PROFILE_EDIT',
      profileId: PROFILE_ID,
      originVariantId: VARIANT_A,
    });
  });

  it('409 with unequal counts does not offer the profile update', async () => {
    serve([
      conflict({
        profileIds: [PROFILE_ID],
        conflictingVariantCount: 1,
        targetVariantCount: 2,
        allLinksSingleQuantity: true,
      }),
    ]);
    const { user } = renderCell(makeProduct(FROM_PROFILE, MISSING));

    await user.click(amountButton());
    await user.keyboard('150{Enter}');

    const dialog = await screen.findByRole('dialog', { name: tConflict('product.title') });
    expect(within(dialog).getByRole('button', { name: tConflict('writeToAll') })).toBeVisible();
    expect(within(dialog).queryByRole('button', { name: tConflict('updateProfile') })).toBeNull();
  });

  it('Cancel in the conflict dialog keeps the typed amount and focuses the field', async () => {
    const traffic = serve([
      conflict({ profileIds: [PROFILE_ID], conflictingVariantCount: 1, targetVariantCount: 2 }),
    ]);
    const { user } = renderCell(makeProduct(FROM_PROFILE, MISSING));

    await user.click(amountButton());
    await user.keyboard('150{Enter}');
    const dialog = await screen.findByRole('dialog', { name: tConflict('product.title') });
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(amountField()).toHaveFocus());
    expect(amountField()).toHaveValue('150');
    expect(traffic.puts).toHaveLength(1);
  });

  it.each<{
    path: string;
    dismiss: (user: ReturnType<typeof render>['user'], dialog: HTMLElement) => Promise<void>;
  }>([
    { path: 'Escape', dismiss: (user) => user.keyboard('{Escape}') },
    {
      path: 'the close button',
      dismiss: (user, dialog) =>
        user.click(within(dialog).getByRole('button', { name: tCommon('close') })),
    },
    {
      path: 'a click outside',
      // The modal sets pointer-events: none on the page, so this click skips user-event's
      // pointer-events check. Radix reads the pointerdown on the body as an outside click.
      dismiss: () =>
        userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(document.body),
    },
  ])(
    '$path closes the conflict dialog and keeps the typed amount like Cancel',
    async ({ dismiss }) => {
      const traffic = serve([
        conflict({ profileIds: [PROFILE_ID], conflictingVariantCount: 1, targetVariantCount: 2 }),
      ]);
      const { user } = renderCell(makeProduct(FROM_PROFILE, MISSING));

      await user.click(amountButton());
      await user.keyboard('150{Enter}');
      const dialog = await screen.findByRole('dialog', { name: tConflict('product.title') });
      await dismiss(user, dialog);

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(amountField()).toHaveFocus());
      expect(amountField()).toHaveValue('150');
      expect(traffic.puts).toHaveLength(1);
    },
  );

  it('write to all leaves edit mode with the focus on the amount button', async () => {
    const traffic = serve([
      conflict({ profileIds: [PROFILE_ID], conflictingVariantCount: 1, targetVariantCount: 2 }),
      saved(2),
    ]);
    const { user } = renderCell(makeProduct(FROM_PROFILE, MISSING));

    await user.click(amountButton());
    await user.keyboard('150{Enter}');
    const dialog = await screen.findByRole('dialog', { name: tConflict('product.title') });
    await user.click(within(dialog).getByRole('button', { name: tConflict('writeToAll') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(queryAmountField()).toBeNull());
    await waitFor(() => expect(amountButton()).toHaveFocus());
    // Like every other save, the cell is busy until the row's variants change.
    expect(amountButton()).toHaveAttribute('aria-busy', 'true');
    expect(traffic.puts).toHaveLength(2);
  });

  it('"write to all" on a conflict the popover raised keeps the field left open with its amount', async () => {
    const traffic = serve([
      conflict({ profileIds: [PROFILE_ID], conflictingVariantCount: 1, targetVariantCount: 2 }),
      saved(2),
    ]);
    const { user } = renderCell(makeProduct(FROM_PROFILE, MISSING));

    // The field stays open with an unsaved amount while the popover opens and saves.
    await user.click(amountButton());
    await user.keyboard('200');
    await user.click(detailsButton());
    const popover = await screen.findByRole('dialog', { name: tParent('popoverTitle') });
    const popoverField = within(popover).getByRole('textbox', {
      name: tCostCell('purchaseInput'),
    });
    await user.click(popoverField);
    await user.keyboard('175');
    await user.click(popoverSave());
    const dialog = await screen.findByRole('dialog', { name: tConflict('product.title') });
    await user.click(within(dialog).getByRole('button', { name: tConflict('writeToAll') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(traffic.puts).toHaveLength(2);
    expect(traffic.puts[1]).toEqual({
      target: LISTED_TARGET,
      amountGross: '175.00',
      detachPurchaseProfiles: true,
    });
    // The popover's write never touches the field: it stays open with the seller's amount.
    expect(amountField()).toHaveValue('200');
    await waitFor(() => expect(amountField()).toHaveFocus());
  });

  it('422 VAT opens the popover with the amount and the VAT select marked; a picked rate is sent', async () => {
    const traffic = serve([VAT_REQUIRED, saved(2)]);
    const { user } = renderCell(makeProduct(MISSING, MISSING));

    await user.click(addCostButton());
    await user.keyboard('80,5{Enter}');

    // The typed amount is re-seeded in the popover with two decimals.
    expect(await screen.findByRole('textbox', { name: tCostCell('purchaseInput') })).toHaveValue(
      '80,50',
    );
    expect(vatSelect()).toHaveAttribute('aria-invalid', 'true');
    expect(vatSelect()).toHaveAccessibleDescription(tQuickErrors('QUICK_COST_VAT_RATE_REQUIRED'));
    expect(screen.getByRole('alert')).toHaveTextContent(
      tQuickErrors('QUICK_COST_VAT_RATE_REQUIRED'),
    );
    // "Each variant's own rate" is what was just refused: it is not offered again, also
    // after a rate is picked.
    await openVatSelect(user);
    expect(eachOwnOption()).toBeNull();
    await user.click(screen.getByRole('option', { name: tVatRates('1') }));
    await openVatSelect(user);
    expect(eachOwnOption()).toBeNull();
    await user.click(screen.getByRole('option', { name: tVatRates('10') }));
    await user.click(popoverSave());

    await waitFor(() => expect(traffic.puts).toHaveLength(2));
    expect(traffic.puts[0]).toEqual({
      target: LISTED_TARGET,
      amountGross: '80.50',
      detachPurchaseProfiles: false,
    });
    expect(traffic.puts[1]).toEqual({
      target: LISTED_TARGET,
      amountGross: '80.50',
      vatRate: 10,
      detachPurchaseProfiles: false,
    });
  });

  it('409, write to all, 422 VAT: the popover opens and its save sends the detach answer once', async () => {
    const traffic = serve([
      conflict({ profileIds: [PROFILE_ID], conflictingVariantCount: 1, targetVariantCount: 2 }),
      VAT_REQUIRED,
      saved(2),
    ]);
    const { user } = renderCell(makeProduct(FROM_PROFILE, MISSING));

    await user.click(amountButton());
    await user.keyboard('80,5{Enter}');
    const dialog = await screen.findByRole('dialog', { name: tConflict('product.title') });
    await user.click(within(dialog).getByRole('button', { name: tConflict('writeToAll') }));

    expect(await screen.findByRole('textbox', { name: tCostCell('purchaseInput') })).toHaveValue(
      '80,50',
    );
    expect(screen.queryByRole('dialog', { name: tConflict('product.title') })).toBeNull();
    expect(vatSelect()).toHaveAttribute('aria-invalid', 'true');
    // Sending "each variant's own rate" again would be refused again and drop the answer.
    await openVatSelect(user);
    expect(eachOwnOption()).toBeNull();
    await user.click(screen.getByRole('option', { name: tVatRates('10') }));
    await user.click(popoverSave());

    await waitFor(() => expect(traffic.puts).toHaveLength(3));
    expect(traffic.puts[1]).toEqual({
      target: LISTED_TARGET,
      amountGross: '80.50',
      detachPurchaseProfiles: true,
    });
    expect(traffic.puts[2]).toEqual({
      target: LISTED_TARGET,
      amountGross: '80.50',
      vatRate: 10,
      detachPurchaseProfiles: true,
    });
    expect(screen.queryByRole('dialog', { name: tConflict('product.title') })).toBeNull();
  });

  it('a closed popover drops the carried answer: the next popover save sends detach false', async () => {
    const traffic = serve([
      conflict({ profileIds: [PROFILE_ID], conflictingVariantCount: 1, targetVariantCount: 2 }),
      VAT_REQUIRED,
      saved(2),
    ]);
    const { user } = renderCell(makeProduct(FROM_PROFILE, MISSING));

    await user.click(amountButton());
    await user.keyboard('80,5{Enter}');
    const dialog = await screen.findByRole('dialog', { name: tConflict('product.title') });
    await user.click(within(dialog).getByRole('button', { name: tConflict('writeToAll') }));
    await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });

    // Close without saving, then open the popover again from the details button.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(queryAmountField()).toBeNull());
    await user.click(detailsButton());

    await user.type(await screen.findByRole('textbox', { name: tCostCell('purchaseInput') }), '90');
    // A new opening offers "each variant's own rate" again, as its starting choice.
    expect(vatSelect()).toHaveTextContent(tParent('vatEachOwn'));
    await openVatSelect(user);
    expect(eachOwnOption()).not.toBeNull();
    await user.click(screen.getByRole('option', { name: tVatRates('10') }));
    await user.click(popoverSave());

    await waitFor(() => expect(traffic.puts).toHaveLength(3));
    expect(traffic.puts[2]).toEqual({
      target: LISTED_TARGET,
      amountGross: '90.00',
      vatRate: 10,
      detachPurchaseProfiles: false,
    });
  });

  it('a popover save over different quick amounts asks first, inside the open popover', async () => {
    const traffic = serve();
    const { user } = renderCell(makeProduct(quick('100.00'), quick('120.00')));

    await user.click(detailsButton());
    await user.type(
      await screen.findByRole('textbox', { name: tCostCell('purchaseInput') }),
      '150',
    );
    await pickVatRate(user, '10');
    await user.click(popoverSave());

    const confirm = await differConfirmDialog();
    await user.click(within(confirm).getByRole('button', { name: tCommon('cancel') }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    // The popover stays open with what was typed, and its field has the focus; nothing was sent.
    expect(amountField()).toHaveValue('150');
    await waitFor(() => expect(amountField()).toHaveFocus());
    expect(traffic.puts).toHaveLength(0);

    await user.click(popoverSave());
    const again = await differConfirmDialog();
    await user.click(within(again).getByRole('button', { name: tParent('differConfirm.confirm') }));

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: LISTED_TARGET,
      amountGross: '150.00',
      vatRate: 10,
      detachPurchaseProfiles: false,
    });
  });

  it("a popover save under each variant's own rate answered 422 VAT stops offering that choice", async () => {
    const traffic = serve([VAT_REQUIRED, saved(2)]);
    const { user } = renderCell(makeProduct(MISSING, MISSING));

    await user.click(detailsButton());
    await user.type(
      await screen.findByRole('textbox', { name: tCostCell('purchaseInput') }),
      '80,5',
    );
    expect(vatSelect()).toHaveTextContent(tParent('vatEachOwn'));
    await user.click(popoverSave());

    await waitFor(() => expect(vatSelect()).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getByRole('alert')).toHaveTextContent(
      tQuickErrors('QUICK_COST_VAT_RATE_REQUIRED'),
    );
    await openVatSelect(user);
    expect(eachOwnOption()).toBeNull();
    // The former 18% is no longer a current rate, so the list does not offer it.
    expect(screen.queryByRole('option', { name: tPopover('vatOption', { rate: 18 }) })).toBeNull();
    await user.click(screen.getByRole('option', { name: tVatRates('20') }));
    await user.click(popoverSave());

    await waitFor(() => expect(traffic.puts).toHaveLength(2));
    expect(traffic.puts[0]).toEqual({
      target: LISTED_TARGET,
      amountGross: '80.50',
      detachPurchaseProfiles: false,
    });
    expect(traffic.puts[1]).toEqual({
      target: LISTED_TARGET,
      amountGross: '80.50',
      vatRate: 20,
      detachPurchaseProfiles: false,
    });
  });

  it('a popover amount the form refuses is announced and sends nothing', async () => {
    const traffic = serve();
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(detailsButton());
    const field = await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });
    await user.clear(field);
    await user.type(field, '-150');
    await user.click(popoverSave());

    expect(await screen.findByRole('alert')).toHaveTextContent(tPopover('amountInvalid'));
    expect(amountField()).toHaveAccessibleDescription(tPopover('amountInvalid'));
    expect(traffic.puts).toHaveLength(0);
  });

  it('a 13-digit barcode in the popover is refused with the too-large message and sends nothing', async () => {
    const traffic = serve();
    const { user } = renderCell(makeProduct(quick('100.00'), quick('100.00')));

    await user.click(detailsButton());
    const field = await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });
    await user.clear(field);
    await user.type(field, '8690000000017');
    await user.click(popoverSave());

    expect(await screen.findByRole('alert')).toHaveTextContent(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(field).toHaveAttribute('aria-invalid', 'true');
    expect(field).toHaveAccessibleDescription(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(traffic.puts).toHaveLength(0);
  });
});

describe('ParentRowCostCell picker searches on the server', () => {
  const BAYRAK = makeCostProfile({
    id: 'cccccccc-cccc-cccc-cccc-cccccccccccc',
    organizationId: ORG_ID,
    storeId: STORE_ID,
    name: 'Bayrak 100x150',
    amountGross: '55.00',
    vatRate: 20,
  });

  interface PickerTraffic {
    /** The `q` of every picker list request; null for a request without one. */
    searches: (string | null)[];
    attaches: unknown[];
  }

  // The store list answers PROFILE; a search for "bayrak" answers BAYRAK, held by `gate`.
  function servePicker(
    options: { gate?: Promise<void>; attachGate?: Promise<void>; hasMore?: boolean } = {},
  ): PickerTraffic {
    serve();
    const traffic: PickerTraffic = { searches: [], attaches: [] };
    server.use(
      http.get(ALL_PROFILES_URL, async ({ request }) => {
        const q = new URL(request.url).searchParams.get('q');
        traffic.searches.push(q);
        if (q === 'bayrak' && options.gate !== undefined) await options.gate;
        return HttpResponse.json({
          data: q === 'bayrak' ? [BAYRAK] : [PROFILE],
          meta: { nextCursor: null, hasMore: options.hasMore ?? false },
        });
      }),
      http.post(ATTACH_URL, async ({ request }) => {
        traffic.attaches.push(await request.json());
        if (options.attachGate !== undefined) await options.attachGate;
        return HttpResponse.json({ attached: 2, changedVariantCount: 2 });
      }),
    );
    return traffic;
  }

  const searchBox = (): HTMLElement => screen.getByPlaceholderText(tParent('applyToAllSearch'));

  it("typing sends q to the list endpoint and lists the server's results", async () => {
    const traffic = servePicker();
    const { user } = renderCell(makeProduct(MISSING, MISSING));

    await user.click(detailsButton());
    await screen.findByRole('option', { name: /Supplier price/ });
    expect(searchBox()).toHaveAttribute('maxlength', '120');
    await user.type(searchBox(), 'bayrak');

    expect(await screen.findByRole('option', { name: /Bayrak 100x150/ })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Supplier price/ })).toBeNull();
    expect(traffic.searches).toEqual([null, 'bayrak']);
  });

  it('selecting a searched profile attaches it to the listed variants with the picked profile as optimistic data', async () => {
    const attachGate = hold();
    const traffic = servePicker({ attachGate: attachGate.promise });
    // The variants' cost lists are cached (a variant popover was open before): the attach
    // grafts the picked profile into them before the server answers.
    const queryClient = createTestQueryClient();
    for (const variantId of [VARIANT_A, VARIANT_B]) {
      const key = costsKeys.variantAttachments(variantId);
      // No observer holds these entries: kept, not collected at once.
      queryClient.setQueryDefaults(key, { gcTime: 60_000 });
      queryClient.setQueryData(key, makeVariantCostProfilesResponse());
    }
    const { user } = render(cellTree(makeProduct(MISSING, MISSING)), { queryClient });

    await user.click(detailsButton());
    await screen.findByRole('option', { name: /Supplier price/ });
    await user.type(searchBox(), 'bayrak');
    await user.click(await screen.findByRole('option', { name: /Bayrak 100x150/ }));

    await waitFor(() => expect(traffic.attaches).toHaveLength(1));
    expect(traffic.attaches[0]).toEqual({
      profileIds: [BAYRAK.id],
      variantIds: [VARIANT_A, VARIANT_B],
    });
    for (const variantId of [VARIANT_A, VARIANT_B]) {
      expect(
        queryClient.getQueryData<ListVariantCostProfilesResponse>(
          costsKeys.variantAttachments(variantId),
        )?.data,
      ).toEqual([{ ...BAYRAK, linkQuantity: 1 }]);
    }
    attachGate.release();
  });

  it.each([true, false])(
    'the hint shows only when the list has more pages (hasMore %s)',
    async (hasMore) => {
      servePicker({ hasMore });
      const { user } = renderCell(makeProduct(MISSING, MISSING));

      await user.click(detailsButton());
      await screen.findByRole('option', { name: /Supplier price/ });

      if (hasMore) {
        expect(screen.getByText(tPopover('pickerMoreHint'))).toBeInTheDocument();
      } else {
        expect(screen.queryByText(tPopover('pickerMoreHint'))).toBeNull();
      }
    },
  );

  it('Enter pressed before the new results land attaches nothing', async () => {
    const gate = hold();
    const traffic = servePicker({ gate: gate.promise });
    const { user } = renderCell(makeProduct(MISSING, MISSING));

    await user.click(detailsButton());
    await screen.findByRole('option', { name: /Supplier price/ });
    await user.type(searchBox(), 'bayrak{Enter}');

    expect(screen.getByRole('option', { name: /Supplier price/ })).toHaveAttribute(
      'aria-disabled',
      'true',
    );
    expect(within(screen.getByRole('listbox')).getByRole('status')).toBeInTheDocument();
    // Past the debounce too, the old row still cannot be picked.
    await waitFor(() => expect(traffic.searches).toContain('bayrak'));
    await user.keyboard('{Enter}');
    expect(traffic.attaches).toHaveLength(0);

    gate.release();
    const bayrak = await screen.findByRole('option', { name: /Bayrak 100x150/ });
    await waitFor(() => expect(bayrak).toHaveAttribute('aria-selected', 'true'));
    await user.keyboard('{Enter}');

    await waitFor(() => expect(traffic.attaches).toHaveLength(1));
    expect(traffic.attaches[0]).toEqual({
      profileIds: [BAYRAK.id],
      variantIds: [VARIANT_A, VARIANT_B],
    });
  });

  it('a row the answer keeps listed is highlighted again once the search settles', async () => {
    // Any search but "bayrak" answers the store list again, so its row stays on screen.
    const traffic = servePicker();
    const { user } = renderCell(makeProduct(MISSING, MISSING));

    await user.click(detailsButton());
    await screen.findByRole('option', { name: /Supplier price/ });
    await user.type(searchBox(), 'supplier');
    await waitFor(() => expect(traffic.searches).toContain('supplier'));

    await waitFor(() => {
      const supplier = screen.getByRole('option', { name: /Supplier price/ });
      expect(supplier).not.toHaveAttribute('aria-disabled', 'true');
      expect(supplier).toHaveAttribute('aria-selected', 'true');
    });
    await user.keyboard('{Enter}');

    await waitFor(() => expect(traffic.attaches).toHaveLength(1));
    expect(traffic.attaches[0]).toEqual({
      profileIds: [PROFILE.id],
      variantIds: [VARIANT_A, VARIANT_B],
    });
  });
});
