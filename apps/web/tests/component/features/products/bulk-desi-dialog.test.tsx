import type { QueryClient } from '@tanstack/react-query';
import { delay } from 'msw';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { DESI_WRITE_MAX_VARIANT_IDS } from '@pazarsync/utils';

import {
  BulkDesiDialog,
  type BulkDesiDialogProps,
} from '@/features/products/components/bulk-desi-dialog';
import { useBulkUpdateVariantDimensionalWeight } from '@/features/products/hooks/use-bulk-update-variant-dimensional-weight';

import trMessages from '../../../../messages/tr.json';
import { problemApiError, validationApiError } from '../../../helpers/api-error';
import { http, HttpResponse, server } from '../../../helpers/msw';
import { whileOfflineRendered } from '../../../helpers/offline';
import { createTestQueryClient, render, screen, waitFor, within } from '../../../helpers/render';

const toastSuccess = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));

// Turkish copy comes from the catalog so this file stays ASCII.
const bulkDesi = trMessages.products.bulkDesi;
const withCount = (template: string, count: number): string =>
  template.replace('{count}', String(count));

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-000000000002';
const VARIANT_IDS = [
  '00000000-0000-0000-0000-0000000000a1',
  '00000000-0000-0000-0000-0000000000a2',
];
const BULK_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/products/variants/dimensional-weight`;
const IMPACT_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

const tClear = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.desiCell.clearConfirm',
});
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });
const tNetwork = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.networkStatus',
});
const tBulkDesi = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.bulkDesi',
});

/** `count` distinct variant ids (UUID-shaped, as the API expects). */
function makeVariantIds(count: number): string[] {
  return Array.from(
    { length: count },
    (_, i) => `00000000-0000-0000-0001-${i.toString(16).padStart(12, '0')}`,
  );
}

// Counts the impact previews (the reset's DESI_CLEAR check) that reach the API.
function countImpactPosts(): { count: number } {
  const counter = { count: 0 };
  server.use(
    http.post(IMPACT_URL, () => {
      counter.count += 1;
      return HttpResponse.json({
        businessDate: '2026-01-01',
        changedOrderCount: 0,
        uncalculableOrderCount: 0,
        recalculatedOrderCount: 0,
        linkedProductCount: 0,
        linkedNotOnSaleVariantCount: 0,
        otherProductCount: 0,
        sharedAcrossProducts: false,
        otherProducts: [],
      });
    }),
  );
  return counter;
}

// Clearing the selection's desi leaves two of today's orders without one.
function serveBareDesiImpact(): void {
  server.use(
    http.post(IMPACT_URL, () =>
      HttpResponse.json({
        businessDate: '2026-01-01',
        changedOrderCount: 2,
        uncalculableOrderCount: 2,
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

function captureBulkPatches(): unknown[] {
  const bodies: unknown[] = [];
  server.use(
    http.patch(BULK_URL, async ({ request }) => {
      const body: unknown = await request.json();
      bodies.push(body);
      return HttpResponse.json({ updated: VARIANT_IDS.length });
    }),
  );
  return bodies;
}

/**
 * Owns the bulk desi mutation the way the bulk bar does: the harness stays mounted while
 * `open` toggles, so a save outlives a dismissed dialog.
 */
function DialogHarness(props: Omit<BulkDesiDialogProps, 'mutation'>): React.ReactElement {
  const mutation = useBulkUpdateVariantDimensionalWeight();
  return <BulkDesiDialog {...props} mutation={mutation} />;
}

function renderDialog(variantIds: string[] = VARIANT_IDS, queryClient?: QueryClient) {
  const onOpenChange = vi.fn();
  const onClearSelection = vi.fn();
  const result = render(
    <DialogHarness
      open
      onOpenChange={onOpenChange}
      orgId={ORG_ID}
      storeId={STORE_ID}
      variantIds={variantIds}
      onClearSelection={onClearSelection}
    />,
    { queryClient },
  );
  return { ...result, onOpenChange, onClearSelection };
}

/**
 * Waits until no write and no impact preview is in flight, then gives a late
 * request a moment to land, so "nothing was sent" is not read too early.
 */
async function requestsSettled(queryClient: QueryClient): Promise<void> {
  await waitFor(() => {
    expect(queryClient.isMutating()).toBe(0);
    expect(queryClient.isFetching()).toBe(0);
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
}

const applyButtonName = withCount(bulkDesi.apply, VARIANT_IDS.length);

describe('BulkDesiDialog', () => {
  // The parent keeps the dialog mounted and opens it through `open`, so the
  // typed value and an inline error must not survive a close.
  it('starts empty again when reopened after a cancelled attempt', async () => {
    const props = {
      onOpenChange: vi.fn(),
      orgId: ORG_ID,
      storeId: STORE_ID,
      variantIds: VARIANT_IDS,
      onClearSelection: vi.fn(),
    };
    const { user, rerender } = render(<DialogHarness open {...props} />);

    await user.type(screen.getByLabelText(bulkDesi.fieldLabel), '1.500');
    await user.click(screen.getByRole('button', { name: applyButtonName }));
    expect(screen.getByText(bulkDesi.errors.INVALID_DIMENSIONAL_WEIGHT_FORMAT)).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: bulkDesi.cancel }));
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
    rerender(<DialogHarness open={false} {...props} />);
    rerender(<DialogHarness open {...props} />);

    expect(screen.getByLabelText(bulkDesi.fieldLabel)).toHaveValue('');
    expect(screen.queryByText(bulkDesi.errors.INVALID_DIMENSIONAL_WEIGHT_FORMAT)).toBeNull();
  });

  // The mutation lives in the always-mounted dialog host, so dismissing the
  // dialog while the save is in flight still ends with the toast and the
  // cleared selection.
  it('still toasts and clears the selection when dismissed while the save is pending', async () => {
    toastSuccess.mockReset();
    server.use(
      http.patch(BULK_URL, async () => {
        await delay(50);
        return HttpResponse.json({ updated: VARIANT_IDS.length });
      }),
    );
    const props = {
      onOpenChange: vi.fn(),
      orgId: ORG_ID,
      storeId: STORE_ID,
      variantIds: VARIANT_IDS,
      onClearSelection: vi.fn(),
    };
    const { user, rerender } = render(<DialogHarness open {...props} />);

    await user.type(screen.getByLabelText(bulkDesi.fieldLabel), '2,5');
    await user.click(screen.getByRole('button', { name: applyButtonName }));
    await user.keyboard('{Escape}');
    expect(props.onOpenChange).toHaveBeenCalledWith(false);
    rerender(<DialogHarness open={false} {...props} />);

    await waitFor(() => expect(props.onClearSelection).toHaveBeenCalledTimes(1));
    expect(toastSuccess).toHaveBeenCalledWith(
      withCount(bulkDesi.toast.applied, VARIANT_IDS.length).replace('{value}', '2,5'),
    );
  });

  it('sends "2,5" as the dot string "2.5", toasts the Turkish value and closes', async () => {
    toastSuccess.mockReset();
    const bodies = captureBulkPatches();
    const { user, onOpenChange, onClearSelection } = renderDialog();

    await user.type(screen.getByLabelText(bulkDesi.fieldLabel), '2,5');
    await user.click(screen.getByRole('button', { name: applyButtonName }));

    await waitFor(() =>
      expect(bodies).toEqual([{ variantIds: VARIANT_IDS, dimensionalWeight: '2.5' }]),
    );
    await waitFor(() => expect(onClearSelection).toHaveBeenCalledTimes(1));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(toastSuccess).toHaveBeenCalledWith(
      withCount(bulkDesi.toast.applied, VARIANT_IDS.length).replace('{value}', '2,5'),
    );
  });

  it.each([
    ['', 'INVALID_DIMENSIONAL_WEIGHT_FORMAT'],
    ['abc', 'INVALID_DIMENSIONAL_WEIGHT_FORMAT'],
    ['2,555', 'INVALID_DIMENSIONAL_WEIGHT_FORMAT'],
    // A minus sign is a format error, as the backend answers.
    ['-1', 'INVALID_DIMENSIONAL_WEIGHT_FORMAT'],
    // A seller desi is at least 1 (Berkin 2026-11-23).
    ['0', 'INVALID_DIMENSIONAL_WEIGHT_TOO_SMALL'],
    ['1000', 'INVALID_DIMENSIONAL_WEIGHT_TOO_LARGE'],
  ] as const)('shows the error for %j and sends no request', async (raw, code) => {
    const bodies = captureBulkPatches();
    const { user, onClearSelection } = renderDialog();

    if (raw !== '') await user.type(screen.getByLabelText(bulkDesi.fieldLabel), raw);
    await user.click(screen.getByRole('button', { name: applyButtonName }));

    expect(await screen.findByText(bulkDesi.errors[code])).toBeInTheDocument();
    expect(bodies).toEqual([]);
    expect(onClearSelection).not.toHaveBeenCalled();
  });

  it('clears every selected override with null', async () => {
    toastSuccess.mockReset();
    const bodies = captureBulkPatches();
    const { user } = renderDialog();

    await user.click(screen.getByRole('button', { name: bulkDesi.clearAll }));

    await waitFor(() =>
      expect(bodies).toEqual([{ variantIds: VARIANT_IDS, dimensionalWeight: null }]),
    );
    await waitFor(() =>
      expect(toastSuccess).toHaveBeenCalledWith(
        withCount(bulkDesi.toast.cleared, VARIANT_IDS.length),
      ),
    );
  });

  it('clear all asks first', async () => {
    const bodies = captureBulkPatches();
    serveBareDesiImpact();
    const { user, onClearSelection } = renderDialog();

    await user.click(screen.getByRole('button', { name: bulkDesi.clearAll }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tClear('title'))).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('uncalculableDesi', { count: 2 }))).toBeInTheDocument();
    expect(bodies).toEqual([]);

    await user.click(within(dialog).getByRole('button', { name: tClear('confirm') }));
    await waitFor(() =>
      expect(bodies).toEqual([{ variantIds: VARIANT_IDS, dimensionalWeight: null }]),
    );
    await waitFor(() => expect(onClearSelection).toHaveBeenCalledTimes(1));
  });

  it('cancel sends no clear request', async () => {
    const bodies = captureBulkPatches();
    serveBareDesiImpact();
    const { user, onClearSelection } = renderDialog();

    await user.click(screen.getByRole('button', { name: bulkDesi.clearAll }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(bodies).toEqual([]);
    expect(onClearSelection).not.toHaveBeenCalled();
  });

  describe('focus', () => {
    it('cancelling the clear-all confirm returns the focus to the reset button', async () => {
      captureBulkPatches();
      serveBareDesiImpact();
      const { user } = renderDialog();
      const resetButton = screen.getByRole('button', { name: bulkDesi.clearAll });

      await user.click(resetButton);
      const confirm = await screen.findByRole('alertdialog');
      await user.click(within(confirm).getByRole('button', { name: tCommon('cancel') }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() => expect(resetButton).toHaveFocus());
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('a confirmed clear that fails returns the focus to the reset button', async () => {
      let attempts = 0;
      server.use(
        http.patch(BULK_URL, () => {
          attempts += 1;
          return HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, {
            status: 500,
          });
        }),
      );
      serveBareDesiImpact();
      const { user, onClearSelection } = renderDialog();
      const resetButton = screen.getByRole('button', { name: bulkDesi.clearAll });

      await user.click(resetButton);
      const confirm = await screen.findByRole('alertdialog');
      await user.click(within(confirm).getByRole('button', { name: tClear('confirm') }));

      await waitFor(() => expect(attempts).toBe(1));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() => expect(resetButton).toHaveFocus());
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(onClearSelection).not.toHaveBeenCalled();
    });

    it('closing with Cancel runs the onCloseAutoFocus prop', async () => {
      const onCloseAutoFocus = vi.fn();

      /** Owns `open` the way the bar does. */
      function OpenHarness(): React.ReactElement {
        const [open, setOpen] = React.useState(true);
        return (
          <DialogHarness
            open={open}
            onOpenChange={setOpen}
            orgId={ORG_ID}
            storeId={STORE_ID}
            variantIds={VARIANT_IDS}
            onClearSelection={vi.fn()}
            onCloseAutoFocus={onCloseAutoFocus}
          />
        );
      }
      const { user } = render(<OpenHarness />);

      await user.click(screen.getByRole('button', { name: bulkDesi.cancel }));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(onCloseAutoFocus).toHaveBeenCalledOnce());
    });
  });

  describe('variant limit', () => {
    it('refuses more variants than one write accepts before sending anything', async () => {
      const bodies = captureBulkPatches();
      const impact = countImpactPosts();
      const overLimit = DESI_WRITE_MAX_VARIANT_IDS + 1;
      const queryClient = createTestQueryClient();
      const { user, onClearSelection } = renderDialog(makeVariantIds(overLimit), queryClient);

      expect(
        screen.getByText(
          tBulkDesi('tooMany', { count: overLimit, max: DESI_WRITE_MAX_VARIANT_IDS }),
        ),
      ).toBeInTheDocument();
      expect(
        screen.getByRole('button', { name: withCount(bulkDesi.apply, overLimit) }),
      ).toBeDisabled();
      expect(screen.getByRole('button', { name: bulkDesi.clearAll })).toBeDisabled();

      await user.type(screen.getByLabelText(bulkDesi.fieldLabel), '2{Enter}');

      expect(screen.getByLabelText(bulkDesi.fieldLabel)).toHaveValue('2');
      await requestsSettled(queryClient);
      expect(bodies).toEqual([]);
      expect(impact.count).toBe(0);
      expect(onClearSelection).not.toHaveBeenCalled();
    });

    it('sends exactly DESI_WRITE_MAX_VARIANT_IDS variants in one write', async () => {
      const bodies = captureBulkPatches();
      const variantIds = makeVariantIds(DESI_WRITE_MAX_VARIANT_IDS);
      const { user, onClearSelection } = renderDialog(variantIds);

      expect(
        screen.queryByText(
          tBulkDesi('tooMany', {
            count: DESI_WRITE_MAX_VARIANT_IDS,
            max: DESI_WRITE_MAX_VARIANT_IDS,
          }),
        ),
      ).toBeNull();
      await user.type(screen.getByLabelText(bulkDesi.fieldLabel), '2');
      await user.click(
        screen.getByRole('button', {
          name: withCount(bulkDesi.apply, DESI_WRITE_MAX_VARIANT_IDS),
        }),
      );

      await waitFor(() => expect(bodies).toEqual([{ variantIds, dimensionalWeight: '2' }]));
      await waitFor(() => expect(onClearSelection).toHaveBeenCalledTimes(1));
    });

    // Version skew: the API may hold a lower limit than this web build.
    it('names a too-many refusal from the API and keeps the dialog open', async () => {
      server.use(
        http.patch(BULK_URL, () =>
          HttpResponse.json(
            validationApiError([{ field: 'variantIds', code: 'INVALID_VARIANT_IDS_TOO_MANY' }])
              .problem,
            { status: 422 },
          ),
        ),
      );
      const { user, onOpenChange, onClearSelection } = renderDialog();
      const input = screen.getByLabelText(bulkDesi.fieldLabel);

      await user.type(input, '2');
      await user.click(screen.getByRole('button', { name: applyButtonName }));

      expect(
        await screen.findByText(bulkDesi.errors.INVALID_VARIANT_IDS_TOO_MANY),
      ).toBeInTheDocument();
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(onClearSelection).not.toHaveBeenCalled();
      // The refusal is about the variant list: the typed value stays valid,
      // and editing it does not hide the refusal.
      expect(input).not.toBeInvalid();
      await user.type(input, '5');
      expect(screen.getByText(bulkDesi.errors.INVALID_VARIANT_IDS_TOO_MANY)).toBeInTheDocument();
      expect(input).not.toBeInvalid();
    });
  });

  describe('offline', () => {
    it('offline: apply and reset all are disabled, cancel is enabled, the note shows and nothing is sent', async () => {
      const bodies = captureBulkPatches();
      const impact = countImpactPosts();
      const queryClient = createTestQueryClient();

      await whileOfflineRendered(queryClient, async () => {
        const { user, onOpenChange } = renderDialog(VARIANT_IDS, queryClient);

        expect(screen.getByRole('button', { name: applyButtonName })).toBeDisabled();
        expect(screen.getByRole('button', { name: bulkDesi.clearAll })).toBeDisabled();
        expect(screen.getByText(tNetwork('sendDisabled'))).toHaveAttribute('role', 'status');

        // An Enter in the field sends nothing either.
        await user.type(screen.getByLabelText(bulkDesi.fieldLabel), '2{Enter}');
        await requestsSettled(queryClient);
        expect(bodies).toEqual([]);
        expect(impact.count).toBe(0);

        const cancel = screen.getByRole('button', { name: bulkDesi.cancel });
        expect(cancel).toBeEnabled();
        await user.click(cancel);
        expect(onOpenChange).toHaveBeenCalledWith(false);
      });
    });

    it('a drop with the clear-all confirm open disables Confirm with the note and keeps Cancel enabled', async () => {
      const bodies = captureBulkPatches();
      serveBareDesiImpact();
      const queryClient = createTestQueryClient();
      const { user } = renderDialog(VARIANT_IDS, queryClient);

      await user.click(screen.getByRole('button', { name: bulkDesi.clearAll }));
      const confirm = await screen.findByRole('alertdialog');
      const confirmButton = within(confirm).getByRole('button', { name: tClear('confirm') });
      await waitFor(() => expect(confirmButton).toBeEnabled());

      await whileOfflineRendered(queryClient, async () => {
        expect(confirmButton).toBeDisabled();
        expect(within(confirm).getByText(tNetwork('sendDisabled'))).toBeInTheDocument();
        const cancel = within(confirm).getByRole('button', { name: tCommon('cancel') });
        expect(cancel).toBeEnabled();

        await user.click(cancel);

        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      });
      expect(bodies).toEqual([]);
    });
  });
});
