import { formatCurrency } from '@pazarsync/utils';
import userEvent, { PointerEventsCheckLevel } from '@testing-library/user-event';
import { type JsonBodyType } from 'msw';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it } from 'vitest';

import {
  CostEntryCell,
  type CostEntryCellProps,
} from '@/features/costs/components/cost-entry-cell';
import {
  CostChargeBasis,
  CostProfileType,
  type ListVariantCostProfilesResponse,
} from '@/features/costs/types/cost-profile.types';
import { EM_DASH } from '@/lib/format-percent';

import trMessages from '../../../../messages/tr.json';
import { problemApiError, validationApiError } from '../../../helpers/api-error';
import { makeCostProfile, makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { hold } from '../../../helpers/hold';
import { createTestQueryClient, render, screen, waitFor, within } from '../../../helpers/render';
import { server, http, HttpResponse } from '../../../helpers/msw';
import { whileOfflineRendered } from '../../../helpers/offline';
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
const tVatRates = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.vatRates',
});
const tQuickErrors = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickCost.errors',
});
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });
const tNetwork = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.networkStatus',
});
const tClearConfirm = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickClearConfirm',
});

// --- Constants ---

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const VARIANT_ID = 'variant-uuid-001';
const PRODUCT_LABEL = 'Blue Shirt';
const API = `http://localhost:3001/v1/organizations/${ORG_ID}`;
const QUICK_COSTS_URL = `${API}/quick-costs`;
const QUICK_CLEAR_URL = `${API}/quick-costs/clear`;
const VARIANT_URL = `${API}/variants/${VARIANT_ID}/cost-profiles`;
const ALL_PROFILES_URL = `${API}/cost-profiles`;
const PROFILE_URL = `${API}/cost-profiles/profile-uuid-001`;
const VARIANT_TARGET = { kind: 'VARIANTS', variantIds: [VARIANT_ID] };
// The host list query that carries the row's quick amount.
const ROW_QUERY_KEY = ['cost-entry-cell-test', 'rows'] as const;

const PURCHASE_PROFILE = makeCostProfile({
  id: 'profile-uuid-001',
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Purchase Profile',
  amountGross: '25.00',
  vatRate: 18,
});

// A variant whose purchase cost is a quick amount of 150.00 at 20 percent.
const QUICK_ONLY: CostEntryCellProps = {
  orgId: ORG_ID,
  storeId: STORE_ID,
  variantId: VARIANT_ID,
  isMissing: false,
  currentCostTry: '150.00',
  profileCount: 1,
  quickAmount: { amountGross: '150.00', vatRate: 20 },
  rowQueryKey: ROW_QUERY_KEY,
  canWrite: true,
  productLabel: PRODUCT_LABEL,
};

// A variant whose purchase cost comes from a shared profile (no quick amount).
const FROM_PROFILE: Partial<CostEntryCellProps> = {
  isMissing: false,
  currentCostTry: '25.00',
  profileCount: 1,
  quickAmount: null,
};

// An extra expense charged once per order: in no unit total.
const PER_ORDER_PROFILE = makeCostProfile({
  id: 'profile-uuid-003',
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Shipping Bag',
  type: CostProfileType.OTHER,
  chargeBasis: CostChargeBasis.PER_ORDER,
  amountGross: '4.00',
  vatRate: 20,
});

// The costs behind a quick amount of 150.00 and that expense, as the backend sums them.
const QUICK_AND_PER_ORDER = makeVariantCostProfilesResponse({
  data: [PER_ORDER_PROFILE],
  quickAmount: { amountGross: '150.00', vatRate: 20 },
  currentCostTry: '150.00',
  perOrderCostTry: '4.00',
  defaultQuickVatRate: 20,
});

// A variant with no cost at all.
const MISSING: Partial<CostEntryCellProps> = {
  isMissing: true,
  currentCostTry: null,
  profileCount: 0,
  quickAmount: null,
};

// --- Server ---

interface WriteReply {
  status: number;
  body: JsonBodyType;
  /** Holds the answer until the promise resolves. */
  gate?: Promise<void>;
}

function saved(changedVariantCount = 1): WriteReply {
  return { status: 200, body: { changedVariantCount, bufferEntriesPromoted: 0 } };
}

const CONFLICT: WriteReply = {
  status: 409,
  body: problemApiError(409, 'QUICK_COST_PURCHASE_PROFILE_CONFLICT', {
    profileIds: ['profile-uuid-001'],
    allLinksSingleQuantity: true,
  }).problem,
};
const VAT_REQUIRED: WriteReply = {
  status: 422,
  body: validationApiError([{ field: 'vatRate', code: 'QUICK_COST_VAT_RATE_REQUIRED' }]).problem,
};
const BUSY: WriteReply = {
  status: 503,
  body: problemApiError(503, 'COST_WRITE_BUSY').problem,
};

interface ServeOptions {
  /** The quick-cost PUT's answers in order; the last one repeats. */
  puts?: WriteReply[];
  /** What the popover's variant read answers. */
  variant?: ListVariantCostProfilesResponse;
}

// Serves the quick-cost write, the popover's two reads and the conflict dialog's
// profile read, and records every PUT body.
function serve(options: ServeOptions = {}): { puts: unknown[] } {
  const traffic: { puts: unknown[] } = { puts: [] };
  const puts = options.puts ?? [saved()];
  server.use(
    http.put(QUICK_COSTS_URL, async ({ request }) => {
      traffic.puts.push(await request.json());
      const reply = puts[Math.min(traffic.puts.length - 1, puts.length - 1)];
      if (reply === undefined) throw new Error('No reply configured');
      if (reply.gate !== undefined) await reply.gate;
      return HttpResponse.json(reply.body, { status: reply.status });
    }),
    http.get(VARIANT_URL, () =>
      HttpResponse.json(
        options.variant ??
          makeVariantCostProfilesResponse({
            data: [PURCHASE_PROFILE],
            currentCostTry: '25.00',
            defaultQuickVatRate: 20,
          }),
      ),
    ),
    http.get(ALL_PROFILES_URL, () =>
      HttpResponse.json({ data: [], meta: { nextCursor: null, hasMore: false } }),
    ),
    http.get(PROFILE_URL, () => HttpResponse.json(PURCHASE_PROFILE)),
  );
  return traffic;
}

// --- Render helpers ---

function cellTree(overrides: Partial<CostEntryCellProps> = {}): React.ReactElement {
  return (
    <>
      <CostEntryCell {...QUICK_ONLY} {...overrides} />
      <button type="button">Outside</button>
    </>
  );
}

function renderCell(overrides: Partial<CostEntryCellProps> = {}): ReturnType<typeof render> {
  return render(cellTree(overrides));
}

// The costed face: named by the edit label.
const amountButton = (): HTMLElement =>
  screen.getByRole('button', { name: tCostCell('editAria', { product: PRODUCT_LABEL }) });
// The missing face: named by its visible add-cost label first (WCAG 2.5.3).
const addCostButton = (): HTMLElement =>
  screen.getByRole('button', { name: tCostCell('addCostAria', { product: PRODUCT_LABEL }) });
const detailsButton = (): HTMLElement =>
  screen.getByRole('button', { name: tCostCell('detailsAria', { product: PRODUCT_LABEL }) });
const cellInput = (): HTMLElement =>
  screen.getByRole('textbox', { name: tCostCell('purchaseInput') });
const queryCellInput = (): HTMLElement | null =>
  screen.queryByRole('textbox', { name: tCostCell('purchaseInput') });
const confirmButton = (): HTMLElement =>
  screen.getByRole('button', { name: tCostCell('saveAria') });
const vatSelect = (): HTMLElement => screen.getByRole('combobox', { name: tPopover('vatLabel') });

/**
 * Opens the in-cell field and types `text` over its selected seed (adds no Enter itself).
 * No clear and no click into the field, so an appended amount would show up here.
 */
async function typeInCell(user: ReturnType<typeof render>['user'], text: string): Promise<void> {
  await user.click(amountButton());
  await user.keyboard(text);
}

/** On a costed row, opens the field, types 150 + Enter and waits for the conflict dialog. */
async function openConflictFromCell(user: ReturnType<typeof render>['user']): Promise<HTMLElement> {
  await user.click(amountButton());
  await user.type(cellInput(), '150{Enter}');
  return screen.findByRole('dialog', { name: tConflict('single.title', { count: 1 }) });
}

// --- Tests ---

describe('CostEntryCell display', () => {
  it('a missing row shows the add-cost button, a costed row its amount', () => {
    const { unmount } = renderCell(MISSING);
    expect(addCostButton()).toHaveTextContent(tCostCell('addCost'));

    unmount();
    renderCell();
    expect(amountButton()).toHaveTextContent(formatCurrency('150.00'));
    expect(amountButton()).not.toHaveTextContent(tCostCell('addCost'));
  });

  it('the add-cost button is named by its visible label in both tones, never by the edit label', () => {
    const editName = tCostCell('editAria', { product: PRODUCT_LABEL });
    const { unmount } = renderCell(MISSING);
    expect(addCostButton()).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: editName })).toBeNull();

    unmount();
    renderCell({ ...MISSING, missingTone: 'alert' });
    expect(addCostButton()).toHaveTextContent(tCostCell('addCost'));
    expect(screen.queryByRole('button', { name: editName })).toBeNull();
  });

  it('shows the profile count chip only when more than one listed profile is attached', () => {
    // Two shared profiles, no quick amount.
    const { unmount } = renderCell({ ...FROM_PROFILE, profileCount: 2 });
    expect(screen.getByText('2')).toBeInTheDocument();
    unmount();

    // A quick amount and one extra expense: profileCount 2 counts the quick amount's hidden
    // own profile, the popover lists one profile, so no chip.
    const second = renderCell({ profileCount: 2 });
    expect(screen.queryByText('2')).toBeNull();
    expect(screen.queryByText('1')).toBeNull();
    second.unmount();

    // A quick amount and two extra expenses: the chip says 2, as the popover does.
    renderCell({ profileCount: 3 });
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.queryByText('3')).toBeNull();
  });

  it('a member who cannot write sees the amount as text and a details button; a missing row only text', async () => {
    const { user, unmount } = renderCell({ canWrite: false });
    expect(screen.getByText(formatCurrency('150.00'))).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: tCostCell('editAria', { product: PRODUCT_LABEL }) }),
    ).toBeNull();
    // The details button (same touch target as the writer face) and the harness's Outside button.
    expect(detailsButton()).toHaveClass('pointer-coarse:size-11');
    expect(screen.getAllByRole('button')).toHaveLength(2);
    await user.click(screen.getByText(formatCurrency('150.00')));
    expect(queryCellInput()).toBeNull();

    unmount();
    const missing = renderCell({ ...MISSING, canWrite: false });
    expect(screen.getByText(tCostCell('missingReadOnly'))).toBeInTheDocument();
    expect(screen.getAllByRole('button')).toHaveLength(1); // the harness's Outside button
    missing.unmount();

    // An extra expense alone: the backend sends its total, yet the row has no purchase
    // cost, so the viewer reads the missing text and never the total.
    renderCell({ ...MISSING, canWrite: false, currentCostTry: '4.00', profileCount: 1 });
    expect(screen.getByText(tCostCell('missingReadOnly'))).toBeInTheDocument();
    expect(screen.queryByText(formatCurrency('4.00'))).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });

  it('a member who cannot write sees the count chip as a writer does', () => {
    renderCell({ canWrite: false, profileCount: 3 });
    expect(screen.getByText('2')).toBeInTheDocument();
    expect(screen.queryByText('3')).toBeNull();
  });

  it('with align end the profile count chip comes before the amount and the details button follows the amount', () => {
    renderCell({ profileCount: 3, align: 'end' });
    const amountRelativeToChip = screen.getByText('2').compareDocumentPosition(amountButton());
    expect(amountRelativeToChip & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(amountButton().nextElementSibling).toBe(detailsButton());
  });

  it('with align end a member who cannot write sees the chip before the amount', () => {
    renderCell({ canWrite: false, profileCount: 3, align: 'end' });
    const amount = screen.getByText(formatCurrency('150.00'));
    const amountRelativeToChip = screen.getByText('2').compareDocumentPosition(amount);
    expect(amountRelativeToChip & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // The amount is one span, so the details button is its next element.
    expect(amount.nextElementSibling).toBe(detailsButton());
  });

  it('without align the chip still follows the amount', () => {
    const { unmount } = renderCell({ profileCount: 3 });
    const amountRelativeToChip = screen.getByText('2').compareDocumentPosition(amountButton());
    expect(amountRelativeToChip & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
    unmount();

    renderCell({ canWrite: false, profileCount: 3 });
    const amount = screen.getByText(formatCurrency('150.00'));
    const readOnlyAmountRelativeToChip = screen.getByText('2').compareDocumentPosition(amount);
    expect(readOnlyAmountRelativeToChip & Node.DOCUMENT_POSITION_PRECEDING).toBeTruthy();
  });

  it('the profile count chip names its count for screen readers', () => {
    renderCell({ profileCount: 3 });
    const label = screen.getByText(tCostCell('profileCount', { count: 2 }));
    expect(label).toHaveClass('sr-only');
    const digit = screen.getByText('2');
    expect(digit).toHaveAttribute('aria-hidden', 'true');
    expect(label.parentElement).toContainElement(digit);
  });

  it('mounts no dialog while there is no conflict', () => {
    renderCell();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('carries the touch target and width classes', async () => {
    const { user } = renderCell();
    expect(amountButton()).toHaveClass('pointer-coarse:h-11');
    expect(detailsButton()).toHaveClass('pointer-coarse:size-11');

    await user.click(amountButton());
    // MoneyInput puts the className on the wrapper around the input.
    expect(cellInput().parentElement).toHaveClass('max-w-input-price');
    expect(confirmButton()).toHaveClass('pointer-coarse:size-11');
  });
});

describe('CostEntryCell direct entry', () => {
  it('a quick-only row seeds the field and saves the typed amount without a VAT rate', async () => {
    const traffic = serve();
    const { user } = renderCell();

    await user.click(amountButton());
    // The saved amount is seeded with two decimals.
    expect(cellInput()).toHaveValue('150,00');

    // No clear and no click into the field: the seed is selected on entry, so the
    // typed amount replaces it instead of being appended to it.
    await user.keyboard('175{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '175.00',
      detachPurchaseProfiles: false,
    });
  });

  it('a row whose cost comes from a profile opens an empty field; a 409 opens the conflict dialog', async () => {
    serve({ puts: [CONFLICT] });
    const { user } = renderCell(FROM_PROFILE);

    await user.click(amountButton());
    expect(cellInput()).toHaveValue('');
    await user.type(cellInput(), '150{Enter}');

    expect(
      await screen.findByRole('dialog', { name: tConflict('single.title', { count: 1 }) }),
    ).toBeVisible();
    // The field stays under the modal (hidden from the tree) with the typed amount.
    expect(
      screen.getByRole('textbox', { name: tCostCell('purchaseInput'), hidden: true }),
    ).toHaveValue('150');
  });

  it('after a save it shows the previous total, busy, never the typed amount, until the row changes', async () => {
    serve({ puts: [saved(1)] });
    const { user, rerender } = renderCell();

    await typeInCell(user, '175{Enter}');

    await waitFor(() => expect(amountButton()).toHaveAttribute('aria-busy', 'true'));
    expect(amountButton()).toHaveTextContent(formatCurrency('150.00'));
    expect(screen.queryByText(formatCurrency('175.00'))).toBeNull();

    rerender(
      cellTree({ quickAmount: { amountGross: '175.00', vatRate: 20 }, currentCostTry: '175.00' }),
    );

    expect(amountButton()).toHaveTextContent(formatCurrency('175.00'));
    expect(amountButton()).not.toHaveAttribute('aria-busy');
  });

  it('once the row changed after a save, a later return to the old amount is not busy', async () => {
    serve({ puts: [saved(1)] });
    const { user, rerender } = renderCell();

    await typeInCell(user, '175{Enter}');
    await waitFor(() => expect(amountButton()).toHaveAttribute('aria-busy', 'true'));

    // The list refetched with the saved amount: the busy state ends.
    rerender(
      cellTree({ quickAmount: { amountGross: '175.00', vatRate: 20 }, currentCostTry: '175.00' }),
    );
    expect(amountButton()).not.toHaveAttribute('aria-busy');

    // The purchase cost goes back to the amount the save started from (changed elsewhere).
    rerender(cellTree());
    expect(amountButton()).toHaveTextContent(formatCurrency('150.00'));
    expect(amountButton()).not.toHaveAttribute('aria-busy');
    expect(amountButton()).not.toHaveClass('text-muted-foreground');
  });

  it('shows no busy state when the save changed nothing', async () => {
    const traffic = serve({ puts: [saved(0)] });
    const { user } = renderCell();

    await typeInCell(user, '175{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    await waitFor(() => expect(queryCellInput()).toBeNull());
    expect(amountButton()).not.toHaveAttribute('aria-busy');
  });

  it('stays busy when the row never changes, and the amount still opens the field', async () => {
    serve({ puts: [saved(1)] });
    const { user } = renderCell();

    await typeInCell(user, '175{Enter}');
    await waitFor(() => expect(amountButton()).toHaveAttribute('aria-busy', 'true'));

    await user.click(amountButton());
    expect(cellInput()).toBeInTheDocument();
  });

  it('a missing row after a save shows the add-cost label, busy, and no amount', async () => {
    serve({ puts: [saved(1)] });
    const { user } = renderCell(MISSING);

    await user.click(addCostButton());
    await user.keyboard('150{Enter}');

    await waitFor(() => expect(addCostButton()).toHaveAttribute('aria-busy', 'true'));
    expect(addCostButton()).toHaveTextContent(tCostCell('addCost'));
    expect(screen.queryByText(formatCurrency('150.00'))).toBeNull();
  });

  it('Enter on an untouched field sends nothing and leaves edit mode (seeded and empty)', async () => {
    const traffic = serve();
    const { user, unmount } = renderCell();

    await user.click(amountButton());
    await user.type(cellInput(), '{Enter}');
    expect(queryCellInput()).toBeNull();
    expect(amountButton()).toHaveTextContent(formatCurrency('150.00'));
    expect(screen.queryByText(tPopover('amountInvalid'))).toBeNull();

    unmount();
    renderCell(MISSING);
    await user.click(addCostButton());
    await user.type(cellInput(), '{Enter}');
    expect(queryCellInput()).toBeNull();
    expect(screen.queryByText(tPopover('amountInvalid'))).toBeNull();
    expect(traffic.puts).toHaveLength(0);
  });

  it('Escape discards a changed draft, restores the display and focuses the amount button', async () => {
    const traffic = serve();
    const { user } = renderCell();

    await typeInCell(user, '175');
    await user.keyboard('{Escape}');

    expect(queryCellInput()).toBeNull();
    expect(amountButton()).toHaveTextContent(formatCurrency('150.00'));
    expect(amountButton()).toHaveFocus();
    expect(traffic.puts).toHaveLength(0);

    // The next opening starts from the seed again.
    await user.click(amountButton());
    expect(cellInput()).toHaveValue('150,00');
  });

  it('blur keeps a changed draft and sends nothing; an untouched draft leaves edit mode', async () => {
    const traffic = serve();
    const { user } = renderCell();

    await typeInCell(user, '175');
    await user.click(screen.getByRole('button', { name: 'Outside' }));
    expect(cellInput()).toHaveValue('175');
    expect(traffic.puts).toHaveLength(0);

    await user.type(cellInput(), '{Escape}');
    await user.click(amountButton());
    await user.click(screen.getByRole('button', { name: 'Outside' }));
    expect(queryCellInput()).toBeNull();
    expect(traffic.puts).toHaveLength(0);
  });

  it('after a saving Enter the focus is on the amount button', async () => {
    serve({ puts: [saved(1)] });
    const { user } = renderCell();

    await typeInCell(user, '175{Enter}');

    await waitFor(() => expect(queryCellInput()).toBeNull());
    expect(amountButton()).toHaveFocus();
  });

  it('a focus that moved on while the write ran stays where it went', async () => {
    const gate = hold();
    const traffic = serve({ puts: [{ ...saved(1), gate: gate.promise }] });
    const { user } = renderCell();

    await typeInCell(user, '175{Enter}');
    await waitFor(() => expect(traffic.puts).toHaveLength(1));

    const outside = screen.getByRole('button', { name: 'Outside' });
    await user.click(outside);
    expect(outside).toHaveFocus();

    gate.release();
    await waitFor(() => expect(queryCellInput()).toBeNull());
    expect(outside).toHaveFocus();
    expect(amountButton()).not.toHaveFocus();
  });

  it('while the write is in flight the field is read-only and the confirm button disabled', async () => {
    const gate = hold();
    const traffic = serve({ puts: [{ ...saved(1), gate: gate.promise }] });
    const { user } = renderCell();

    await typeInCell(user, '175{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    await waitFor(() => expect(cellInput()).toHaveAttribute('readonly'));
    expect(confirmButton()).toBeDisabled();

    gate.release();
    await waitFor(() => expect(queryCellInput()).toBeNull());
  });

  it('the confirm button saves', async () => {
    const traffic = serve();
    const { user } = renderCell();

    await typeInCell(user, '175');
    await user.click(confirmButton());

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '175.00',
      detachPurchaseProfiles: false,
    });
  });

  it('reads a dot followed by one or two digits as the decimal and refuses a misplaced dot', async () => {
    const traffic = serve();
    const { user } = renderCell();

    await typeInCell(user, '1.25.0{Enter}');
    expect(cellInput()).toHaveAccessibleDescription(tPopover('amountInvalid'));
    expect(traffic.puts).toHaveLength(0);

    await user.clear(cellInput());
    await user.type(cellInput(), '12.50{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '12.50',
      detachPurchaseProfiles: false,
    });
  });

  it.each(['-150'])(
    'refuses "%s" with the invalid message on the field and sends nothing',
    async (text) => {
      const traffic = serve();
      const { user } = renderCell();

      await typeInCell(user, `${text}{Enter}`);

      expect(cellInput()).toHaveAttribute('aria-invalid', 'true');
      expect(cellInput()).toHaveAccessibleDescription(tPopover('amountInvalid'));
      // Announced when it appears, not only when the field is focused again.
      expect(screen.getByRole('alert')).toHaveTextContent(tPopover('amountInvalid'));
      expect(cellInput()).toHaveValue(text);
      expect(traffic.puts).toHaveLength(0);
    },
  );

  it('refuses a 13-digit barcode with the too-large message on the field and sends nothing', async () => {
    const traffic = serve();
    const { user } = renderCell();

    await typeInCell(user, '8690000000017{Enter}');

    expect(cellInput()).toHaveAttribute('aria-invalid', 'true');
    expect(cellInput()).toHaveAccessibleDescription(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(screen.getByRole('alert')).toHaveTextContent(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(traffic.puts).toHaveLength(0);
  });

  it.each(['150', '150,00', '150.00'])(
    'retyping the saved amount as %j sends nothing and leaves the field',
    async (text) => {
      const traffic = serve();
      const { user } = renderCell();

      await typeInCell(user, `${text}{Enter}`);

      await waitFor(() => expect(queryCellInput()).toBeNull());
      expect(amountButton()).toHaveFocus();
      expect(traffic.puts).toHaveLength(0);
    },
  );

  it('a field reopened before the row refetched still sends the old amount', async () => {
    const traffic = serve({ puts: [saved(1), saved(1)] });
    const { user } = renderCell();

    await typeInCell(user, '175{Enter}');
    await waitFor(() => expect(amountButton()).toHaveAttribute('aria-busy', 'true'));

    // The row still shows the quick amount the save replaced: retyping it may undo that save.
    await typeInCell(user, '150{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(2));
    expect(traffic.puts[1]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '150.00',
      detachPurchaseProfiles: false,
    });
  });

  it('while the host list refetches the shown amount retyped is sent; once it settled, nothing', async () => {
    const traffic = serve({ puts: [saved(0)] });
    const queryClient = createTestQueryClient();
    // A list refetch that a write elsewhere on the page started (the parent row, another row,
    // the bulk dialog): the row may still show an amount that write changed.
    const listFetch = hold();
    void queryClient.prefetchQuery({
      queryKey: [...ROW_QUERY_KEY, { page: 1 }],
      queryFn: async () => {
        await listFetch.promise;
        return null;
      },
    });
    const { user } = render(cellTree(), { queryClient });

    await typeInCell(user, '150{Enter}');
    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    await waitFor(() => expect(queryCellInput()).toBeNull());

    listFetch.release();
    await waitFor(() => expect(queryClient.isFetching({ queryKey: ROW_QUERY_KEY })).toBe(0));
    await typeInCell(user, '150{Enter}');

    await waitFor(() => expect(queryCellInput()).toBeNull());
    expect(traffic.puts).toHaveLength(1);
  });

  it('a quick amount next to extra expense profiles: the saved amount retyped sends nothing', async () => {
    // A quick amount is the variant's only purchase source (the server never keeps it next to
    // a shared purchase profile), so the other attached profiles do not stop the skip.
    const traffic = serve();
    const { user } = renderCell({ profileCount: 3 });

    await typeInCell(user, '150{Enter}');

    await waitFor(() => expect(queryCellInput()).toBeNull());
    expect(amountButton()).toHaveFocus();
    expect(traffic.puts).toHaveLength(0);
  });

  it('a 503 keeps the field with the draft', async () => {
    const traffic = serve({ puts: [BUSY] });
    const { user } = renderCell();

    await typeInCell(user, '175{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(cellInput()).toHaveValue('175');
    expect(cellInput()).not.toHaveAttribute('readonly');
  });

  it('a field issue the server names is shown on the field', async () => {
    serve({
      puts: [
        {
          status: 422,
          body: validationApiError([{ field: 'amountGross', code: 'AMOUNT_TOO_LARGE' }]).problem,
        },
      ],
    });
    const { user } = renderCell();

    await typeInCell(user, '175{Enter}');

    await waitFor(() =>
      expect(cellInput()).toHaveAccessibleDescription(tQuickErrors('AMOUNT_TOO_LARGE')),
    );
    expect(screen.getByRole('alert')).toHaveTextContent(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(cellInput()).toHaveValue('175');
  });

  // On a phone the opened field, its confirm and the details button can sit off-screen.
  it('opening the field scrolls its controls into view once, to the nearest edge', async () => {
    const scroll = spyOnScrollIntoView();
    try {
      const { user, container } = renderCell();
      expect(scroll.calls).toHaveLength(0);

      await user.click(amountButton());

      expect(scroll.calls).toHaveLength(1);
      expect(scroll.calls[0]?.options).toEqual({ block: 'nearest', inline: 'nearest' });
      const target = scroll.targetAt(0);
      // The cell's own root, mounted straight into the container: no wider ancestor
      // (a table cell is wider than a phone screen).
      expect(target.parentElement).toBe(container);
      expect(target).toContainElement(cellInput());
      expect(target).toContainElement(confirmButton());
      expect(target).toContainElement(detailsButton());
    } finally {
      scroll.restore();
    }
  });

  it('typing and Escape do not scroll again; reopening the field does', async () => {
    const scroll = spyOnScrollIntoView();
    try {
      const { user } = renderCell();

      await typeInCell(user, '175');
      expect(scroll.calls).toHaveLength(1);
      await user.keyboard('{Escape}');
      expect(queryCellInput()).toBeNull();
      expect(scroll.calls).toHaveLength(1);

      await user.click(amountButton());
      expect(scroll.calls).toHaveLength(2);
      expect(scroll.targetAt(1)).toContainElement(cellInput());
    } finally {
      scroll.restore();
    }
  });

  it('a read-only cell never scrolls; a writable one does when its field opens', async () => {
    const scroll = spyOnScrollIntoView();
    try {
      const { user, unmount } = renderCell({ canWrite: false });
      await user.click(screen.getByText(formatCurrency('150.00')));
      expect(queryCellInput()).toBeNull();
      expect(scroll.calls).toHaveLength(0);

      unmount();
      renderCell();
      await user.click(amountButton());
      expect(scroll.calls).toHaveLength(1);
    } finally {
      scroll.restore();
    }
  });
});

describe('CostEntryCell popover and dialogs', () => {
  it('the details button opens the cost popover', async () => {
    serve();
    const { user } = renderCell();

    await user.click(detailsButton());

    // The panel is named by its title, the product label.
    expect(await screen.findByRole('dialog', { name: PRODUCT_LABEL })).toBeInTheDocument();
    expect(await screen.findByRole('group', { name: tPopover('total') })).toBeInTheDocument();
    expect(await screen.findByRole('textbox', { name: tCostCell('purchaseInput') })).toBeVisible();
  });

  it('a product with 150.00 and a per-order 4.00 shows 150.00; its popover explains the 4.00', async () => {
    serve({ variant: QUICK_AND_PER_ORDER });
    const { user } = renderCell({ profileCount: 2 });
    expect(amountButton()).toHaveTextContent(formatCurrency('150.00'));

    await user.click(detailsButton());

    const perOrder = await screen.findByRole('group', { name: tPopover('perOrderTotal') });
    expect(await within(perOrder).findByText(formatCurrency('4.00'))).toBeInTheDocument();
    // Reading the costs changes nothing in the cell: a per-order amount is never part of it.
    expect(amountButton()).toHaveTextContent(formatCurrency('150.00'));
    expect(screen.queryByText(formatCurrency('154.00'))).toBeNull();
  });

  it('a 422 VAT answer opens the popover with the typed amount and the VAT select marked', async () => {
    serve({ puts: [VAT_REQUIRED] });
    const { user } = renderCell(FROM_PROFILE);

    await user.click(amountButton());
    await user.type(cellInput(), '80,5{Enter}');

    const popoverInput = await screen.findByRole('textbox', {
      name: tCostCell('purchaseInput'),
    });
    // The typed amount is re-seeded in the popover with two decimals.
    expect(popoverInput).toHaveValue('80,50');
    expect(vatSelect()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(tPopover('vatRequired'))).toBeInTheDocument();
  });

  it('409, only this product, 422 VAT: the popover opens and its save sends the detach answer', async () => {
    const traffic = serve({ puts: [CONFLICT, VAT_REQUIRED, saved(1)] });
    const { user } = renderCell(FROM_PROFILE);

    await user.click(amountButton());
    await user.type(cellInput(), '80,5{Enter}');
    const dialog = await screen.findByRole('dialog', {
      name: tConflict('single.title', { count: 1 }),
    });
    await user.click(within(dialog).getByRole('button', { name: tConflict('onlyThis') }));

    const popoverInput = await screen.findByRole('textbox', {
      name: tCostCell('purchaseInput'),
    });
    expect(
      screen.queryByRole('dialog', { name: tConflict('single.title', { count: 1 }) }),
    ).toBeNull();
    expect(popoverInput).toHaveValue('80,50');
    expect(vatSelect()).toHaveAttribute('aria-invalid', 'true');

    await user.click(vatSelect());
    await user.click(await screen.findByRole('option', { name: tVatRates('10') }));
    await user.click(screen.getByRole('button', { name: tPopover('saveAmount') }));

    await waitFor(() => expect(traffic.puts).toHaveLength(3));
    expect(traffic.puts[1]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '80.50',
      detachPurchaseProfiles: true,
    });
    expect(traffic.puts[2]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '80.50',
      vatRate: 10,
      detachPurchaseProfiles: true,
    });
    expect(
      screen.queryByRole('dialog', { name: tConflict('single.title', { count: 1 }) }),
    ).toBeNull();
  });

  it('Cancel in the conflict dialog keeps the typed amount and focuses the field', async () => {
    const traffic = serve({ puts: [CONFLICT] });
    const { user } = renderCell(FROM_PROFILE);

    const dialog = await openConflictFromCell(user);
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(cellInput()).toHaveFocus());
    expect(cellInput()).toHaveValue('150');
    expect(traffic.puts).toHaveLength(1);

    // The returned focus selects the draft, so typing replaces it instead of appending.
    await user.keyboard('175');
    expect(cellInput()).toHaveValue('175');
  });

  it('the close button of the conflict dialog keeps the typed amount like Cancel', async () => {
    const traffic = serve({ puts: [CONFLICT] });
    const { user } = renderCell(FROM_PROFILE);

    const dialog = await openConflictFromCell(user);
    await user.click(within(dialog).getByRole('button', { name: tCommon('close') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(cellInput()).toHaveFocus());
    expect(cellInput()).toHaveValue('150');
    expect(traffic.puts).toHaveLength(1);
  });

  it('a click outside the conflict dialog keeps the typed amount like Cancel', async () => {
    const traffic = serve({ puts: [CONFLICT] });
    const { user } = renderCell(FROM_PROFILE);

    await openConflictFromCell(user);
    // The modal sets pointer-events: none on the page, so this click skips user-event's
    // pointer-events check. Radix reads the pointerdown on the body as an outside click.
    await userEvent
      .setup({ pointerEventsCheck: PointerEventsCheckLevel.Never })
      .click(document.body);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(cellInput()).toHaveFocus());
    expect(cellInput()).toHaveValue('150');
    expect(traffic.puts).toHaveLength(1);
  });

  it('Enter after Cancel resends the same write and reopens the dialog', async () => {
    const traffic = serve({ puts: [CONFLICT] });
    const { user } = renderCell(FROM_PROFILE);

    const dialog = await openConflictFromCell(user);
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));
    await waitFor(() => expect(cellInput()).toHaveFocus());
    await user.keyboard('{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(2));
    const write = { target: VARIANT_TARGET, amountGross: '150.00', detachPurchaseProfiles: false };
    expect(traffic.puts).toEqual([write, write]);
    expect(
      await screen.findByRole('dialog', { name: tConflict('single.title', { count: 1 }) }),
    ).toBeVisible();
  });

  it('Escape in the conflict dialog keeps the draft like Cancel; a second Escape in the field discards it', async () => {
    const traffic = serve({ puts: [CONFLICT] });
    const { user } = renderCell(FROM_PROFILE);

    await openConflictFromCell(user);
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(cellInput()).toHaveFocus());
    expect(cellInput()).toHaveValue('150');

    await user.keyboard('{Escape}');

    expect(queryCellInput()).toBeNull();
    expect(amountButton()).toHaveFocus();
    expect(traffic.puts).toHaveLength(1);
  });

  it('a drop with the conflict dialog open disables only this and the profile update; Cancel stays enabled and closes it', async () => {
    const traffic = serve({ puts: [CONFLICT] });
    const patches: unknown[] = [];
    server.use(
      http.patch(PROFILE_URL, async ({ request }) => {
        patches.push(await request.json());
        return HttpResponse.json(PURCHASE_PROFILE);
      }),
    );
    const queryClient = createTestQueryClient();
    const { user } = render(cellTree(FROM_PROFILE), { queryClient });

    const dialog = await openConflictFromCell(user);
    const onlyThis = within(dialog).getByRole('button', { name: tConflict('onlyThis') });
    const update = await within(dialog).findByRole('button', { name: tConflict('updateProfile') });
    // Online both write buttons are usable once the profile and its preview are on screen.
    await waitFor(() => expect(update).toBeEnabled());
    expect(onlyThis).toBeEnabled();

    await whileOfflineRendered(queryClient, async () => {
      expect(onlyThis).toBeDisabled();
      expect(update).toBeDisabled();
      expect(within(dialog).getByText(tNetwork('sendDisabled'))).toBeInTheDocument();
      const cancel = within(dialog).getByRole('button', { name: tCommon('cancel') });
      expect(cancel).toBeEnabled();

      await user.click(cancel);

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(cellInput()).toHaveFocus());
      expect(cellInput()).toHaveValue('150');
    });
    expect(traffic.puts).toHaveLength(1);
    expect(patches).toEqual([]);
  });

  it('a profile update from the conflict dialog leaves edit mode and focuses the amount button', async () => {
    serve({ puts: [CONFLICT] });
    const patches: unknown[] = [];
    server.use(
      http.patch(PROFILE_URL, async ({ request }) => {
        patches.push(await request.json());
        return HttpResponse.json(PURCHASE_PROFILE);
      }),
    );
    const { user } = renderCell(FROM_PROFILE);

    const dialog = await openConflictFromCell(user);
    // The cell is still editing under the dialog: the update is what ends the edit.
    expect(
      screen.getByRole('textbox', { name: tCostCell('purchaseInput'), hidden: true }),
    ).toHaveValue('150');
    // The update waits for the profile and the today's-impact preview (the default handler).
    const update = await within(dialog).findByRole('button', { name: tConflict('updateProfile') });
    await waitFor(() => expect(update).toBeEnabled());
    await user.click(update);

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patches).toEqual([{ amountGross: '150.00' }]);
    await waitFor(() => expect(queryCellInput()).toBeNull());
    await waitFor(() => expect(amountButton()).toHaveFocus());
    expect(amountButton()).not.toHaveAttribute('aria-busy');
  });

  it('a failed profile update keeps the dialog and the typed amount', async () => {
    serve({ puts: [CONFLICT] });
    const patches: unknown[] = [];
    server.use(
      http.patch(PROFILE_URL, async ({ request }) => {
        patches.push(await request.json());
        return HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 });
      }),
    );
    const { user } = renderCell(FROM_PROFILE);

    const dialog = await openConflictFromCell(user);
    const update = await within(dialog).findByRole('button', { name: tConflict('updateProfile') });
    await waitFor(() => expect(update).toBeEnabled());
    await user.click(update);

    await waitFor(() => expect(patches).toHaveLength(1));
    // The write settled: the dialog's buttons are enabled again.
    await waitFor(() => expect(update).toBeEnabled());
    expect(screen.getByRole('dialog', { name: tConflict('single.title', { count: 1 }) })).toBe(
      dialog,
    );
    expect(
      screen.getByRole('textbox', { name: tCostCell('purchaseInput'), hidden: true }),
    ).toHaveValue('150');
  });

  it('after only this product the cell is busy until the row changes', async () => {
    serve({ puts: [CONFLICT, saved(1)] });
    const { user, rerender } = renderCell(FROM_PROFILE);

    const dialog = await openConflictFromCell(user);
    await user.click(within(dialog).getByRole('button', { name: tConflict('onlyThis') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(amountButton()).toHaveAttribute('aria-busy', 'true'));
    expect(queryCellInput()).toBeNull();
    expect(amountButton()).toHaveTextContent(formatCurrency('25.00'));

    rerender(
      cellTree({ quickAmount: { amountGross: '150.00', vatRate: 20 }, currentCostTry: '150.00' }),
    );

    expect(amountButton()).not.toHaveAttribute('aria-busy');
  });

  it('after "only this product" changed the amount, the old amount retyped is sent', async () => {
    const traffic = serve({ puts: [CONFLICT, saved(1), saved(1)] });
    const { user } = renderCell();

    await typeInCell(user, '175{Enter}');
    const dialog = await screen.findByRole('dialog', {
      name: tConflict('single.title', { count: 1 }),
    });
    await user.click(within(dialog).getByRole('button', { name: tConflict('onlyThis') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(queryCellInput()).toBeNull());
    expect(traffic.puts).toHaveLength(2);

    // The row still shows 150.00 until the list refetches: retyping it may undo the save.
    await typeInCell(user, '150{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(3));
    expect(traffic.puts[2]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '150.00',
      detachPurchaseProfiles: false,
    });
  });

  it('after a popover save changed the amount, the old amount retyped in the row is sent', async () => {
    const traffic = serve({
      puts: [saved(1), saved(1)],
      variant: makeVariantCostProfilesResponse({
        quickAmount: { amountGross: '150.00', vatRate: 20 },
        currentCostTry: '150.00',
        defaultQuickVatRate: 20,
      }),
    });
    const { user } = renderCell();

    await user.click(detailsButton());
    const popoverInput = await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });
    await user.clear(popoverInput);
    await user.type(popoverInput, '175{Enter}');
    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: PRODUCT_LABEL })).toBeNull());

    // The row still shows 150.00 until the list refetches: retyping it may undo the save.
    await typeInCell(user, '150{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(2));
    expect(traffic.puts[1]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '150.00',
      detachPurchaseProfiles: false,
    });
  });

  it('"only this product" on a conflict the popover raised keeps the field left open with its amount', async () => {
    const traffic = serve({ puts: [CONFLICT, saved(1)] });
    const { user } = renderCell(FROM_PROFILE);

    // The field stays open with an unsaved amount while the popover opens and saves.
    await user.click(amountButton());
    await user.keyboard('200');
    await user.click(detailsButton());
    const popover = await screen.findByRole('dialog', { name: PRODUCT_LABEL });
    const popoverInput = await within(popover).findByRole('textbox', {
      name: tCostCell('purchaseInput'),
    });
    await user.click(popoverInput);
    await user.keyboard('175{Enter}');
    const dialog = await screen.findByRole('dialog', {
      name: tConflict('single.title', { count: 1 }),
    });
    await user.click(within(dialog).getByRole('button', { name: tConflict('onlyThis') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(traffic.puts).toHaveLength(2);
    expect(traffic.puts[1]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '175.00',
      vatRate: 20,
      detachPurchaseProfiles: true,
    });
    // The popover's write never touches the field: it stays open with the seller's amount.
    expect(cellInput()).toHaveValue('200');
    await waitFor(() => expect(cellInput()).toHaveFocus());
  });

  it('after "only this product" saves on a missing row the focus is on the add-cost button', async () => {
    serve({ puts: [CONFLICT, saved(1)] });
    const { user } = renderCell({ ...MISSING, profileCount: 1 });

    await user.click(addCostButton());
    await user.type(cellInput(), '150{Enter}');
    const dialog = await screen.findByRole('dialog', {
      name: tConflict('single.title', { count: 1 }),
    });
    await user.click(within(dialog).getByRole('button', { name: tConflict('onlyThis') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(addCostButton()).toHaveFocus());
  });

  it('a costed/missing flip while the conflict dialog is open keeps the dialog', async () => {
    serve({ puts: [CONFLICT] });
    const { user, rerender } = renderCell({ ...MISSING, profileCount: 1 });

    await user.click(addCostButton());
    await user.type(cellInput(), '150{Enter}');
    const dialog = await screen.findByRole('dialog', {
      name: tConflict('single.title', { count: 1 }),
    });

    rerender(cellTree(FROM_PROFILE));

    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: tConflict('single.title', { count: 1 }) })).toBe(
      dialog,
    );
  });

  it.each([
    ['confirmed', () => tClearConfirm('confirm')],
    ['cancelled', () => tCommon('cancel')],
  ])('a quick clear confirm %s hands the focus to the details button', async (_how, label) => {
    serve({
      variant: makeVariantCostProfilesResponse({
        quickAmount: { amountGross: '150.00', vatRate: 20 },
        currentCostTry: '150.00',
      }),
    });
    server.use(http.post(QUICK_CLEAR_URL, () => HttpResponse.json({ clearedVariantCount: 1 })));
    const { user } = renderCell();

    await user.click(detailsButton());
    await user.click(await screen.findByRole('button', { name: tPopover('clearQuick') }));
    const confirm = await screen.findByRole('alertdialog', { name: tClearConfirm('title') });
    const button = within(confirm).getByRole('button', { name: label() });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(detailsButton()).toHaveFocus());
  });
});

describe('CostEntryCell read-only breakdown', () => {
  const EXTRA_PROFILE = makeCostProfile({
    id: 'profile-uuid-002',
    organizationId: ORG_ID,
    storeId: STORE_ID,
    name: 'Gift Box',
    type: CostProfileType.OTHER,
    amountGross: '12.00',
    vatRate: 20,
  });

  interface ReadOnlyTraffic {
    /** Every PUT, POST, PATCH or DELETE the breakdown sent. */
    writes: string[];
    /** Reads of the store's profile list (the writer popover's picker). */
    profileListReads: number;
  }

  // Serves the variant read and records any write and any read of the profile picker list.
  function serveReadOnly(variant: ListVariantCostProfilesResponse): ReadOnlyTraffic {
    const traffic: ReadOnlyTraffic = { writes: [], profileListReads: 0 };
    const recordWrite = ({ request }: { request: Request }): Response => {
      traffic.writes.push(`${request.method} ${request.url}`);
      return HttpResponse.json({}, { status: 500 });
    };
    server.use(
      http.get(VARIANT_URL, () => HttpResponse.json(variant)),
      http.get(ALL_PROFILES_URL, () => {
        traffic.profileListReads += 1;
        return HttpResponse.json({ data: [], meta: { nextCursor: null, hasMore: false } });
      }),
      http.put('*', recordWrite),
      http.post('*', recordWrite),
      http.patch('*', recordWrite),
      http.delete('*', recordWrite),
    );
    return traffic;
  }

  const purchaseRegion = (): HTMLElement =>
    screen.getByRole('region', { name: tPopover('sections.purchase') });
  const extrasRegion = (): HTMLElement =>
    screen.getByRole('region', { name: tPopover('sections.extras') });

  it('lists the quick amount with its VAT rate, the extra expense and the total; no control, no write', async () => {
    const traffic = serveReadOnly(
      makeVariantCostProfilesResponse({
        data: [EXTRA_PROFILE],
        quickAmount: { amountGross: '150.00', vatRate: 20 },
        currentCostTry: '162.00',
        defaultQuickVatRate: 20,
      }),
    );
    const { user } = renderCell({ canWrite: false, currentCostTry: '162.00', profileCount: 2 });

    await user.click(detailsButton());

    // The panel is named by its title, the product label.
    const panel = await screen.findByRole('dialog', { name: PRODUCT_LABEL });
    expect(within(panel).getByRole('heading', { name: PRODUCT_LABEL })).toBeInTheDocument();
    const total = within(panel).getByRole('group', { name: tPopover('total') });
    expect(await within(total).findByText(formatCurrency('162.00'))).toBeInTheDocument();

    const purchase = purchaseRegion();
    expect(within(purchase).getByText(tPopover('quickAmountLabel'))).toBeInTheDocument();
    expect(within(purchase).getByText(formatCurrency('150.00'))).toBeInTheDocument();
    expect(within(purchase).getByText(tPopover('vatIncluded', { rate: 20 }))).toBeInTheDocument();
    expect(within(purchase).queryByText(EXTRA_PROFILE.name)).toBeNull();

    const extras = extrasRegion();
    expect(within(extras).getByText(EXTRA_PROFILE.name)).toBeInTheDocument();
    expect(within(extras).getByText(formatCurrency('12.00'))).toBeInTheDocument();

    // Rows show name and amount only: no field, no select, no picker, no action at all.
    expect(within(panel).queryByRole('textbox')).toBeNull();
    expect(within(panel).queryByRole('combobox')).toBeNull();
    expect(within(panel).queryAllByRole('button')).toHaveLength(0);
    for (const name of [
      tPopover('saveAmount'),
      tPopover('clearQuick'),
      tPopover('convertToProfile'),
      tPopover('newPurchaseProfile'),
      tPopover('newExtraProfile'),
      tPopover('removeLabel', { name: EXTRA_PROFILE.name }),
      tPopover('editAmountLabel', { name: EXTRA_PROFILE.name }),
    ]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
    expect(traffic.writes).toEqual([]);
    expect(traffic.profileListReads).toBe(0);
  });

  it('lists a purchase profile in the purchase section when there is no quick amount', async () => {
    const traffic = serveReadOnly(
      makeVariantCostProfilesResponse({
        data: [PURCHASE_PROFILE, EXTRA_PROFILE],
        currentCostTry: '37.00',
        defaultQuickVatRate: 20,
      }),
    );
    const { user } = renderCell({
      ...FROM_PROFILE,
      canWrite: false,
      currentCostTry: '37.00',
      profileCount: 2,
    });

    await user.click(detailsButton());

    const total = await screen.findByRole('group', { name: tPopover('total') });
    expect(await within(total).findByText(formatCurrency('37.00'))).toBeInTheDocument();
    const purchase = purchaseRegion();
    expect(within(purchase).getByText(PURCHASE_PROFILE.name)).toBeInTheDocument();
    expect(within(purchase).getByText(formatCurrency('25.00'))).toBeInTheDocument();
    expect(within(purchase).queryByText(tPopover('quickAmountLabel'))).toBeNull();
    expect(within(extrasRegion()).getByText(EXTRA_PROFILE.name)).toBeInTheDocument();
    expect(within(extrasRegion()).queryByText(PURCHASE_PROFILE.name)).toBeNull();
    expect(traffic.writes).toEqual([]);
  });

  it('shows the quantity of a purchase profile linked more than once, and none for 1', async () => {
    const traffic = serveReadOnly(
      makeVariantCostProfilesResponse({
        data: [
          { ...PURCHASE_PROFILE, linkQuantity: 10 },
          { ...PURCHASE_PROFILE, id: 'single-uuid', name: 'Single Piece', linkQuantity: 1 },
          EXTRA_PROFILE,
        ],
        currentCostTry: '287.00',
        defaultQuickVatRate: 20,
      }),
    );
    const { user } = renderCell({
      ...FROM_PROFILE,
      canWrite: false,
      currentCostTry: '287.00',
      profileCount: 3,
    });

    await user.click(detailsButton());

    const panel = await screen.findByRole('dialog', { name: PRODUCT_LABEL });
    const packRow = (await within(panel).findByText(PURCHASE_PROFILE.name)).closest('li');
    expect(packRow).toHaveTextContent(tPopover('linkQuantity', { count: 10 }));
    expect(within(panel).getByText('Single Piece')).toBeInTheDocument();
    expect(within(panel).queryByText(tPopover('linkQuantity', { count: 1 }))).toBeNull();
    // Text only: a member who cannot write gets no way to change it.
    expect(within(panel).queryAllByRole('button')).toHaveLength(0);
    expect(traffic.writes).toEqual([]);
  });

  it('shows the per-order expense and the same two total lines as the writer popover', async () => {
    const traffic = serveReadOnly(QUICK_AND_PER_ORDER);
    const { user } = renderCell({ canWrite: false, profileCount: 2 });

    await user.click(detailsButton());

    const unitTotal = await screen.findByRole('group', {
      name: tPopover('totalWithoutPerOrder'),
    });
    expect(await within(unitTotal).findByText(formatCurrency('150.00'))).toBeInTheDocument();
    const perOrder = screen.getByRole('group', { name: tPopover('perOrderTotal') });
    expect(within(perOrder).getByText(formatCurrency('4.00'))).toBeInTheDocument();
    expect(screen.queryByText(formatCurrency('154.00'))).toBeNull();
    expect(screen.queryByRole('group', { name: tPopover('total') })).toBeNull();
    const note = within(extrasRegion()).getByText(tChargeBasis('PER_ORDER'));
    expect(note).not.toHaveClass('truncate');
    expect(note.closest('li')).toHaveTextContent(PER_ORDER_PROFILE.name);
    expect(traffic.writes).toEqual([]);
  });

  it('a row costed by extra expenses only says it has no purchase cost', async () => {
    serveReadOnly(
      makeVariantCostProfilesResponse({ data: [EXTRA_PROFILE], currentCostTry: '12.00' }),
    );
    const { user } = renderCell({
      canWrite: false,
      currentCostTry: '12.00',
      profileCount: 1,
      quickAmount: null,
    });

    await user.click(detailsButton());

    expect(await within(extrasRegion()).findByText(EXTRA_PROFILE.name)).toBeInTheDocument();
    expect(within(purchaseRegion()).getByText(tPopover('purchaseEmpty'))).toBeInTheDocument();
    expect(within(purchaseRegion()).queryByText(EM_DASH)).toBeNull();
    expect(within(purchaseRegion()).queryByRole('listitem')).toBeNull();
  });

  it('carries the width, height and scroll classes of the writer popover', async () => {
    serveReadOnly(makeVariantCostProfilesResponse({ currentCostTry: '150.00' }));
    const { user } = renderCell({ canWrite: false });

    await user.click(detailsButton());

    const panel = await screen.findByRole('dialog');
    expect(panel).toHaveClass(
      'w-dropdown-popover',
      'max-w-popover-available',
      'max-h-popover-available-height',
      'overflow-y-auto',
    );
  });

  it('a read error with no data shows the load error instead of the sections', async () => {
    server.use(
      http.get(VARIANT_URL, () =>
        HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 }),
      ),
    );
    const { user } = renderCell({ canWrite: false });

    await user.click(detailsButton());

    expect(await screen.findByText(tPopover('loadError'))).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: tPopover('sections.purchase') })).toBeNull();
    expect(screen.queryByRole('group', { name: tPopover('total') })).toBeNull();
  });
});
