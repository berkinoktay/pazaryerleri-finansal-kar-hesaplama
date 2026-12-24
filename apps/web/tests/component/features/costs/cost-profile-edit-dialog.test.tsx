import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { COST_PROFILE_NOTE_MAX_LENGTH } from '@pazarsync/utils';

import { CostProfileCreateDialog } from '@/features/costs/components/cost-profile-create-dialog';
import {
  CostChargeBasis,
  CostProfileType,
  type CostProfile,
} from '@/features/costs/types/cost-profile.types';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

import enMessages from '../../../../messages/en.json';
import trMessages from '../../../../messages/tr.json';
import { problemApiError, validationApiError } from '../../../helpers/api-error';
import {
  chargeBasisRadio,
  pickFormVatRate,
  queryChargeBasisChoice,
} from '../../../helpers/cost-profile-form';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { render, screen, waitFor, within } from '../../../helpers/render';

// Expected copy comes from the catalog so these tests stay ASCII.
const tForm = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.form' });
const tEditConfirm = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.editConfirm',
});
const tCreate = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.createDialog',
});
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });
const tTypes = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.types' });
const tVatRates = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.vatRates',
});
// The amount form reuses the in-place editor's message for an amount with more
// than two fraction digits.
const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});
// ...and the quick cost entry's message for an amount above the stored ceiling.
const tQuickCostErrors = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickCost.errors',
});

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILE_ID = '00000000-0000-0000-0000-0000000000c1';
const API = 'http://localhost:3001/v1';
const PROFILE_URL = `${API}/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`;
const IMPACT_URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

const PROFILE: CostProfile = {
  id: PROFILE_ID,
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Packaging cost',
  type: 'OTHER',
  chargeBasis: 'PER_UNIT',
  amountGross: '10.00',
  vatRate: 20,
  note: null,
  archivedAt: null,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-05-01T00:00:00Z',
  updatedAt: '2026-05-01T00:00:00Z',
};

const ZERO_IMPACT: TodayOrderImpact = {
  businessDate: '2026-01-01',
  changedOrderCount: 0,
  uncalculableOrderCount: 0,
  recalculatedOrderCount: 0,
  linkedProductCount: 0,
  linkedVariantCount: 0,
  linkedNotOnSaleVariantCount: 0,
  otherProductCount: 0,
  sharedAcrossProducts: false,
  otherProducts: [],
};

// The profile is linked to this product and two others; three of today's orders change.
const SHARED_IMPACT: TodayOrderImpact = {
  ...ZERO_IMPACT,
  changedOrderCount: 3,
  recalculatedOrderCount: 3,
  linkedProductCount: 3,
  linkedVariantCount: 3,
  otherProductCount: 2,
  sharedAcrossProducts: true,
  otherProducts: [
    { productId: 'product-a', title: 'Blue shirt', imageUrl: null },
    { productId: 'product-b', title: 'Red shirt', imageUrl: null },
  ],
};

// The profile is linked only to sizes of one product.
const SIZES_ONLY_IMPACT: TodayOrderImpact = {
  ...ZERO_IMPACT,
  changedOrderCount: 2,
  recalculatedOrderCount: 2,
  linkedProductCount: 1,
  linkedVariantCount: 2,
};

// Serves the preview with the given impact and counts the preview requests.
function serveImpact(impact: TodayOrderImpact): () => number {
  let calls = 0;
  server.use(
    http.post(IMPACT_URL, () => {
      calls += 1;
      return HttpResponse.json(impact);
    }),
  );
  return () => calls;
}

function serveFailedImpact(): void {
  server.use(
    http.post(IMPACT_URL, () =>
      HttpResponse.json(
        {
          type: 'about:blank',
          title: 'Internal Server Error',
          status: 500,
          code: 'INTERNAL_ERROR',
          detail: 'boom',
        },
        { status: 500, headers: { 'content-type': 'application/problem+json' } },
      ),
    ),
  );
}

// Counts the PATCH requests and keeps their bodies.
function servePatch(): { bodies: unknown[] } {
  const bodies: unknown[] = [];
  server.use(
    http.patch(PROFILE_URL, async ({ request }) => {
      const body: unknown = await request.json();
      bodies.push(body);
      return HttpResponse.json(PROFILE);
    }),
  );
  return { bodies };
}

function renderEditDialog(profile: CostProfile = PROFILE): ReturnType<typeof render> & {
  onOpenChange: ReturnType<typeof vi.fn>;
  onSuccess: ReturnType<typeof vi.fn>;
} {
  const onOpenChange = vi.fn();
  const onSuccess = vi.fn();
  const result = render(
    <CostProfileCreateDialog
      orgId={ORG_ID}
      storeId={STORE_ID}
      open
      onOpenChange={onOpenChange}
      onSuccess={onSuccess}
      editProfile={profile}
    />,
  );
  return { ...result, onOpenChange, onSuccess };
}

/**
 * The owner of an edit dialog: it closes the dialog when the save closes it, renders a
 * sentinel button outside and passes the test's onCloseAutoFocus to the dialog.
 */
function EditDialogOwner({
  sentinel,
  onCloseAutoFocus,
}: {
  sentinel: React.RefObject<HTMLButtonElement | null>;
  onCloseAutoFocus: (event: Event) => void;
}): React.ReactElement {
  const [open, setOpen] = React.useState(true);
  return (
    <>
      <button ref={sentinel} type="button">
        Sentinel
      </button>
      <CostProfileCreateDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={open}
        onOpenChange={setOpen}
        editProfile={PROFILE}
        onCloseAutoFocus={onCloseAutoFocus}
      />
    </>
  );
}

async function typeAmount(user: ReturnType<typeof render>['user'], amount: string): Promise<void> {
  const input = screen.getByLabelText(tForm('fields.amountGross'));
  await user.clear(input);
  await user.type(input, amount);
}

// Answers every PATCH with a 422 refusing the amount as too large; counts the requests.
function serveAmountTooLargePatch(): () => number {
  let calls = 0;
  const problem = validationApiError([{ field: 'amountGross', code: 'AMOUNT_TOO_LARGE' }]).problem;
  server.use(
    http.patch(PROFILE_URL, () => {
      calls += 1;
      return HttpResponse.json(problem, {
        status: 422,
        headers: { 'content-type': 'application/problem+json' },
      });
    }),
  );
  return () => calls;
}

/** The field shows the message under itself: marked invalid and described by it. */
function expectMessageUnder(input: HTMLElement, message: HTMLElement): void {
  expect(input).toHaveAttribute('aria-invalid', 'true');
  expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(message.id);
}

// Answers every PATCH with a problem of the given status and code; counts the requests.
function serveRefusedPatch(status: number, code: string): () => number {
  let calls = 0;
  const problem = problemApiError(status, code).problem;
  server.use(
    http.patch(PROFILE_URL, () => {
      calls += 1;
      return HttpResponse.json(problem, {
        status,
        headers: { 'content-type': 'application/problem+json' },
      });
    }),
  );
  return () => calls;
}

// Types a new amount, saves, and confirms the priced edit of the shared profile.
async function confirmPricedEdit(
  user: ReturnType<typeof render>['user'],
  amount: string,
): Promise<HTMLElement> {
  await typeAmount(user, amount);
  await user.click(screen.getByRole('button', { name: tForm('submit') }));
  const confirm = await screen.findByRole('alertdialog');
  await user.click(within(confirm).getByRole('button', { name: tEditConfirm('confirm') }));
  return confirm;
}

describe('CostProfileCreateDialog in edit mode', () => {
  it("shows how many of today's orders an edit reaches", async () => {
    serveImpact({
      ...ZERO_IMPACT,
      changedOrderCount: 4,
      recalculatedOrderCount: 4,
      linkedProductCount: 1,
    });
    const { user } = renderEditDialog();

    await typeAmount(user, '30,00');

    expect(await screen.findByText(tImpact('note', { count: 4 }))).toBeInTheDocument();
  });

  it('the note shows only while a priced field differs from the saved profile', async () => {
    const previewCalls = serveImpact({
      ...ZERO_IMPACT,
      changedOrderCount: 4,
      recalculatedOrderCount: 4,
      linkedProductCount: 1,
    });
    const { user } = renderEditDialog();
    const note = tImpact('note', { count: 4 });

    // A name- or note-only edit recalculates nothing: no line, no preview.
    const nameInput = screen.getByLabelText(tForm('fields.name'));
    await user.clear(nameInput);
    await user.type(nameInput, 'Renamed cost');
    await user.type(screen.getByLabelText(tForm('fields.note')), 'A note');
    expect(screen.queryByText(note)).toBeNull();
    expect(previewCalls()).toBe(0);

    // Positive control: an amount change shows the line.
    await typeAmount(user, '30,00');
    expect(await screen.findByText(note)).toBeInTheDocument();

    // Back to the saved '10.00' in another notation: the line goes again.
    await typeAmount(user, '10');
    await waitFor(() => expect(screen.queryByText(note)).toBeNull());
  });

  it('an amount change of a shared profile asks first', async () => {
    serveImpact(SHARED_IMPACT);
    const { bodies } = servePatch();
    const { user, onOpenChange } = renderEditDialog();

    await typeAmount(user, '30,00');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tEditConfirm('title'))).toBeInTheDocument();
    expect(within(dialog).getByText(tEditConfirm('description'))).toBeInTheDocument();
    expect(within(dialog).getByText('Blue shirt')).toBeInTheDocument();
    expect(within(dialog).getByText('Red shirt')).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('changedOrders', { count: 3 }))).toBeInTheDocument();
    expect(bodies).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: tEditConfirm('confirm') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ amountGross: '30.00' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('saves without a dialog when the profile is linked only to sizes of one product', async () => {
    serveImpact(SIZES_ONLY_IMPACT);
    const { bodies } = servePatch();
    const { user, onOpenChange } = renderEditDialog();

    await typeAmount(user, '30,00');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ amountGross: '30.00' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('pre-fills the saved amount with two decimals', () => {
    renderEditDialog();

    // The saved '10.00' is shown in Turkish notation with both decimals kept.
    expect(screen.getByLabelText(tForm('fields.amountGross'))).toHaveValue('10,00');
  });

  it('focusing the amount selects the saved amount, so typing replaces it', async () => {
    serveImpact(SIZES_ONLY_IMPACT);
    const { bodies } = servePatch();
    const { user } = renderEditDialog();
    const input = screen.getByLabelText(tForm('fields.amountGross'));

    await user.click(input);
    expect(input).toHaveProperty('selectionStart', 0);
    expect(input).toHaveProperty('selectionEnd', '10,00'.length);
    await user.keyboard('95');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ amountGross: '95.00' });
  });

  it('sends a Turkish grouped amount in dot notation', async () => {
    serveImpact(SIZES_ONLY_IMPACT);
    const { bodies } = servePatch();
    const { user } = renderEditDialog();

    await typeAmount(user, '1.250,50');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ amountGross: '1250.50' });
  });

  it('refuses more than two fraction digits and sends nothing', async () => {
    serveImpact(SIZES_ONLY_IMPACT);
    const { bodies } = servePatch();
    const { user, onOpenChange } = renderEditDialog();

    await typeAmount(user, '12,505');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    // Refused, not rounded to 12,51.
    expect(await screen.findByText(tPopover('amountInvalid'))).toBeInTheDocument();
    expect(screen.getByLabelText(tForm('fields.amountGross'))).toHaveValue('12,505');
    expect(bodies).toHaveLength(0);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('an unparsable amount says it is invalid, not missing, and sends nothing', async () => {
    serveImpact(SIZES_ONLY_IMPACT);
    const { bodies } = servePatch();
    const { user, onOpenChange } = renderEditDialog();

    await typeAmount(user, '1,2,3');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    expect(await screen.findByText(tPopover('amountInvalid'))).toBeInTheDocument();
    expect(screen.queryByText(tForm('validation.amountRequired'))).not.toBeInTheDocument();
    expect(bodies).toHaveLength(0);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('a cleared amount says it is required, not invalid, and sends nothing', async () => {
    serveImpact(SIZES_ONLY_IMPACT);
    const { bodies } = servePatch();
    const { user, onOpenChange } = renderEditDialog();

    await user.clear(screen.getByLabelText(tForm('fields.amountGross')));
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    expect(await screen.findByText(tForm('validation.amountRequired'))).toBeInTheDocument();
    expect(screen.queryByText(tPopover('amountInvalid'))).not.toBeInTheDocument();
    expect(bodies).toHaveLength(0);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('a name-only change saves without the preview gate', async () => {
    const previewCalls = serveImpact(SHARED_IMPACT);
    const { bodies } = servePatch();
    const { user } = renderEditDialog();

    const nameInput = screen.getByLabelText(tForm('fields.name'));
    await user.clear(nameInput);
    await user.type(nameInput, 'Renamed cost');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ name: 'Renamed cost' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // Neither a note nor the gate asked for a preview.
    expect(previewCalls()).toBe(0);
  });

  it("a basis-only change of a shared profile asks first and shows today's orders", async () => {
    serveImpact(SHARED_IMPACT);
    const { bodies } = servePatch();
    const { user, onOpenChange } = renderEditDialog();
    expect(screen.queryByText(tImpact('note', { count: 3 }))).toBeNull();

    await user.click(chargeBasisRadio('PER_ORDER'));
    expect(await screen.findByText(tImpact('note', { count: 3 }))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText('Blue shirt')).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('changedOrders', { count: 3 }))).toBeInTheDocument();
    expect(bodies).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: tEditConfirm('confirm') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ chargeBasis: 'PER_ORDER', amountGross: '10.00' });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('picking the saved basis again takes the note away', async () => {
    serveImpact(SHARED_IMPACT);
    const { user } = renderEditDialog();
    const note = tImpact('note', { count: 3 });

    await user.click(chargeBasisRadio('PER_ORDER'));
    expect(await screen.findByText(note)).toBeInTheDocument();

    await user.click(chargeBasisRadio('PER_UNIT'));
    await waitFor(() => expect(screen.queryByText(note)).toBeNull());
  });

  // The loaded basis may be out of date: sent along with another edit, it would undo a basis
  // change made elsewhere without asking.
  it.each(Object.values(CostChargeBasis))(
    'a name-only save of an expense loaded as %s does not ask, and leaves the basis out',
    async (chargeBasis) => {
      const previewCalls = serveImpact(SHARED_IMPACT);
      const { bodies } = servePatch();
      const { user } = renderEditDialog({ ...PROFILE, chargeBasis });

      await user.type(screen.getByLabelText(tForm('fields.name')), ' 2');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies[0]).toMatchObject({ name: `${PROFILE.name} 2` });
      expect(bodies[0]).not.toHaveProperty('chargeBasis');
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(previewCalls()).toBe(0);
    },
  );

  it('an amount change leaves the basis out', async () => {
    serveImpact(SIZES_ONLY_IMPACT);
    const { bodies } = servePatch();
    const { user } = renderEditDialog({ ...PROFILE, chargeBasis: 'PER_ORDER' });

    await typeAmount(user, '30,00');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ amountGross: '30.00' });
    expect(bodies[0]).not.toHaveProperty('chargeBasis');
  });

  it('the edit of a product cost offers no basis and sends none', async () => {
    const { bodies } = servePatch();
    const { user } = renderEditDialog({ ...PROFILE, type: 'COGS' });
    expect(queryChargeBasisChoice()).toBeNull();

    await user.type(screen.getByLabelText(tForm('fields.name')), ' 2');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).not.toHaveProperty('chargeBasis');
  });

  it('an unchanged save (the amount in another notation, the name padded) still sends one PATCH and closes', async () => {
    const previewCalls = serveImpact(SHARED_IMPACT);
    const { bodies } = servePatch();
    const { user, onOpenChange, onSuccess } = renderEditDialog();

    const nameInput = screen.getByLabelText(tForm('fields.name'));
    await user.clear(nameInput);
    await user.type(nameInput, ` ${PROFILE.name} `);
    // Focusing the amount selects it, so the paste replaces the seeded '10,00' at once.
    const amountInput = screen.getByLabelText(tForm('fields.amountGross'));
    await user.click(amountInput);
    await user.paste('10');
    expect(amountInput).toHaveValue('10');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    // The cached profile may be stale, so the web never skips the save: the API judges it.
    await waitFor(() => expect(bodies).toHaveLength(1));
    // The role is fixed at creation, so an edit never sends it; the basis goes only when changed.
    expect(bodies[0]).toEqual({
      name: ` ${PROFILE.name} `,
      amountGross: '10.00',
      vatRate: PROFILE.vatRate,
      note: null,
    });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
    expect(onSuccess).toHaveBeenCalledWith(PROFILE);
    expect(bodies).toHaveLength(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // Not a priced change: neither a note nor the gate asked for a preview.
    expect(previewCalls()).toBe(0);
  });

  it('clearing a saved note sends a null note, which clears it', async () => {
    const { bodies } = servePatch();
    const { user, onOpenChange } = renderEditDialog({ ...PROFILE, note: 'Fabric and sewing' });

    const noteInput = screen.getByLabelText(tForm('fields.note'));
    expect(noteInput).toHaveValue('Fabric and sewing');
    await user.clear(noteInput);
    await user.type(noteInput, '  ');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ name: PROFILE.name, note: null });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it('cancel sends no PATCH', async () => {
    serveImpact(SHARED_IMPACT);
    const { bodies } = servePatch();
    const { user, onOpenChange } = renderEditDialog();

    await typeAmount(user, '30,00');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(bodies).toHaveLength(0);
    // The edit dialog stays open with the typed amount.
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByLabelText(tForm('fields.amountGross'))).toHaveValue('30,00');
  });

  it('closing the dialog while the save is being checked sends nothing', async () => {
    // The save's preview is held, then answers "nothing to ask": without the
    // drop the save would go through once it lands.
    const { bodies } = servePatch();
    let releasePreview = (): void => {};
    const previewHeld = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    let previewCalls = 0;
    server.use(
      http.post(IMPACT_URL, async () => {
        previewCalls += 1;
        // The note's preview answers at once; the save's preview is held.
        if (previewCalls > 1) await previewHeld;
        return HttpResponse.json(SIZES_ONLY_IMPACT);
      }),
    );
    const { user, onOpenChange } = renderEditDialog();

    await typeAmount(user, '30,00');
    // The note's own preview has landed.
    await screen.findByText(tImpact('note', { count: 2 }));
    await user.click(screen.getByRole('button', { name: tForm('submit') }));
    await waitFor(() => expect(previewCalls).toBe(2));

    try {
      await user.keyboard('{Escape}');
      expect(onOpenChange).toHaveBeenCalledWith(false);
    } finally {
      releasePreview();
    }

    // Give the released preview time to land; nothing is written.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bodies).toHaveLength(0);
  });

  it('asks with the neutral copy when the preview fails', async () => {
    serveFailedImpact();
    const { bodies } = servePatch();
    const { user } = renderEditDialog();

    await typeAmount(user, '30,00');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tEditConfirm('unknownTitle'))).toBeInTheDocument();
    expect(within(dialog).getByText(tEditConfirm('unknownDescription'))).toBeInTheDocument();
    expect(within(dialog).queryByText(tEditConfirm('title'))).toBeNull();
    expect(within(dialog).getByText(tImpact('loadError'))).toBeInTheDocument();
    expect(bodies).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: tEditConfirm('confirm') }));
    await waitFor(() => expect(bodies).toHaveLength(1));
  });

  it('the edit dialog is described by its own text, not by the note label', () => {
    renderEditDialog();

    const dialog = screen.getByRole('dialog', { name: PROFILE.name });
    expect(dialog).toHaveAccessibleDescription(tCreate('editDescription'));
    expect(dialog).not.toHaveAccessibleDescription(tForm('fields.note'));
  });

  it('the edit description names the 00:00 close in both catalogs', () => {
    expect(tCreate('editDescription')).toMatch(/00:00/);
    expect(enMessages.costs.createDialog.editDescription).toMatch(/00:00/);
    expect(enMessages.costs.createDialog.editDescription).toMatch(/today/i);
  });

  it('create mode keeps its own description', () => {
    render(
      <CostProfileCreateDialog orgId={ORG_ID} storeId={STORE_ID} open onOpenChange={vi.fn()} />,
    );

    expect(screen.getByRole('dialog', { name: tCreate('title') })).toHaveAccessibleDescription(
      tCreate('description'),
    );
  });

  it('create mode shows no note and no dialog', async () => {
    const previewCalls = serveImpact(SHARED_IMPACT);
    let createCalls = 0;
    server.use(
      http.post(`${API}/organizations/${ORG_ID}/cost-profiles`, () => {
        createCalls += 1;
        return HttpResponse.json(PROFILE, { status: 201 });
      }),
    );
    const { user } = render(
      <CostProfileCreateDialog orgId={ORG_ID} storeId={STORE_ID} open onOpenChange={vi.fn()} />,
    );

    expect(screen.getByText(tCreate('title'))).toBeInTheDocument();
    await user.type(screen.getByLabelText(tForm('fields.name')), 'New cost');
    await typeAmount(user, '30,00');
    await pickFormVatRate(user, '20');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(createCalls).toBe(1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.queryByText(tImpact('note', { count: 3 }))).toBeNull();
    expect(previewCalls()).toBe(0);
  });

  describe('reads the amount the seller typed', () => {
    it('a dot followed by two digits is the decimal separator', async () => {
      serveImpact(SIZES_ONLY_IMPACT);
      const { bodies } = servePatch();
      const { user } = renderEditDialog();

      await typeAmount(user, '12.50');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies[0]).toMatchObject({ amountGross: '12.50' });
    });

    it('a dot followed by one digit is the decimal, three digits stay a thousands group', async () => {
      serveImpact(SIZES_ONLY_IMPACT);
      const { bodies } = servePatch();
      const { user } = renderEditDialog();

      await typeAmount(user, '12.5');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));
      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies[0]).toMatchObject({ amountGross: '12.50' });

      // The dialog stays open in this harness, so the same form saves again.
      await typeAmount(user, '1.250');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));
      await waitFor(() => expect(bodies).toHaveLength(2));
      expect(bodies[1]).toMatchObject({ amountGross: '1250.00' });
    });

    it('refuses a too-large or a negative amount with its own message and sends nothing', async () => {
      serveImpact(SIZES_ONLY_IMPACT);
      const { bodies } = servePatch();
      const { user, onOpenChange } = renderEditDialog();

      // Above the ceiling of the stored amount.
      await typeAmount(user, '10000000000');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));
      expect(await screen.findByText(tQuickCostErrors('AMOUNT_TOO_LARGE'))).toBeInTheDocument();

      await typeAmount(user, '-5');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));
      expect(await screen.findByText(tForm('validation.amountNegative'))).toBeInTheDocument();
      expect(screen.queryByText(tQuickCostErrors('AMOUNT_TOO_LARGE'))).not.toBeInTheDocument();

      expect(bodies).toHaveLength(0);
      expect(onOpenChange).not.toHaveBeenCalled();
    });

    it('the saved amount retyped in any notation shows no note; another amount shows it', async () => {
      serveImpact({
        ...ZERO_IMPACT,
        changedOrderCount: 4,
        recalculatedOrderCount: 4,
        linkedProductCount: 1,
      });
      const { user } = renderEditDialog();
      const note = tImpact('note', { count: 4 });
      const input = screen.getByLabelText(tForm('fields.amountGross'));

      // The saved '10.00' in each notation the form reads. Each round first shows the
      // note for another amount; clearing still counts as a change, so the note stays
      // mounted with its loaded preview. The saved amount then arrives in one paste
      // (no intermediate text): a wrong reading would leave the note visible at once.
      for (const saved of ['10,00', '10', '10.00']) {
        await typeAmount(user, '12.50');
        expect(await screen.findByText(note)).toBeInTheDocument();
        await user.clear(input);
        expect(screen.getByText(note)).toBeInTheDocument();
        await user.paste(saved);
        expect(input).toHaveValue(saved);
        expect(screen.queryByText(note)).toBeNull();
      }
    });
  });

  describe('the note limit and the fields the API refuses', () => {
    it('refuses a note longer than the limit and sends nothing; a note at the limit is sent', async () => {
      const { bodies } = servePatch();
      const { user } = renderEditDialog();
      const noteInput = screen.getByLabelText(tForm('fields.note'));

      await user.click(noteInput);
      await user.paste('x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH + 1));
      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      const message = await screen.findByText(
        tForm('validation.noteTooLong', { max: COST_PROFILE_NOTE_MAX_LENGTH }),
      );
      expectMessageUnder(noteInput, message);
      await waitFor(() => expect(noteInput).toHaveFocus());
      expect(bodies).toHaveLength(0);

      await user.clear(noteInput);
      await user.paste('x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH));
      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies[0]).toMatchObject({ note: 'x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH) });
    });

    it('shows an amount the API refused under the amount and keeps the dialog open with the typed text', async () => {
      // The note's preview while the amount is being retyped.
      serveImpact(ZERO_IMPACT);
      const patchCalls = serveAmountTooLargePatch();
      const { user, onOpenChange } = renderEditDialog();
      const amountInput = screen.getByLabelText(tForm('fields.amountGross'));

      // The saved '10.00' in another notation than the seeded '10,00' is not a priced
      // change, so the save of the renamed profile goes straight to the PATCH; the field
      // keeps that typed text.
      const nameInput = screen.getByLabelText(tForm('fields.name'));
      await user.clear(nameInput);
      await user.type(nameInput, 'Renamed cost');
      await typeAmount(user, '10');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      const message = await screen.findByText(tQuickCostErrors('AMOUNT_TOO_LARGE'));
      expectMessageUnder(amountInput, message);
      expect(amountInput).toHaveFocus();
      expect(amountInput).toHaveValue('10');
      expect(patchCalls()).toBe(1);
      expect(onOpenChange).not.toHaveBeenCalled();
    });
  });

  describe('a stored 18% rate, which is no longer a current one', () => {
    const OLD_RATE_PROFILE: CostProfile = { ...PROFILE, amountGross: '25.50', vatRate: 18 };
    const vatSelect = (): HTMLElement =>
      screen.getByRole('combobox', { name: tForm('fields.vatRate') });

    it('pre-fills the saved amount and the stored 18% rate; an untouched save sends them back in one PATCH', async () => {
      const previewCalls = serveImpact(SHARED_IMPACT);
      const { bodies } = servePatch();
      const { user } = renderEditDialog(OLD_RATE_PROFILE);

      expect(screen.getByLabelText(tForm('fields.amountGross'))).toHaveValue('25,50');
      expect(vatSelect()).toHaveTextContent(tPopover('vatOption', { rate: 18 }));
      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies[0]).toEqual({
        name: PROFILE.name,
        amountGross: '25.50',
        vatRate: 18,
        note: null,
      });
      expect(screen.queryByRole('alertdialog')).toBeNull();
      // Not a priced change: neither a note nor the gate asked for a preview.
      expect(previewCalls()).toBe(0);
    });

    it('an 18% profile shows its rate and offers it next to the current rates', async () => {
      const { user } = renderEditDialog(OLD_RATE_PROFILE);
      expect(vatSelect()).toHaveTextContent(tPopover('vatOption', { rate: 18 }));

      await user.click(vatSelect());

      const options = within(await screen.findByRole('listbox')).getAllByRole('option');
      expect(options.map((option) => option.textContent)).toEqual([
        tVatRates('0'),
        tVatRates('1'),
        tVatRates('10'),
        tPopover('vatOption', { rate: 18 }),
        tVatRates('20'),
      ]);
    });

    it('choosing 20% on an 18% profile is a priced change', async () => {
      const previewCalls = serveImpact(SIZES_ONLY_IMPACT);
      const { bodies } = servePatch();
      const { user } = renderEditDialog(OLD_RATE_PROFILE);

      await pickFormVatRate(user, '20');
      expect(await screen.findByText(tImpact('note', { count: 2 }))).toBeInTheDocument();
      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies[0]).toMatchObject({ vatRate: 20 });
      expect(previewCalls()).toBeGreaterThan(0);
    });
  });

  describe('the profile keeps its role', () => {
    it('an extra expense shows its role read-only: the badge and the fixed-role note, no select and no role radio', () => {
      renderEditDialog();

      const form = screen.getByText(tForm('fields.typeLocked')).closest('form');
      if (form === null) throw new Error('the fixed-role note is outside the form');
      expect(within(form).getByText(tTypes('OTHER'))).toBeInTheDocument();
      expect(within(form).queryByText(tTypes('COGS'))).toBeNull();
      expect(screen.queryByRole('combobox', { name: tForm('fields.type') })).toBeNull();
      expect(screen.queryByRole('radiogroup', { name: tForm('fields.type') })).toBeNull();
      for (const type of Object.values(CostProfileType)) {
        expect(screen.queryByRole('radio', { name: tTypes(type) })).toBeNull();
      }
    });
  });

  describe('a priced edit the API refuses', () => {
    it('a refusal a retry cannot change closes the confirm; the dialog stays open with the typed amount', async () => {
      serveImpact(SHARED_IMPACT);
      const patchCalls = serveRefusedPatch(409, 'COST_PROFILE_NAME_TAKEN');
      const { user, onOpenChange } = renderEditDialog();

      await confirmPricedEdit(user, '30,00');

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(screen.getByRole('dialog', { name: PROFILE.name })).toBeInTheDocument();
      expect(screen.getByLabelText(tForm('fields.amountGross'))).toHaveValue('30,00');
      expect(patchCalls()).toBe(1);
      expect(onOpenChange).not.toHaveBeenCalled();
    });

    it('a server failure keeps the confirm open for a retry; a retry the API refuses closes it', async () => {
      serveImpact(SHARED_IMPACT);
      const failedCalls = serveRefusedPatch(500, 'INTERNAL_ERROR');
      const { user, onOpenChange } = renderEditDialog();

      const confirm = await confirmPricedEdit(user, '30,00');

      await waitFor(() => expect(failedCalls()).toBe(1));
      const confirmButton = within(confirm).getByRole('button', { name: tEditConfirm('confirm') });
      await waitFor(() => expect(confirmButton).toBeEnabled());
      expect(screen.getByRole('alertdialog')).toBe(confirm);

      const refusedCalls = serveRefusedPatch(409, 'COST_PROFILE_NAME_TAKEN');
      await user.click(confirmButton);

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(refusedCalls()).toBe(1);
      expect(failedCalls()).toBe(1);
      expect(onOpenChange).not.toHaveBeenCalled();
    });

    it('a field the API refused shows under that field once the confirm closes', async () => {
      serveImpact(SHARED_IMPACT);
      const patchCalls = serveAmountTooLargePatch();
      const { user, onOpenChange } = renderEditDialog();
      const amountInput = screen.getByLabelText(tForm('fields.amountGross'));

      await confirmPricedEdit(user, '30,00');

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      const message = await screen.findByText(tQuickCostErrors('AMOUNT_TOO_LARGE'));
      expectMessageUnder(amountInput, message);
      expect(amountInput).toHaveValue('30,00');
      expect(patchCalls()).toBe(1);
      expect(onOpenChange).not.toHaveBeenCalled();
    });
  });

  describe('focus after the priced-edit confirm closes', () => {
    it('Cancel hands the focus to the save button and the dialog stays open', async () => {
      serveImpact(SHARED_IMPACT);
      servePatch();
      const { user } = renderEditDialog();

      await typeAmount(user, '30,00');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));
      const confirm = await screen.findByRole('alertdialog');
      await user.click(within(confirm).getByRole('button', { name: tCommon('cancel') }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      const dialog = screen.getByRole('dialog', { name: PROFILE.name });
      await waitFor(() =>
        expect(within(dialog).getByRole('button', { name: tForm('submit') })).toHaveFocus(),
      );
    });

    it('a confirmed save closes the dialog and both closes hand the focus to its onCloseAutoFocus', async () => {
      serveImpact(SHARED_IMPACT);
      const { bodies } = servePatch();
      const sentinel = React.createRef<HTMLButtonElement>();
      // The role of each closing surface whose close reached the owner's handler.
      const closedFrom: (string | null)[] = [];
      function handleCloseAutoFocus(event: Event): void {
        event.preventDefault();
        closedFrom.push(event.target instanceof Element ? event.target.getAttribute('role') : null);
        sentinel.current?.focus();
      }

      const { user } = render(
        <EditDialogOwner sentinel={sentinel} onCloseAutoFocus={handleCloseAutoFocus} />,
      );
      await typeAmount(user, '30,00');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));
      const confirm = await screen.findByRole('alertdialog');
      await user.click(within(confirm).getByRole('button', { name: tEditConfirm('confirm') }));

      await waitFor(() => expect(bodies).toHaveLength(1));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(sentinel.current).toHaveFocus());
      // The confirm and the dialog close in one commit here, so the dialog's own close
      // alone would reach the sentinel. The confirm's close reaches the owner only once
      // the save has gone through, which matters when the confirm outlives the dialog.
      await waitFor(() => {
        expect(closedFrom).toHaveLength(2);
        expect(closedFrom).toEqual(expect.arrayContaining(['alertdialog', 'dialog']));
      });
    });
  });
});
