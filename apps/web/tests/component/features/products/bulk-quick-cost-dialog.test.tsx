import { COST_WRITE_MAX_VARIANT_IDS } from '@pazarsync/utils';
import { type JsonBodyType } from 'msw';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { VatRateLabelKey } from '@/features/costs/lib/quick-amount-draft';
import { BulkQuickCostDialog } from '@/features/products/components/bulk-quick-cost-dialog';

import trMessages from '../../../../messages/tr.json';
import { problemApiError, validationApiError } from '../../../helpers/api-error';
import { server, http, HttpResponse } from '../../../helpers/msw';
import { setOnlineInAct, whileOfflineRendered } from '../../../helpers/offline';
import { createTestQueryClient, render, screen, waitFor, within } from '../../../helpers/render';

const toastSuccess = vi.hoisted(() => vi.fn());
const toastInfo = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: toastSuccess, info: toastInfo, error: vi.fn() } }));

beforeEach(() => {
  toastSuccess.mockClear();
  toastInfo.mockClear();
});

// Turkish copy comes from the catalog so the tests stay ASCII.
const tQuick = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.bulkCost.quick',
});
const tCostCell = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell',
});
const tConflict = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickConflict',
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
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tNetwork = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.networkStatus',
});

// --- Constants ---

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const VARIANT_A = 'bbbbbbbb-0000-0000-0000-000000000001';
const VARIANT_B = 'bbbbbbbb-0000-0000-0000-000000000002';
// Three selected ids, one of them twice: two targets.
const SELECTED_IDS = [VARIANT_A, VARIANT_B, VARIANT_A];
const TARGET = { kind: 'VARIANTS', variantIds: [VARIANT_A, VARIANT_B] };
const API = `http://localhost:3001/v1/organizations/${ORG_ID}`;
const QUICK_COSTS_URL = `${API}/quick-costs`;
const IMPACT_URL = `${API}/stores/${STORE_ID}/live-performance/today-order-impact`;

// --- Server ---

interface WriteReply {
  status: number;
  body: JsonBodyType;
}

function saved(changedVariantCount = 2): WriteReply {
  return { status: 200, body: { changedVariantCount, bufferEntriesPromoted: 0 } };
}

const CONFLICT: WriteReply = {
  status: 409,
  body: problemApiError(409, 'QUICK_COST_PURCHASE_PROFILE_CONFLICT', {
    profileIds: [PROFILE_ID],
    conflictingVariantCount: 1,
    targetVariantCount: 2,
    allLinksSingleQuantity: true,
  }).problem,
};

const VAT_REQUIRED: WriteReply = {
  status: 422,
  body: validationApiError([{ field: 'vatRate', code: 'QUICK_COST_VAT_RATE_REQUIRED' }]).problem,
};

interface Traffic {
  puts: unknown[];
  previews: unknown[];
}

// Serves the quick-cost write (answers in order, the last one repeats) and the
// today's-impact preview, recording every body.
function serve(puts: WriteReply[] = [saved()]): Traffic {
  const traffic: Traffic = { puts: [], previews: [] };
  server.use(
    http.put(QUICK_COSTS_URL, async ({ request }) => {
      traffic.puts.push(await request.json());
      const reply = puts[Math.min(traffic.puts.length - 1, puts.length - 1)];
      if (reply === undefined) throw new Error('No reply configured');
      return HttpResponse.json(reply.body, { status: reply.status });
    }),
    http.post(IMPACT_URL, async ({ request }) => {
      traffic.previews.push(await request.json());
      return HttpResponse.json({
        businessDate: '2026-01-01',
        changedOrderCount: 3,
        uncalculableOrderCount: 0,
        recalculatedOrderCount: 3,
        linkedProductCount: 0,
        linkedVariantCount: 0,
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

interface HarnessProps {
  variantIds: readonly string[];
  onDone: () => void;
}

/** Owns `open` the way the bar does, with a button that reopens the dialog. */
function Harness({ variantIds, onDone }: HarnessProps): React.ReactElement {
  const [open, setOpen] = React.useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Reopen
      </button>
      <BulkQuickCostDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={open}
        onOpenChange={setOpen}
        variantIds={variantIds}
        onDone={() => {
          onDone();
          setOpen(false);
        }}
      />
    </>
  );
}

function renderDialog(
  variantIds: readonly string[] = SELECTED_IDS,
): ReturnType<typeof render> & { onDone: ReturnType<typeof vi.fn> } {
  const onDone = vi.fn();
  const result = render(<Harness variantIds={variantIds} onDone={onDone} />);
  return { ...result, onDone };
}

/**
 * Models the close animation of the bar's dialog: `onDone` clears the selection, and the
 * dialog is still on screen (its `open` is never turned off here).
 */
function ClearingHarness({ onDone }: { onDone: () => void }): React.ReactElement {
  const [variantIds, setVariantIds] = React.useState<readonly string[]>(SELECTED_IDS);
  return (
    <BulkQuickCostDialog
      orgId={ORG_ID}
      storeId={STORE_ID}
      open
      onOpenChange={() => {}}
      variantIds={variantIds}
      onDone={() => {
        onDone();
        setVariantIds([]);
      }}
    />
  );
}

const bulkDialog = (count = 2): Promise<HTMLElement> =>
  screen.findByRole('dialog', { name: tQuick('title', { count }) });
const amountField = (): HTMLElement =>
  screen.getByRole('textbox', { name: tCostCell('purchaseInput') });
const vatSelect = (): HTMLElement =>
  screen.getByRole('combobox', { name: tCostCell('popover.vatLabel') });
const submitButton = (): HTMLElement => screen.getByRole('button', { name: tQuick('submit') });
const conflictDialog = (): Promise<HTMLElement> =>
  screen.findByRole('dialog', { name: tConflict('bulk.title') });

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
  screen.queryByRole('option', { name: tQuick('vatEachOwn') });

// --- Tests ---

describe('BulkQuickCostDialog', () => {
  it('the title counts the deduped targets', async () => {
    serve();
    renderDialog();
    expect(await bulkDialog(2)).toBeInTheDocument();
  });

  it("under each product's own rate it sends one PUT with the deduped ids and no vatRate", async () => {
    const traffic = serve();
    const { user } = renderDialog();
    await bulkDialog();

    expect(vatSelect()).toHaveTextContent(tQuick('vatEachOwn'));
    await user.type(amountField(), '150');
    await user.click(submitButton());

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: TARGET,
      amountGross: '150.00',
      detachPurchaseProfiles: false,
    });
  });

  it('a picked rate is sent', async () => {
    const traffic = serve();
    const { user } = renderDialog();
    await bulkDialog();

    await user.type(amountField(), '150');
    await openVatSelect(user);
    // The former 18% is no longer a current rate, so the list does not offer it.
    expect(
      screen.queryByRole('option', { name: tCostCell('popover.vatOption', { rate: 18 }) }),
    ).toBeNull();
    await user.click(screen.getByRole('option', { name: tVatRates('20') }));
    await user.click(submitButton());

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: TARGET,
      amountGross: '150.00',
      vatRate: 20,
      detachPurchaseProfiles: false,
    });
  });

  it('the note previews a quick cost set of the deduped ids', async () => {
    const traffic = serve();
    renderDialog();
    await bulkDialog();

    await waitFor(() => expect(traffic.previews).toHaveLength(1));
    expect(traffic.previews[0]).toEqual({ kind: 'QUICK_COST_SET', variantIds: TARGET.variantIds });
  });

  it("the note tells how many of today's orders are recalculated", async () => {
    serve();
    // The reached count differs, so the note is shown to read the recalculated one.
    server.use(
      http.post(IMPACT_URL, () =>
        HttpResponse.json({
          businessDate: '2026-01-01',
          changedOrderCount: 5,
          uncalculableOrderCount: 0,
          recalculatedOrderCount: 4,
          linkedProductCount: 0,
          linkedVariantCount: 0,
          linkedNotOnSaleVariantCount: 0,
          otherProductCount: 0,
          sharedAcrossProducts: false,
          otherProducts: [],
        }),
      ),
    );
    renderDialog();
    const dialog = await bulkDialog();

    expect(await within(dialog).findByText(tImpact('note', { count: 4 }))).toBeInTheDocument();
    expect(within(dialog).queryByText(tImpact('note', { count: 5 }))).toBeNull();
  });

  it('an empty id list asks no preview (the server would refuse it)', async () => {
    const traffic = serve();
    const { user } = renderDialog([]);
    await bulkDialog(0);

    // Typing lets a preview asked on mount reach the server before the check.
    await user.type(amountField(), '150');
    expect(amountField()).toHaveValue('150');

    expect(traffic.previews).toEqual([]);
  });

  it('above the cap it shows both numbers, disables Write and sends neither the PUT nor the preview', async () => {
    const traffic = serve();
    const tooMany = Array.from(
      { length: COST_WRITE_MAX_VARIANT_IDS + 1 },
      (_, index) => `cccccccc-0000-0000-0000-${String(index).padStart(12, '0')}`,
    );
    const { user } = renderDialog(tooMany);
    await bulkDialog(tooMany.length);
    expect(submitButton()).toBeDisabled();

    await user.type(amountField(), '150{Enter}');

    // The visible outcome first: the cap message stays and Write stays disabled.
    expect(
      await screen.findByText(
        tQuick('tooMany', { count: tooMany.length, max: COST_WRITE_MAX_VARIANT_IDS }),
      ),
    ).toBeInTheDocument();
    expect(submitButton()).toBeDisabled();
    expect(traffic.puts).toEqual([]);
    expect(traffic.previews).toEqual([]);
  });

  it('409 opens the bulk conflict dialog with Cancel focused and no profile update; write to all resends with detach', async () => {
    // Two targets, one changed: the toast counts the one the server changed.
    const traffic = serve([CONFLICT, saved(1)]);
    const { user, onDone } = renderDialog();
    await bulkDialog();

    await user.type(amountField(), '150{Enter}');

    const dialog = await conflictDialog();
    expect(within(dialog).getByRole('button', { name: tCommon('cancel') })).toHaveFocus();
    expect(within(dialog).queryByRole('button', { name: tConflict('updateProfile') })).toBeNull();

    await user.click(within(dialog).getByRole('button', { name: tConflict('writeToAll') }));

    await waitFor(() => expect(traffic.puts).toHaveLength(2));
    expect(traffic.puts[1]).toEqual({
      target: TARGET,
      amountGross: '150.00',
      detachPurchaseProfiles: true,
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(tQuick('success', { count: 1 }));
  });

  it('409, write to all, 422 VAT: the VAT select is marked, and the next submit carries detach without a second question', async () => {
    const traffic = serve([CONFLICT, VAT_REQUIRED, saved()]);
    const { user, onDone } = renderDialog();
    await bulkDialog();

    await user.type(amountField(), '150{Enter}');
    const dialog = await conflictDialog();
    await user.click(within(dialog).getByRole('button', { name: tConflict('writeToAll') }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: tConflict('bulk.title') })).toBeNull(),
    );
    expect(vatSelect()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent(
      tQuickErrors('QUICK_COST_VAT_RATE_REQUIRED'),
    );
    expect(amountField()).toHaveValue('150');

    // Sending "each product's own rate" again would be refused again and drop the answer.
    await openVatSelect(user);
    expect(eachOwnOption()).toBeNull();
    await user.click(screen.getByRole('option', { name: tVatRates('20') }));
    await user.click(submitButton());

    await waitFor(() => expect(traffic.puts).toHaveLength(3));
    expect(traffic.puts[2]).toEqual({
      target: TARGET,
      amountGross: '150.00',
      vatRate: 20,
      detachPurchaseProfiles: true,
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: tConflict('bulk.title') })).toBeNull();
  });

  it('409, write to all, 422 VAT, then closing and reopening: the next submit sends detach false', async () => {
    const traffic = serve([CONFLICT, VAT_REQUIRED, saved()]);
    const { user } = renderDialog();
    await bulkDialog();

    await user.type(amountField(), '150{Enter}');
    const dialog = await conflictDialog();
    await user.click(within(dialog).getByRole('button', { name: tConflict('writeToAll') }));
    await waitFor(() => expect(vatSelect()).toHaveAttribute('aria-invalid', 'true'));

    await user.click(screen.getByRole('button', { name: tCommon('close') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Reopen' }));
    await bulkDialog();

    expect(amountField()).toHaveValue('');
    // A new opening offers "each product's own rate" again, as its starting choice.
    expect(vatSelect()).toHaveTextContent(tQuick('vatEachOwn'));
    await user.type(amountField(), '150');
    await pickVatRate(user, '20');
    await user.click(submitButton());

    await waitFor(() => expect(traffic.puts).toHaveLength(3));
    expect(traffic.puts[2]).toEqual({
      target: TARGET,
      amountGross: '150.00',
      vatRate: 20,
      detachPurchaseProfiles: false,
    });
  });

  it('422 VAT on the first submit marks the select and keeps the dialog; a picked rate then succeeds', async () => {
    const traffic = serve([VAT_REQUIRED, saved()]);
    const { user, onDone } = renderDialog();
    await bulkDialog();

    await user.type(amountField(), '150{Enter}');

    await waitFor(() => expect(vatSelect()).toHaveAttribute('aria-invalid', 'true'));
    expect(screen.getByRole('alert')).toHaveTextContent(
      tQuickErrors('QUICK_COST_VAT_RATE_REQUIRED'),
    );
    expect(screen.getByRole('dialog', { name: tQuick('title', { count: 2 }) })).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();

    // "Each product's own rate" was just refused: it is not offered again, also after a pick.
    await openVatSelect(user);
    expect(eachOwnOption()).toBeNull();
    await user.click(screen.getByRole('option', { name: tVatRates('1') }));
    await openVatSelect(user);
    expect(eachOwnOption()).toBeNull();
    await user.click(screen.getByRole('option', { name: tVatRates('10') }));
    await user.click(submitButton());

    await waitFor(() => expect(traffic.puts).toHaveLength(2));
    expect(traffic.puts[1]).toEqual({
      target: TARGET,
      amountGross: '150.00',
      vatRate: 10,
      detachPurchaseProfiles: false,
    });
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  });

  it('reads a dot followed by two digits as the decimal', async () => {
    const traffic = serve();
    const { user } = renderDialog();
    await bulkDialog();

    await user.type(amountField(), '12.50{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: TARGET,
      amountGross: '12.50',
      detachPurchaseProfiles: false,
    });
  });

  it.each(['-150'])('"%s" shows the invalid message and sends nothing', async (text) => {
    const traffic = serve();
    const { user } = renderDialog();
    await bulkDialog();

    await user.type(amountField(), `${text}{Enter}`);

    expect(await screen.findByRole('alert')).toHaveTextContent(tCostCell('popover.amountInvalid'));
    expect(amountField()).toHaveAttribute('aria-invalid', 'true');
    expect(traffic.puts).toEqual([]);
  });

  it('a 13-digit barcode shows the too-large message and sends nothing', async () => {
    const traffic = serve();
    const { user } = renderDialog();
    await bulkDialog();

    await user.type(amountField(), '8690000000017{Enter}');

    expect(await screen.findByRole('alert')).toHaveTextContent(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(amountField()).toHaveAttribute('aria-invalid', 'true');
    expect(amountField()).toHaveAccessibleDescription(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(traffic.puts).toEqual([]);
  });

  it('success with changedVariantCount 0 shows the unchanged message and calls onDone', async () => {
    serve([saved(0)]);
    const { user, onDone } = renderDialog();
    await bulkDialog();

    await user.type(amountField(), '150{Enter}');

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(toastInfo).toHaveBeenCalledTimes(1);
    expect(toastInfo).toHaveBeenCalledWith(tQuick('unchanged'));
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('success toasts the server changed count, not the target count', async () => {
    serve([saved(1)]);
    const { user, onDone } = renderDialog();
    // The title still counts the two deduped targets.
    await bulkDialog(2);

    await user.type(amountField(), '150{Enter}');

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(tQuick('success', { count: 1 }));
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('a selection cleared by onDone while the dialog is still closing keeps its count and previews no empty list', async () => {
    const traffic = serve([saved()]);
    const onDone = vi.fn();
    const { user } = render(<ClearingHarness onDone={onDone} />);
    await bulkDialog();

    await user.type(amountField(), '150{Enter}');

    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    // The dialog keeps the ids it opened with: still two products, never zero.
    expect(await bulkDialog(2)).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: tQuick('title', { count: 0 }) })).toBeNull();
    expect(traffic.previews.length).toBeGreaterThan(0);
    for (const body of traffic.previews) {
      expect(body).toEqual({ kind: 'QUICK_COST_SET', variantIds: TARGET.variantIds });
    }
  });

  it('a 422 whose field code the web does not map shows the INVALID_FIELD text', async () => {
    const traffic = serve([
      {
        status: 422,
        body: validationApiError([{ field: 'amountGross', code: 'SOMETHING_NEW' }]).problem,
      },
    ]);
    const { user, onDone } = renderDialog();
    await bulkDialog();

    await user.type(amountField(), '150{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(await screen.findByText(tQuickErrors('INVALID_FIELD'))).toBeInTheDocument();
    expect(onDone).not.toHaveBeenCalled();
  });

  it('a second Enter while the saved dialog is still closing sends no second PUT', async () => {
    const traffic = serve([saved()]);
    const onDone = vi.fn();
    const { user } = render(<ClearingHarness onDone={onDone} />);
    await bulkDialog();

    await user.type(amountField(), '150{Enter}');
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    // The write has settled: only the save itself can stop the next Enter now.
    await waitFor(() => expect(amountField()).not.toHaveAttribute('readonly'));

    await user.type(amountField(), '{Enter}');
    // Lets a request fired by the second Enter reach the handler before the check.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(traffic.puts).toHaveLength(1);
    expect(onDone).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledTimes(1);
  });

  it('after a successful write to all, an Enter in the closing dialog sends no further PUT', async () => {
    const traffic = serve([CONFLICT, saved()]);
    const onDone = vi.fn();
    const { user } = render(<ClearingHarness onDone={onDone} />);
    await bulkDialog();

    await user.type(amountField(), '150{Enter}');
    const dialog = await conflictDialog();
    await user.click(within(dialog).getByRole('button', { name: tConflict('writeToAll') }));
    await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: tConflict('bulk.title') })).toBeNull(),
    );
    await waitFor(() => expect(amountField()).not.toHaveAttribute('readonly'));
    // Lets the conflict dialog's close hand the focus on; a closing dialog keeps it away.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(amountField()).not.toHaveFocus();

    await user.type(amountField(), '{Enter}');
    // Lets a request fired by the Enter reach the handler before the check.
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(traffic.puts).toHaveLength(2);
    expect(onDone).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['Cancel', 'cancel'],
    ['Escape', 'escape'],
  ] as const)(
    '%s in the conflict dialog hands the focus back to the amount field',
    async (_label, way) => {
      serve([CONFLICT]);
      const { user } = renderDialog();
      await bulkDialog();

      await user.type(amountField(), '150{Enter}');
      const dialog = await conflictDialog();
      if (way === 'cancel') {
        await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));
      } else {
        await user.keyboard('{Escape}');
      }

      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: tConflict('bulk.title') })).toBeNull(),
      );
      await waitFor(() => expect(amountField()).toHaveFocus());
      expect(screen.getByRole('dialog', { name: tQuick('title', { count: 2 }) })).toBeVisible();
    },
  );

  it('refuses to close while a write runs and closes after the reply', async () => {
    serve();
    let releaseReply = (): void => {};
    const replyGate = new Promise<void>((resolve) => {
      releaseReply = () => resolve();
    });
    const puts: unknown[] = [];
    server.use(
      http.put(QUICK_COSTS_URL, async ({ request }) => {
        puts.push(await request.json());
        await replyGate;
        // A refusal the form shows inline: the dialog stays open after the reply.
        return HttpResponse.json(
          validationApiError([{ field: 'amountGross', code: 'SOMETHING_NEW' }]).problem,
          { status: 422 },
        );
      }),
    );
    const { user, onDone } = renderDialog();
    await bulkDialog();

    try {
      await user.type(amountField(), '150{Enter}');
      await waitFor(() => expect(puts).toHaveLength(1));
      await waitFor(() => expect(amountField()).toHaveAttribute('readonly'));

      await user.keyboard('{Escape}');
      expect(screen.getByRole('dialog', { name: tQuick('title', { count: 2 }) })).toBeVisible();
    } finally {
      releaseReply();
    }

    expect(await screen.findByText(tQuickErrors('INVALID_FIELD'))).toBeInTheDocument();
    await waitFor(() => expect(amountField()).not.toHaveAttribute('readonly'));
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onDone).not.toHaveBeenCalled();
  });
});

describe('BulkQuickCostDialog offline', () => {
  // Offline, the spinner of a paused read can be a second status: the note is found by its text.
  const offlineNote = (): HTMLElement => screen.getByText(tNetwork('sendDisabled'));

  it('offline: submit is disabled with the offline note, and Escape closes the dialog', async () => {
    const traffic = serve();
    const queryClient = createTestQueryClient();
    const onOpenChange = vi.fn();

    await whileOfflineRendered(queryClient, async () => {
      const { user, unmount } = render(
        <BulkQuickCostDialog
          orgId={ORG_ID}
          storeId={STORE_ID}
          open
          onOpenChange={onOpenChange}
          variantIds={SELECTED_IDS}
          onDone={vi.fn()}
        />,
        { queryClient },
      );
      await bulkDialog();

      expect(submitButton()).toBeDisabled();
      expect(offlineNote()).toHaveAttribute('role', 'status');

      // An Enter in the field sends nothing either.
      await user.type(amountField(), '150{Enter}');
      await user.keyboard('{Escape}');

      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(traffic.puts).toEqual([]);
      // This host never closes: unmounted inside the offline window, so its impact note
      // cannot fetch again once the cache is cleared and outlive the test.
      unmount();
    });
  });

  it('back online: submit is enabled again and the note is gone', async () => {
    const traffic = serve();
    const queryClient = createTestQueryClient();

    await whileOfflineRendered(queryClient, async () => {
      const { user } = render(<Harness variantIds={SELECTED_IDS} onDone={vi.fn()} />, {
        queryClient,
      });
      await bulkDialog();
      expect(submitButton()).toBeDisabled();
      const note = offlineNote();

      setOnlineInAct(true);

      expect(submitButton()).toBeEnabled();
      expect(screen.queryByText(tNetwork('sendDisabled'))).toBeNull();
      // The status region stays mounted and empty, so the next drop is announced.
      expect(note).toBeInTheDocument();
      expect(note).toBeEmptyDOMElement();

      await user.type(amountField(), '150{Enter}');
      await waitFor(() => expect(traffic.puts).toHaveLength(1));
    });
  });

  it('a drop with the conflict dialog open disables write to all; Cancel and then Escape close both dialogs', async () => {
    const traffic = serve([CONFLICT, saved()]);
    const queryClient = createTestQueryClient();
    const { user } = render(<Harness variantIds={SELECTED_IDS} onDone={vi.fn()} />, {
      queryClient,
    });
    await bulkDialog();
    await user.type(amountField(), '150{Enter}');
    const dialog = await conflictDialog();
    const writeToAll = within(dialog).getByRole('button', { name: tConflict('writeToAll') });
    expect(writeToAll).toBeEnabled();

    await whileOfflineRendered(queryClient, async () => {
      expect(writeToAll).toBeDisabled();
      expect(within(dialog).getByText(tNetwork('sendDisabled'))).toBeInTheDocument();
      const cancel = within(dialog).getByRole('button', { name: tCommon('cancel') });
      expect(cancel).toBeEnabled();

      await user.click(cancel);

      await waitFor(() =>
        expect(screen.queryByRole('dialog', { name: tConflict('bulk.title') })).toBeNull(),
      );
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });
    expect(traffic.puts).toHaveLength(1);
  });
});
