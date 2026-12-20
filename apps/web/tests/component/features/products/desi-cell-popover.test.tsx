import type { QueryClient } from '@tanstack/react-query';
import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import type { VariantSummary } from '@/features/products/api/list-products.api';
import { DesiCell } from '@/features/products/components/desi-cell';
import {
  DesiCellPopover,
  type DesiEditableVariant,
} from '@/features/products/components/desi-cell-popover';

import trMessages from '../../../../messages/tr.json';
import { http, HttpResponse, server } from '../../../helpers/msw';
import { MISSING_DESI_FIELDS, makeVariantSummary } from '../../../helpers/product-fixtures';
import { createTestQueryClient, render, screen, waitFor, within } from '../../../helpers/render';

// Turkish copy comes from the catalog so this file stays ASCII.
const desiCell = trMessages.products.desiCell;
const popover = desiCell.popover;
const syncedHint = (value: string): string => popover.syncedHint.replace('{value}', value);

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-000000000002';
const VARIANT_ID = '00000000-0000-0000-0000-0000000000a1';
const PATCH_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/products/variants/${VARIANT_ID}/dimensional-weight`;
const IMPACT_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

const tClear = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.desiCell.clearConfirm',
});
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

// A seller desi over no Trendyol desi: clearing it leaves the variant without one.
const OVERRIDE_WITHOUT_SYNCED = makeVariantSummary({
  id: VARIANT_ID,
  dimensionalWeight: '5.00',
  syncedDimensionalWeight: null,
  isDimensionalWeightOverridden: true,
  isDimensionalWeightMissing: false,
});

// Clearing the desi leaves one of today's orders without a desi.
function serveBareDesiImpact(): void {
  server.use(
    http.post(IMPACT_URL, () =>
      HttpResponse.json({
        businessDate: '2026-01-01',
        changedOrderCount: 1,
        uncalculableOrderCount: 1,
        recalculatedOrderCount: 0,
        linkedProductCount: 0,
        linkedNotOnSaleVariantCount: 0,
        otherProductCount: 0,
        sharedAcrossProducts: false,
        otherProducts: [],
      }),
    ),
  );
}

// Answers the preview "nothing to ask" only once the test releases it.
function holdZeroImpact(): { release: () => void; previewCalls: () => number } {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  server.use(
    http.post(IMPACT_URL, async () => {
      calls += 1;
      await held;
      return HttpResponse.json({
        businessDate: '2026-01-01',
        changedOrderCount: 1,
        uncalculableOrderCount: 0,
        recalculatedOrderCount: 1,
        linkedProductCount: 0,
        linkedNotOnSaleVariantCount: 0,
        otherProductCount: 0,
        sharedAcrossProducts: false,
        otherProducts: [],
      });
    }),
  );
  return { release, previewCalls: () => calls };
}

/**
 * Waits until a released preview has reached the client (no query in flight),
 * then gives the code awaiting it a moment to act on it. A missing guard then
 * shows up however slow the runner is: the grace starts once the late answer
 * has landed, not when the test released it.
 */
async function previewLanded(queryClient: QueryClient): Promise<void> {
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

const MISSING_VARIANT = makeVariantSummary({ id: VARIANT_ID, ...MISSING_DESI_FIELDS });

const OVERRIDDEN_VARIANT = makeVariantSummary({
  id: VARIANT_ID,
  dimensionalWeight: '5.00',
  syncedDimensionalWeight: '1.20',
  isDimensionalWeightOverridden: true,
  isDimensionalWeightMissing: false,
});

// Records every PATCH body; answers like the backend would for a set value.
function capturePatches(): unknown[] {
  const bodies: unknown[] = [];
  server.use(
    http.patch(PATCH_URL, async ({ request }) => {
      const body: unknown = await request.json();
      bodies.push(body);
      return HttpResponse.json({
        id: VARIANT_ID,
        dimensionalWeight: '1.5',
        syncedDimensionalWeight: null,
        isDimensionalWeightOverridden: true,
        isDimensionalWeightMissing: false,
      });
    }),
  );
  return bodies;
}

// Answers every PATCH with the backend's validation problem for an out-of-range desi.
function rejectPatches(): void {
  server.use(
    http.patch(PATCH_URL, () =>
      HttpResponse.json(
        {
          type: 'about:blank',
          title: 'Validation error',
          status: 422,
          code: 'VALIDATION_ERROR',
          detail: 'invalid desi',
          errors: [{ field: 'dimensionalWeight', code: 'INVALID_DIMENSIONAL_WEIGHT_TOO_LARGE' }],
        },
        { status: 422, headers: { 'content-type': 'application/problem+json' } },
      ),
    ),
  );
}

// Mirrors the products table: the cell's button is the popover trigger itself.
function renderPopover(variant: VariantSummary, onSaved?: () => void) {
  const queryClient = createTestQueryClient();
  const result = render(
    <DesiCellPopover orgId={ORG_ID} storeId={STORE_ID} variant={variant} onSaved={onSaved}>
      <DesiCell variant={variant} />
    </DesiCellPopover>,
    { queryClient },
  );
  return { ...result, queryClient };
}

describe('DesiCellPopover', () => {
  it('opens a missing-desi variant with an empty input and the "no Trendyol desi" note', async () => {
    const { user } = renderPopover(MISSING_VARIANT);
    await user.click(screen.getByRole('button', { name: desiCell.addDesi }));

    expect(screen.getByLabelText(popover.title)).toHaveValue('');
    expect(screen.getByText(popover.syncedMissing)).toBeInTheDocument();
    expect(screen.queryByText(syncedHint('0'))).toBeNull();
  });

  it('pre-fills the override in Turkish format and shows the synced value hint when Trendyol has a desi', async () => {
    const { user } = renderPopover(OVERRIDDEN_VARIANT);
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));

    expect(screen.getByLabelText(popover.title)).toHaveValue('5');
    expect(screen.getByText(syncedHint('1,2'))).toBeInTheDocument();
    expect(screen.queryByText(popover.syncedMissing)).toBeNull();
  });

  it('hides the synced value hint while the input equals it, and shows it once the input differs', async () => {
    // A Trendyol desi with no override opens pre-filled as "1,2" against the
    // wire value "1.20": the comparison is by value, not by string.
    const { user } = renderPopover(
      makeVariantSummary({
        id: VARIANT_ID,
        dimensionalWeight: '1.20',
        syncedDimensionalWeight: '1.20',
        isDimensionalWeightOverridden: false,
        isDimensionalWeightMissing: false,
      }),
    );
    await user.click(screen.getByRole('button', { name: '1,2' }));

    const input = screen.getByLabelText(popover.title);
    expect(input).toHaveValue('1,2');
    expect(screen.queryByText(syncedHint('1,2'))).toBeNull();

    await user.clear(input);
    await user.type(input, '3');
    expect(screen.getByText(syncedHint('1,2'))).toBeInTheDocument();
  });

  it('shows the "no Trendyol desi" note for an override of 0 when Trendyol has no desi', async () => {
    const { user } = renderPopover(
      makeVariantSummary({
        id: VARIANT_ID,
        dimensionalWeight: '0',
        syncedDimensionalWeight: null,
        isDimensionalWeightOverridden: true,
        isDimensionalWeightMissing: false,
      }),
    );
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));

    expect(screen.getByLabelText(popover.title)).toHaveValue('0');
    expect(screen.getByText(popover.syncedMissing)).toBeInTheDocument();
  });

  // A synced desi below 1: a stored 0 only comes from the column default (the
  // mapper stores a Trendyol 0 as null), while a real Trendyol desi such as 0.5
  // is kept by the mapper. The popover shows either as a desi, never the
  // "no Trendyol desi" note, and the synced value hint still hides while the
  // input equals it. It is not a valid seller desi (a seller desi is at least 1,
  // Berkin 2026-11-23), but it is already the variant's working desi, so saving
  // it unchanged closes the popover without a request instead of refusing it.
  it.each([
    ['0', '0'],
    ['0.50', '0,5'],
  ] as const)(
    'pre-fills a synced desi of %s below 1: hint hidden while equal, shown once different, unchanged save is a no-op',
    async (wire, display) => {
      const bodies = capturePatches();
      const { user } = renderPopover(
        makeVariantSummary({
          id: VARIANT_ID,
          dimensionalWeight: wire,
          syncedDimensionalWeight: wire,
          isDimensionalWeightOverridden: false,
          isDimensionalWeightMissing: false,
        }),
      );
      await user.click(screen.getByRole('button', { name: display }));

      const input = screen.getByLabelText(popover.title);
      expect(input).toHaveValue(display);
      expect(screen.queryByText(popover.syncedMissing)).toBeNull();
      // The input equals the Trendyol value, so the hint is hidden until it differs.
      expect(screen.queryByText(syncedHint(display))).toBeNull();

      await user.clear(input);
      await user.type(input, '2');
      expect(screen.getByText(syncedHint(display))).toBeInTheDocument();

      await user.clear(input);
      await user.type(input, display);
      expect(screen.queryByText(syncedHint(display))).toBeNull();

      await user.click(screen.getByRole('button', { name: popover.save }));
      await waitFor(() => expect(screen.queryByLabelText(popover.title)).toBeNull());
      expect(screen.queryByText(popover.errors.INVALID_DIMENSIONAL_WEIGHT_TOO_SMALL)).toBeNull();
      expect(bodies).toEqual([]);
    },
  );

  // A stored seller desi of 0 (saved under the 2026-11-22 rule) is the seller's
  // own value, not Trendyol's: saving it again is refused inline until the
  // seller raises it to at least 1 or clears it.
  it('refuses to save an override below 1 that equals nothing of Trendyol', async () => {
    const bodies = capturePatches();
    const { user } = renderPopover(
      makeVariantSummary({
        id: VARIANT_ID,
        dimensionalWeight: '0',
        syncedDimensionalWeight: '2',
        isDimensionalWeightOverridden: true,
        isDimensionalWeightMissing: false,
      }),
    );
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
    await user.click(screen.getByRole('button', { name: popover.save }));
    expect(
      await screen.findByText(popover.errors.INVALID_DIMENSIONAL_WEIGHT_TOO_SMALL),
    ).toBeInTheDocument();
    expect(bodies).toEqual([]);
  });

  it('saves "1,5" as the dot string "1.5" and closes', async () => {
    const bodies = capturePatches();
    const { user } = renderPopover(MISSING_VARIANT);
    await user.click(screen.getByRole('button', { name: desiCell.addDesi }));
    await user.type(screen.getByLabelText(popover.title), '1,5');
    await user.click(screen.getByRole('button', { name: popover.save }));

    await waitFor(() => expect(bodies).toEqual([{ dimensionalWeight: '1.5' }]));
    await waitFor(() => expect(screen.queryByLabelText(popover.title)).toBeNull());
  });

  it.each([
    ['abc', 'INVALID_DIMENSIONAL_WEIGHT_FORMAT'],
    ['1,555', 'INVALID_DIMENSIONAL_WEIGHT_FORMAT'],
    ['1.234,5', 'INVALID_DIMENSIONAL_WEIGHT_FORMAT'],
    // A minus sign is a format error, as the backend answers.
    ['-1', 'INVALID_DIMENSIONAL_WEIGHT_FORMAT'],
    // A seller desi is at least 1 (Berkin 2026-11-23).
    ['0', 'INVALID_DIMENSIONAL_WEIGHT_TOO_SMALL'],
    ['1000', 'INVALID_DIMENSIONAL_WEIGHT_TOO_LARGE'],
  ] as const)('shows the %s error inline and sends no request', async (raw, code) => {
    const bodies = capturePatches();
    const { user } = renderPopover(MISSING_VARIANT);
    await user.click(screen.getByRole('button', { name: desiCell.addDesi }));
    await user.type(screen.getByLabelText(popover.title), raw);
    await user.click(screen.getByRole('button', { name: popover.save }));

    expect(await screen.findByText(popover.errors[code])).toBeInTheDocument();
    expect(screen.getByLabelText(popover.title)).toHaveAttribute('aria-invalid', 'true');
    expect(bodies).toEqual([]);
  });

  it('clears the override with null when the input is emptied', async () => {
    const bodies = capturePatches();
    const { user } = renderPopover(OVERRIDDEN_VARIANT);
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
    await user.clear(screen.getByLabelText(popover.title));
    await user.click(screen.getByRole('button', { name: popover.save }));

    await waitFor(() => expect(bodies).toEqual([{ dimensionalWeight: null }]));
  });

  it('offers the reset action only for an override, and it sends null', async () => {
    const bodies = capturePatches();
    const first = renderPopover(MISSING_VARIANT);
    await first.user.click(screen.getByRole('button', { name: desiCell.addDesi }));
    expect(screen.queryByRole('button', { name: popover.reset })).toBeNull();
    first.unmount();

    const { user } = renderPopover(OVERRIDDEN_VARIANT);
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
    await user.click(screen.getByRole('button', { name: popover.reset }));

    await waitFor(() => expect(bodies).toEqual([{ dimensionalWeight: null }]));
  });

  it('calls onSaved after a successful save', async () => {
    const bodies = capturePatches();
    const onSaved = vi.fn();
    const { user } = renderPopover(MISSING_VARIANT, onSaved);
    await user.click(screen.getByRole('button', { name: desiCell.addDesi }));
    await user.type(screen.getByLabelText(popover.title), '1,5');
    await user.click(screen.getByRole('button', { name: popover.save }));

    await waitFor(() => expect(bodies).toEqual([{ dimensionalWeight: '1.5' }]));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    // onSaved runs from the hook's options, just before the per-call close.
    await waitFor(() => expect(screen.queryByLabelText(popover.title)).toBeNull());
  });

  it('calls onSaved even when the popover unmounts before the save settles', async () => {
    // Holds the PATCH response until the test releases it; `reached` resolves
    // once the request is in the handler, so the unmount lands mid-flight.
    const gate: { reach: () => void; release: () => void } = {
      reach: () => {},
      release: () => {},
    };
    const reached = new Promise<void>((resolve) => {
      gate.reach = resolve;
    });
    const released = new Promise<void>((resolve) => {
      gate.release = resolve;
    });
    server.use(
      http.patch(PATCH_URL, async () => {
        gate.reach();
        await released;
        return HttpResponse.json({
          id: VARIANT_ID,
          dimensionalWeight: '1.5',
          syncedDimensionalWeight: null,
          isDimensionalWeightOverridden: true,
          isDimensionalWeightMissing: false,
        });
      }),
    );
    const onSaved = vi.fn();
    const { user, unmount } = renderPopover(MISSING_VARIANT, onSaved);
    await user.click(screen.getByRole('button', { name: desiCell.addDesi }));
    await user.type(screen.getByLabelText(popover.title), '1,5');
    await user.click(screen.getByRole('button', { name: popover.save }));

    await reached;
    // E.g. the live performance Sheet closes while the save is in flight.
    unmount();
    gate.release();

    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it('does not call onSaved when the save fails', async () => {
    rejectPatches();
    const onSaved = vi.fn();
    const { user } = renderPopover(MISSING_VARIANT, onSaved);
    await user.click(screen.getByRole('button', { name: desiCell.addDesi }));
    await user.type(screen.getByLabelText(popover.title), '1,5');
    await user.click(screen.getByRole('button', { name: popover.save }));

    // The inline backend error is the signal the request has settled.
    expect(
      await screen.findByText(popover.errors.INVALID_DIMENSIONAL_WEIGHT_TOO_LARGE),
    ).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(screen.getByLabelText(popover.title)).toBeInTheDocument();
  });

  it('works with only the four desi fields', async () => {
    const bodies = capturePatches();
    const onSaved = vi.fn();
    // A caller outside the products table (live performance) has no full
    // VariantSummary; the annotation pins the object to the four fields.
    const variant: DesiEditableVariant = {
      id: VARIANT_ID,
      dimensionalWeight: null,
      syncedDimensionalWeight: null,
      isDimensionalWeightOverridden: false,
    };
    const { user } = render(
      <DesiCellPopover orgId={ORG_ID} storeId={STORE_ID} variant={variant} onSaved={onSaved}>
        <button type="button">Open</button>
      </DesiCellPopover>,
    );
    await user.click(screen.getByRole('button', { name: 'Open' }));

    expect(screen.getByLabelText(popover.title)).toHaveValue('');
    expect(screen.getByText(popover.syncedMissing)).toBeInTheDocument();

    await user.type(screen.getByLabelText(popover.title), '2');
    await user.click(screen.getByRole('button', { name: popover.save }));

    await waitFor(() => expect(bodies).toEqual([{ dimensionalWeight: '2' }]));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  });

  it("resetting a seller desi asks first when today's orders would lose their desi", async () => {
    const bodies = capturePatches();
    serveBareDesiImpact();
    const { user } = renderPopover(OVERRIDE_WITHOUT_SYNCED);
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
    await user.click(screen.getByRole('button', { name: popover.reset }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tClear('title'))).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('uncalculableDesi', { count: 1 }))).toBeInTheDocument();
    expect(bodies).toEqual([]);
    // The dialog replaces the popover.
    expect(screen.queryByLabelText(popover.title)).toBeNull();

    await user.click(within(dialog).getByRole('button', { name: tClear('confirm') }));
    await waitFor(() => expect(bodies).toEqual([{ dimensionalWeight: null }]));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('saving an empty input asks first', async () => {
    const bodies = capturePatches();
    serveBareDesiImpact();
    const { user } = renderPopover(OVERRIDE_WITHOUT_SYNCED);
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
    await user.clear(screen.getByLabelText(popover.title));
    await user.click(screen.getByRole('button', { name: popover.save }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tImpact('uncalculableDesi', { count: 1 }))).toBeInTheDocument();
    expect(bodies).toEqual([]);

    await user.click(within(dialog).getByRole('button', { name: tClear('confirm') }));
    await waitFor(() => expect(bodies).toEqual([{ dimensionalWeight: null }]));
  });

  it('cancel sends no request', async () => {
    const bodies = capturePatches();
    serveBareDesiImpact();
    const { user } = renderPopover(OVERRIDE_WITHOUT_SYNCED);
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
    await user.click(screen.getByRole('button', { name: popover.reset }));

    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(bodies).toEqual([]);
  });

  it('cancelling the popover while the preview loads clears nothing', async () => {
    // The preview is held, then answers "nothing to ask": without the cancel the
    // reset would go through once it lands.
    const preview = holdZeroImpact();
    const bodies = capturePatches();
    const { user, queryClient } = renderPopover(OVERRIDDEN_VARIANT);
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
    await user.click(screen.getByRole('button', { name: popover.reset }));
    await waitFor(() => expect(preview.previewCalls()).toBe(1));

    try {
      await user.click(screen.getByRole('button', { name: popover.cancel }));
      await waitFor(() => expect(screen.queryByLabelText(popover.title)).toBeNull());
    } finally {
      preview.release();
    }

    // Nothing is written once the released preview lands.
    await previewLanded(queryClient);
    expect(bodies).toEqual([]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('a popover reopened before a dropped clear preview lands stays open', async () => {
    const preview = holdZeroImpact();
    const bodies = capturePatches();
    const { user, queryClient } = renderPopover(OVERRIDDEN_VARIANT);
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
    await user.click(screen.getByRole('button', { name: popover.reset }));
    await waitFor(() => expect(preview.previewCalls()).toBe(1));

    try {
      await user.click(screen.getByRole('button', { name: popover.cancel }));
      await waitFor(() => expect(screen.queryByLabelText(popover.title)).toBeNull());
      // Reopened before the dropped preview lands.
      await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
      await screen.findByLabelText(popover.title);
    } finally {
      preview.release();
    }

    // The late answer leaves the popover open.
    await previewLanded(queryClient);
    expect(screen.getByLabelText(popover.title)).toBeInTheDocument();
    expect(bodies).toEqual([]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('resets at once when Trendyol has a desi', async () => {
    // The default impact handler answers zero: Trendyol's desi takes over.
    const bodies = capturePatches();
    const { user } = renderPopover(OVERRIDDEN_VARIANT);
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
    await user.click(screen.getByRole('button', { name: popover.reset }));

    await waitFor(() => expect(bodies).toEqual([{ dimensionalWeight: null }]));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('saving a value never asks', async () => {
    const bodies = capturePatches();
    let previewCalls = 0;
    server.use(
      http.post(IMPACT_URL, () => {
        previewCalls += 1;
        return HttpResponse.json({
          businessDate: '2026-01-01',
          changedOrderCount: 1,
          uncalculableOrderCount: 1,
          recalculatedOrderCount: 0,
          linkedProductCount: 0,
          linkedNotOnSaleVariantCount: 0,
          otherProductCount: 0,
          sharedAcrossProducts: false,
          otherProducts: [],
        });
      }),
    );
    const { user } = renderPopover(OVERRIDE_WITHOUT_SYNCED);
    await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
    await user.clear(screen.getByLabelText(popover.title));
    await user.type(screen.getByLabelText(popover.title), '2');
    await user.click(screen.getByRole('button', { name: popover.save }));

    await waitFor(() => expect(bodies).toEqual([{ dimensionalWeight: '2' }]));
    expect(previewCalls).toBe(0);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  describe('focus after the popover closes', () => {
    it('Cancel returns the focus to the cell button', async () => {
      const { user } = renderPopover(OVERRIDDEN_VARIANT);
      await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
      await user.click(screen.getByRole('button', { name: popover.cancel }));

      await waitFor(() => expect(screen.queryByLabelText(popover.title)).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: desiCell.overrideAria })).toHaveFocus(),
      );
    });

    it('a saved value returns the focus to the cell button', async () => {
      const bodies = capturePatches();
      const { user } = renderPopover(MISSING_VARIANT);
      await user.click(screen.getByRole('button', { name: desiCell.addDesi }));
      await user.type(screen.getByLabelText(popover.title), '1,5');
      await user.click(screen.getByRole('button', { name: popover.save }));

      await waitFor(() => expect(bodies).toEqual([{ dimensionalWeight: '1.5' }]));
      await waitFor(() => expect(screen.queryByLabelText(popover.title)).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: desiCell.addDesi })).toHaveFocus(),
      );
    });

    it.each([
      ['confirmed', () => tClear('confirm')],
      ['cancelled', () => tCommon('cancel')],
    ])('a clear confirm %s returns the focus to the cell button', async (_how, label) => {
      capturePatches();
      serveBareDesiImpact();
      const { user } = renderPopover(OVERRIDE_WITHOUT_SYNCED);
      await user.click(screen.getByRole('button', { name: desiCell.overrideAria }));
      await user.click(screen.getByRole('button', { name: popover.reset }));

      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: label() }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: desiCell.overrideAria })).toHaveFocus(),
      );
    });
  });
});
