import { formatCurrency, MAX_COST_LINK_QUANTITY } from '@pazarsync/utils';
import { QueryClient } from '@tanstack/react-query';
import { type JsonBodyType } from 'msw';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  CostCellPopover,
  type CostCellPopoverProps,
} from '@/features/costs/components/cost-cell-popover';
import {
  CostChargeBasis,
  CostProfileType,
  type CostProfile,
  type ListVariantCostProfilesResponse,
} from '@/features/costs/types/cost-profile.types';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile, makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { pickFormVatRate } from '../../../helpers/cost-profile-form';
import { hold } from '../../../helpers/hold';
import { http, HttpResponse, server } from '../../../helpers/msw';
import { render, screen, waitFor, within } from '../../../helpers/render';

// The quantity of a purchase cost link in the writer's cost popover: the line and the editor on
// an attached row, and the optional field that sends a quantity with a pick. Turkish copy comes
// from the catalog so this file stays ASCII.

const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});
const tChargeBasis = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.chargeBasis',
});
const tCostCell = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell',
});
const tCreateDialog = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.createDialog',
});
const tCostForm = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.form',
});

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const VARIANT_ID = 'variant-uuid-001';
const API = `http://localhost:3001/v1/organizations/${ORG_ID}`;
const VARIANT_URL = `${API}/variants/${VARIANT_ID}/cost-profiles`;
const ALL_PROFILES_URL = `${API}/cost-profiles`;
const ATTACH_URL = `${API}/cost-profile-attachments/attach`;
const DETACH_URL = `${API}/cost-profile-attachments/detach`;

const SCOPE = { organizationId: ORG_ID, storeId: STORE_ID };
const FLAG = makeCostProfile({ ...SCOPE, id: 'flag', name: 'Flag', amountGross: '25.00' });
const POLE = makeCostProfile({ ...SCOPE, id: 'pole', name: 'Pole', amountGross: '40.00' });
const GIFT_BOX = makeCostProfile({
  ...SCOPE,
  id: 'gift-box',
  name: 'Gift box',
  type: CostProfileType.OTHER,
  amountGross: '10.00',
});

const INVALID_TEXT = tPopover('quantity.invalid', { max: MAX_COST_LINK_QUANTITY });
const SERVER_ERROR: Reply = { status: 500, body: problemApiError(500, 'INTERNAL_ERROR').problem };
const NOT_FOUND: Reply = { status: 404, body: problemApiError(404, 'NOT_FOUND').problem };

interface Reply {
  status?: number;
  /** A successful write answers with its own default body when omitted. */
  body?: JsonBodyType;
  /** Holds the answer until the promise resolves. */
  gate?: Promise<void>;
}

interface VariantReply {
  body: ListVariantCostProfilesResponse;
  gate?: Promise<void>;
}

interface ServeOptions {
  /** The variant route's answers in order; the last one repeats. */
  variant: VariantReply[];
  /** The store's profiles (the picker). */
  profiles?: CostProfile[];
  /** The profile a create answers with. */
  created?: CostProfile;
  quantityEdit?: Reply;
  amountEdit?: Reply;
  attach?: Reply;
  detach?: Reply;
}

interface Traffic {
  quantityEdits: { profileId: unknown; body: unknown }[];
  amountEdits: { profileId: unknown; body: unknown }[];
  attaches: unknown[];
  detaches: unknown[];
  variantReads: () => number;
}

async function answer(reply: Reply | undefined, body: JsonBodyType): Promise<Response> {
  if (reply?.gate !== undefined) await reply.gate;
  return HttpResponse.json(reply?.body ?? body, { status: reply?.status ?? 200 });
}

/** Serves every route the popover reads or writes here, and records the writes. */
function serve(options: ServeOptions): Traffic {
  let variantReads = 0;
  const traffic: Traffic = {
    quantityEdits: [],
    amountEdits: [],
    attaches: [],
    detaches: [],
    variantReads: () => variantReads,
  };
  server.use(
    http.get(VARIANT_URL, async () => {
      const reply = options.variant[Math.min(variantReads, options.variant.length - 1)];
      if (reply === undefined) throw new Error('No variant reply configured');
      variantReads += 1;
      if (reply.gate !== undefined) await reply.gate;
      return HttpResponse.json(reply.body);
    }),
    http.get(ALL_PROFILES_URL, ({ request }) => {
      const q = new URL(request.url).searchParams.get('q') ?? '';
      return HttpResponse.json({
        data: (options.profiles ?? []).filter((profile) => profile.name.includes(q)),
        meta: { nextCursor: null, hasMore: false },
      });
    }),
    http.patch(`${VARIANT_URL}/:profileId`, async ({ params, request }) => {
      const body: unknown = await request.json();
      traffic.quantityEdits.push({ profileId: params.profileId, body });
      return answer(options.quantityEdit, { quantity: 10, changed: true });
    }),
    http.patch(`${ALL_PROFILES_URL}/:profileId`, async ({ params, request }) => {
      const body: unknown = await request.json();
      traffic.amountEdits.push({ profileId: params.profileId, body });
      return answer(options.amountEdit, { ...FLAG, amountGross: '30.00' });
    }),
    http.post(ALL_PROFILES_URL, () => HttpResponse.json(options.created ?? FLAG, { status: 201 })),
    http.post(ATTACH_URL, async ({ request }) => {
      const body: unknown = await request.json();
      traffic.attaches.push(body);
      return answer(options.attach, { attached: 1, updated: 0, changedVariantCount: 1 });
    }),
    http.post(DETACH_URL, async ({ request }) => {
      const body: unknown = await request.json();
      traffic.detaches.push(body);
      return answer(options.detach, { detached: 1, changedVariantCount: 1 });
    }),
  );
  return traffic;
}

const linked = (
  profile: CostProfile,
  linkQuantity: number,
): CostProfile & { linkQuantity: number } => ({ ...profile, linkQuantity });

/** The variant's costs with the flag linked at `quantity`, and the total the server sums. */
const flagCosts = (quantity: number, total: string): ListVariantCostProfilesResponse =>
  makeVariantCostProfilesResponse({ data: [linked(FLAG, quantity)], currentCostTry: total });

type User = ReturnType<typeof render>['user'];

/** Renders the popover and opens it once the variant's costs are on screen. */
async function openPopover(
  props: Partial<Omit<CostCellPopoverProps, 'children'>> = {},
  queryClient?: QueryClient,
): Promise<User> {
  const { user } = render(
    <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID} {...props}>
      <button type="button">Open</button>
    </CostCellPopover>,
    { queryClient },
  );
  await reopenPopover(user);
  return user;
}

/** A cache that keeps the variant's costs while the popover is closed; every opening refetches. */
const keepingQueryClient = (): QueryClient =>
  new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000, staleTime: 0 },
      mutations: { retry: false },
    },
  });

async function closePopover(user: User): Promise<void> {
  await user.keyboard('{Escape}');
  await waitFor(() => expect(screen.queryByRole('dialog', { name: tPopover('title') })).toBeNull());
}

async function reopenPopover(user: User): Promise<void> {
  await user.click(screen.getByRole('button', { name: 'Open' }));
  await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });
}

const quantityButtonName = (name: string, count: number): string =>
  tPopover('linkQuantityButtonLabel', { name, count });
const quantityButton = (name: string, count: number): HTMLElement =>
  screen.getByRole('button', { name: quantityButtonName(name, count) });
const editAmountButton = (name: string): HTMLElement =>
  screen.getByRole('button', { name: tPopover('editAmountLabel', { name }) });
const removeButton = (name: string): HTMLElement =>
  screen.getByRole('button', { name: tPopover('removeLabel', { name }) });

/** The quantity editor's field; the picker's own field has another label. */
const editorField = (): HTMLElement =>
  screen.getByRole('textbox', { name: tPopover('quantity.label') });
const queryEditorField = (): HTMLElement | null =>
  screen.queryByRole('textbox', { name: tPopover('quantity.label') });
const pickerField = (): HTMLElement =>
  screen.getByRole('textbox', { name: tPopover('pickerQuantity.label') });
const searchBox = (): HTMLElement => screen.getByPlaceholderText(tPopover('searchPlaceholder'));
const pickerOption = (name: string): Promise<HTMLElement> =>
  screen.findByRole('option', { name: new RegExp(name) });

const purchaseSection = (): HTMLElement =>
  screen.getByRole('region', { name: tPopover('sections.purchase') });
const extrasSection = (): HTMLElement =>
  screen.getByRole('region', { name: tPopover('sections.extras') });
const totalRow = (): HTMLElement => screen.getByRole('group', { name: tPopover('total') });

function rowOf(button: HTMLElement): HTMLElement {
  const row = button.closest('li');
  if (row === null) throw new Error('The button is not inside a row');
  return row;
}

/** The Save button of the form the field belongs to (the purchase form has one too). */
function saveButtonOf(field: HTMLElement): HTMLElement {
  const form = field.closest('form');
  if (form === null) throw new Error('The field is not inside a form');
  return within(form).getByRole('button', { name: tPopover('saveAmount') });
}

/** Opens the flag row's quantity editor and returns its field. */
async function openEditor(user: User, count: number): Promise<HTMLElement> {
  await user.click(quantityButton('Flag', count));
  return editorField();
}

describe('CostCellPopover link quantity on a row', () => {
  it('a purchase row shows its quantity, 1 included; an extra expense row does not', async () => {
    serve({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [linked(FLAG, 10), linked(POLE, 1), GIFT_BOX],
            currentCostTry: '300.00',
          }),
        },
      ],
    });
    await openPopover();

    expect(within(purchaseSection()).getByText(tPopover('linkQuantity', { count: 10 }))).toBe(
      within(rowOf(removeButton('Flag'))).getByText(tPopover('linkQuantity', { count: 10 })),
    );
    expect(
      within(rowOf(removeButton('Pole'))).getByText(tPopover('linkQuantity', { count: 1 })),
    ).toBeInTheDocument();
    expect(within(extrasSection()).getByText('Gift box')).toBeInTheDocument();
    expect(
      within(extrasSection()).queryByText(tPopover('linkQuantity', { count: 1 })),
    ).not.toBeInTheDocument();
    expect(within(extrasSection()).getAllByRole('button')).toEqual([
      editAmountButton('Gift box'),
      removeButton('Gift box'),
    ]);
  });

  it('a per-order expense row says how it is charged and has no quantity', async () => {
    serve({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [{ ...GIFT_BOX, chargeBasis: CostChargeBasis.PER_ORDER }],
            perOrderCostTry: GIFT_BOX.amountGross,
          }),
        },
      ],
    });
    await openPopover();

    const row = rowOf(removeButton('Gift box'));
    expect(within(row).getByText(tChargeBasis('PER_ORDER'))).toBeInTheDocument();
    expect(within(row).queryByText(tPopover('linkQuantity', { count: 1 }))).toBeNull();
    expect(within(row).getAllByRole('button')).toEqual([
      editAmountButton('Gift box'),
      removeButton('Gift box'),
    ]);
  });

  it('a quick amount has no quantity', async () => {
    serve({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: { amountGross: '150.00', vatRate: 20 },
            currentCostTry: '150.00',
          }),
        },
      ],
    });
    await openPopover();

    expect(
      within(purchaseSection()).queryByText(tPopover('linkQuantity', { count: 1 })),
    ).not.toBeInTheDocument();
  });

  it('the button is named by the profile and the current quantity and fits a finger', async () => {
    serve({ variant: [{ body: flagCosts(10, '250.00') }] });
    await openPopover();

    const button = quantityButton('Flag', 10);
    expect(button).toHaveClass('pointer-coarse:min-h-11', 'cursor-pointer');
    // A label attribute would replace the shown text; the name holds it instead.
    expect(button).not.toHaveAttribute('aria-label');
    expect(within(button).getByText(tPopover('linkQuantity', { count: 10 }))).toBeInTheDocument();
  });

  it('the quantity sits under the name, and the row keeps two icon buttons', async () => {
    serve({ variant: [{ body: flagCosts(1, '25.00') }] });
    await openPopover();

    const button = quantityButton('Flag', 1);
    const row = rowOf(button);
    const nameColumn = within(row).getByText('Flag').parentElement;
    expect(nameColumn).toContainElement(button);
    expect(nameColumn).not.toContainElement(within(row).getByText(formatCurrency('25.00')));
    expect(within(row).getAllByRole('button')).toEqual([
      button,
      editAmountButton('Flag'),
      removeButton('Flag'),
    ]);
  });

  it('the button opens the editor seeded with the current quantity, selected', async () => {
    serve({ variant: [{ body: flagCosts(10, '250.00') }] });
    const user = await openPopover();

    const field = await openEditor(user, 10);

    expect(field).toHaveFocus();
    expect(field).toHaveValue('10');
    expect(field).toHaveProperty('selectionStart', 0);
    expect(field).toHaveProperty('selectionEnd', '10'.length);
    // A number input would report an unreadable text as empty and step on the mouse wheel.
    expect(field).toHaveAttribute('type', 'text');
    expect(field).toHaveAttribute('inputmode', 'numeric');
    expect(field).toHaveAccessibleDescription(tPopover('quantity.hint'));
    // The editor takes the row's place.
    expect(
      screen.queryByRole('button', { name: quantityButtonName('Flag', 10) }),
    ).not.toBeInTheDocument();
  });

  it('saving 10 sends one quantity edit and no attach; the total waits for the server', async () => {
    const refetch = hold();
    const traffic = serve({
      variant: [
        { body: flagCosts(1, '25.00') },
        { body: flagCosts(10, '250.00'), gate: refetch.promise },
      ],
    });
    const onChanged = vi.fn();
    const user = await openPopover({ onChanged });
    const field = await openEditor(user, 1);

    try {
      await user.keyboard('10{Enter}');

      await waitFor(() => expect(field).not.toBeInTheDocument());
      // The refetch is still held: the row reads the new quantity, the total no number at all.
      expect(quantityButton('Flag', 10)).toBeInTheDocument();
      expect(within(totalRow()).getByRole('status')).toBeInTheDocument();
      expect(within(totalRow()).queryByText(formatCurrency('25.00'))).toBeNull();
    } finally {
      refetch.release();
    }

    expect(await within(totalRow()).findByText(formatCurrency('250.00'))).toBeInTheDocument();
    expect(traffic.quantityEdits).toEqual([{ profileId: 'flag', body: { quantity: 10 } }]);
    expect(traffic.attaches).toEqual([]);
    expect(traffic.amountEdits).toEqual([]);
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('the Save button saves too, and the row button takes the focus with its new name', async () => {
    const traffic = serve({
      variant: [{ body: flagCosts(1, '25.00') }, { body: flagCosts(12, '300.00') }],
    });
    const user = await openPopover();
    const field = await openEditor(user, 1);

    await user.clear(field);
    await user.type(field, ' 12 ');
    await user.click(saveButtonOf(field));

    await waitFor(() => expect(quantityButton('Flag', 12)).toHaveFocus());
    expect(traffic.quantityEdits).toEqual([{ profileId: 'flag', body: { quantity: 12 } }]);
  });

  it('an unchanged quantity sends nothing and closes the editor', async () => {
    const traffic = serve({ variant: [{ body: flagCosts(10, '250.00') }] });
    const user = await openPopover();
    await openEditor(user, 10);

    await user.keyboard('{Enter}');

    expect(queryEditorField()).toBeNull();
    await waitFor(() => expect(quantityButton('Flag', 10)).toHaveFocus());
    expect(traffic.quantityEdits).toEqual([]);
  });

  it('an untouched quantity sends nothing when a newer one arrives while the editor is open', async () => {
    const refetch = hold();
    const traffic = serve({
      variant: [
        { body: flagCosts(1, '25.00') },
        { body: flagCosts(10, '250.00'), gate: refetch.promise },
      ],
    });
    const user = await openPopover({}, keepingQueryClient());
    await closePopover(user);

    // The reopened panel lists the cached row while another session's quantity is on its way.
    await user.click(screen.getByRole('button', { name: 'Open' }));
    let field: HTMLElement;
    try {
      field = await openEditor(user, 1);
    } finally {
      refetch.release();
    }
    expect(await within(totalRow()).findByText(formatCurrency('250.00'))).toBeInTheDocument();
    expect(field).toHaveValue('1');

    await user.keyboard('{Enter}');

    expect(queryEditorField()).toBeNull();
    expect(quantityButton('Flag', 10)).toBeInTheDocument();
    expect(traffic.quantityEdits).toEqual([]);
  });

  it.each(['0', '1,5', '1.000', '10e', '10000', ' '])(
    '"%s" shows the invalid text and sends nothing',
    async (text) => {
      const traffic = serve({ variant: [{ body: flagCosts(1, '25.00') }] });
      const user = await openPopover();
      const field = await openEditor(user, 1);

      await user.clear(field);
      await user.type(field, `${text}{Enter}`);

      expect(screen.getByRole('alert')).toHaveTextContent(INVALID_TEXT);
      expect(field).toHaveAttribute('aria-invalid', 'true');
      expect(field).toHaveAccessibleDescription(`${INVALID_TEXT} ${tPopover('quantity.hint')}`);
      expect(field).toHaveValue(text);
      expect(traffic.quantityEdits).toEqual([]);

      // Typing again takes the message away.
      await user.type(field, '1');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(field).not.toHaveAttribute('aria-invalid', 'true');
    },
  );

  it.each([
    ['Escape', async (user: User) => user.keyboard('{Escape}')],
    [
      'Cancel',
      async (user: User) =>
        user.click(screen.getByRole('button', { name: tPopover('cancelEdit') })),
    ],
  ])('%s closes the editor and hands the focus to the quantity button', async (_exit, leave) => {
    const traffic = serve({ variant: [{ body: flagCosts(1, '25.00') }] });
    const user = await openPopover();
    const field = await openEditor(user, 1);

    await user.type(field, '7');
    await leave(user);

    expect(queryEditorField()).toBeNull();
    await waitFor(() => expect(quantityButton('Flag', 1)).toHaveFocus());
    expect(traffic.quantityEdits).toEqual([]);
  });

  it('a failed save keeps the editor open with the typed quantity', async () => {
    const traffic = serve({
      variant: [{ body: flagCosts(1, '25.00') }],
      quantityEdit: SERVER_ERROR,
    });
    const onChanged = vi.fn();
    const user = await openPopover({ onChanged });
    const field = await openEditor(user, 1);

    await user.keyboard('10{Enter}');

    await waitFor(() => expect(traffic.variantReads()).toBe(2));
    await waitFor(() => expect(saveButtonOf(field)).toBeEnabled());
    expect(field).toHaveValue('10');
    expect(await within(totalRow()).findByText(formatCurrency('25.00'))).toBeInTheDocument();
    expect(onChanged).not.toHaveBeenCalled();

    // The row was put back, so the typed quantity is still a change and can be sent again.
    await user.type(field, '{Enter}');
    await waitFor(() => expect(traffic.quantityEdits).toHaveLength(2));
  });

  it('a 404 restores the old quantity and shows what another session left', async () => {
    const refetch = hold();
    const traffic = serve({
      variant: [
        { body: flagCosts(1, '25.00') },
        {
          body: makeVariantCostProfilesResponse({
            data: [linked(POLE, 3)],
            currentCostTry: '120.00',
          }),
          gate: refetch.promise,
        },
      ],
      quantityEdit: NOT_FOUND,
    });
    const user = await openPopover();
    await openEditor(user, 1);

    try {
      await user.keyboard('10{Enter}');
      await waitFor(() => expect(traffic.variantReads()).toBe(2));
      // Leaving the editor shows the row as the cache holds it until the refetch answers.
      await user.keyboard('{Escape}');
      expect(quantityButton('Flag', 1)).toBeInTheDocument();
    } finally {
      refetch.release();
    }

    expect(
      await screen.findByRole('button', { name: quantityButtonName('Pole', 3) }),
    ).toBeInTheDocument();
    expect(within(purchaseSection()).queryByText('Flag')).toBeNull();
    expect(traffic.attaches).toEqual([]);
  });

  it('an editor whose row left the list is gone, and the next Escape closes the popover', async () => {
    serve({
      variant: [{ body: flagCosts(1, '25.00') }, { body: makeVariantCostProfilesResponse() }],
      quantityEdit: NOT_FOUND,
    });
    const user = await openPopover();
    await openEditor(user, 1);

    await user.keyboard('10{Enter}');
    await waitFor(() => expect(queryEditorField()).toBeNull());
    // The editor held the focus: the search box takes it, so it stays inside the panel.
    await waitFor(() => expect(searchBox()).toHaveFocus());

    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: tPopover('title') })).toBeNull(),
    );
  });

  it('a row that leaves with its editor takes no focus the seller already moved on', async () => {
    const refetch = hold();
    const traffic = serve({
      variant: [
        { body: flagCosts(1, '25.00') },
        { body: makeVariantCostProfilesResponse(), gate: refetch.promise },
      ],
      quantityEdit: NOT_FOUND,
    });
    const user = await openPopover();
    await openEditor(user, 1);

    try {
      await user.keyboard('10{Enter}');
      await waitFor(() => expect(traffic.variantReads()).toBe(2));
      await user.click(pickerField());
    } finally {
      refetch.release();
    }

    await waitFor(() => expect(queryEditorField()).toBeNull());
    expect(pickerField()).toHaveFocus();
  });

  it('the row buttons and the total wait while a quantity is saved', async () => {
    const edit = hold();
    const traffic = serve({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [linked(FLAG, 1), linked(POLE, 2)],
            currentCostTry: '105.00',
          }),
        },
      ],
      quantityEdit: { gate: edit.promise },
    });
    const user = await openPopover();
    const field = await openEditor(user, 1);

    try {
      await user.keyboard('10{Enter}');
      await waitFor(() => expect(traffic.quantityEdits).toHaveLength(1));

      expect(saveButtonOf(field)).toBeDisabled();
      expect(quantityButton('Pole', 2)).toBeDisabled();
      expect(editAmountButton('Pole')).toBeDisabled();
      expect(removeButton('Pole')).toBeDisabled();
      // The row already reads the new quantity, so the old total is not shown as settled.
      expect(within(totalRow()).getByRole('status')).toBeInTheDocument();
      expect(within(totalRow()).queryByText(formatCurrency('105.00'))).toBeNull();
      // A second Enter sends nothing while the first save runs.
      await user.type(field, '{Enter}');
    } finally {
      edit.release();
    }

    await waitFor(() => expect(removeButton('Pole')).toBeEnabled());
    expect(traffic.quantityEdits).toHaveLength(1);
  });

  it('the quantity button waits while a detach runs', async () => {
    const detach = hold();
    const traffic = serve({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [linked(FLAG, 2), GIFT_BOX],
            currentCostTry: '60.00',
          }),
        },
      ],
      detach: { gate: detach.promise },
    });
    const user = await openPopover();

    try {
      await user.click(removeButton('Gift box'));
      await waitFor(() => expect(traffic.detaches).toHaveLength(1));
      expect(quantityButton('Flag', 2)).toBeDisabled();
    } finally {
      detach.release();
    }
    await waitFor(() => expect(quantityButton('Flag', 2)).toBeEnabled());
  });

  it('the pencil still edits the amount, and the quantity button waits while it is saved', async () => {
    const amount = hold();
    const traffic = serve({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [linked(FLAG, 10), linked(POLE, 2)],
            currentCostTry: '330.00',
          }),
        },
      ],
      amountEdit: { gate: amount.promise },
    });
    const user = await openPopover();

    await user.click(editAmountButton('Flag'));
    expect(queryEditorField()).toBeNull();
    const amountField = screen.getByRole('textbox', { name: tPopover('amountInputLabel') });
    expect(amountField).toHaveValue('25,00');
    try {
      await user.keyboard('30{Enter}');
      await waitFor(() => expect(traffic.amountEdits).toHaveLength(1));
      expect(quantityButton('Pole', 2)).toBeDisabled();
    } finally {
      amount.release();
    }

    // The amount editor hands the focus to the pencil, not to the quantity button.
    await waitFor(() => expect(editAmountButton('Flag')).toHaveFocus());
    expect(traffic.amountEdits).toEqual([{ profileId: 'flag', body: { amountGross: '30.00' } }]);
    expect(traffic.quantityEdits).toEqual([]);
    expect(quantityButton('Flag', 10)).toBeInTheDocument();
  });
});

describe('CostCellPopover quantity with a pick', () => {
  const NO_COSTS: VariantReply = { body: makeVariantCostProfilesResponse() };

  it('an empty field sends an attach without a quantity', async () => {
    const traffic = serve({ variant: [NO_COSTS], profiles: [FLAG] });
    const user = await openPopover();

    expect(pickerField()).toHaveValue('');
    expect(pickerField()).toHaveAccessibleDescription(tPopover('pickerQuantity.hint'));
    await user.click(await pickerOption('Flag'));

    await waitFor(() => expect(traffic.attaches).toHaveLength(1));
    expect(traffic.attaches[0]).toEqual({ profileIds: ['flag'], variantIds: [VARIANT_ID] });
  });

  it('10 in the field sends one attach with quantity 10, and the row reads 10 at once', async () => {
    const attach = hold();
    const traffic = serve({
      variant: [NO_COSTS, { body: flagCosts(10, '250.00') }],
      profiles: [FLAG, GIFT_BOX],
      attach: { gate: attach.promise },
    });
    const user = await openPopover();

    await user.type(pickerField(), '10');
    try {
      await user.click(await pickerOption('Flag'));

      // The link does not exist until the attach answers, so its quantity cannot be edited yet.
      expect(
        await screen.findByRole('button', { name: quantityButtonName('Flag', 10) }),
      ).toBeDisabled();
      // The field starts empty for the next pick.
      expect(pickerField()).toHaveValue('');
    } finally {
      attach.release();
    }

    await waitFor(() => expect(quantityButton('Flag', 10)).toBeEnabled());
    expect(traffic.attaches).toEqual([
      { profileIds: ['flag'], variantIds: [VARIANT_ID], quantity: 10 },
    ]);
    expect(traffic.quantityEdits).toEqual([]);
  });

  it('10 and an extra expense profile send no quantity', async () => {
    const traffic = serve({ variant: [NO_COSTS], profiles: [FLAG, GIFT_BOX] });
    const user = await openPopover();

    await user.type(pickerField(), '10');
    await user.click(await pickerOption('Gift box'));

    await waitFor(() => expect(traffic.attaches).toHaveLength(1));
    expect(traffic.attaches[0]).toEqual({ profileIds: ['gift-box'], variantIds: [VARIANT_ID] });
  });

  it('an extra expense pick keeps the typed quantity for the purchase profile picked next', async () => {
    const traffic = serve({
      variant: [NO_COSTS, { body: makeVariantCostProfilesResponse({ data: [GIFT_BOX] }) }],
      profiles: [FLAG, GIFT_BOX],
    });
    const user = await openPopover();

    await user.type(pickerField(), '10');
    await user.click(await pickerOption('Gift box'));
    await waitFor(() => expect(removeButton('Gift box')).toBeEnabled());
    expect(pickerField()).toHaveValue('10');
    await waitFor(() =>
      expect(screen.getByRole('option', { name: /Flag/ })).not.toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    );
    await user.click(await pickerOption('Flag'));

    await waitFor(() => expect(traffic.attaches).toHaveLength(2));
    expect(traffic.attaches[1]).toEqual({
      profileIds: ['flag'],
      variantIds: [VARIANT_ID],
      quantity: 10,
    });
    expect(pickerField()).toHaveValue('');
  });

  it.each(['1,5', '1.000', '10e', '0'])(
    '"%s" disables the list, shows the invalid text and sends nothing',
    async (text) => {
      const traffic = serve({ variant: [NO_COSTS], profiles: [FLAG] });
      const user = await openPopover();
      await pickerOption('Flag');

      await user.type(pickerField(), text);

      expect(screen.getByRole('alert')).toHaveTextContent(INVALID_TEXT);
      expect(pickerField()).toHaveAttribute('aria-invalid', 'true');
      const option = await pickerOption('Flag');
      expect(option).toHaveAttribute('aria-disabled', 'true');
      await user.click(option);
      await user.type(screen.getByPlaceholderText(tPopover('searchPlaceholder')), '{Enter}');

      expect(within(purchaseSection()).queryByText('Flag')).toBeNull();
      expect(traffic.attaches).toEqual([]);
    },
  );

  it('a corrected quantity makes the first option pickable with Enter again', async () => {
    const traffic = serve({ variant: [NO_COSTS], profiles: [FLAG, POLE] });
    const user = await openPopover();
    const search = screen.getByPlaceholderText(tPopover('searchPlaceholder'));
    await pickerOption('Flag');

    // The searched rows land while the quantity is refused, when none of them can be picked.
    await user.type(search, 'Flag');
    await waitFor(() => expect(screen.queryByRole('option', { name: /Pole/ })).toBeNull());
    await user.type(pickerField(), '1,5');
    await user.clear(search);
    await user.type(search, 'Pole');
    await pickerOption('Pole');
    await user.clear(pickerField());
    await user.type(pickerField(), '15');
    await user.click(search);
    await user.keyboard('{Enter}');

    await waitFor(() => expect(traffic.attaches).toHaveLength(1));
    expect(traffic.attaches[0]).toEqual({
      profileIds: ['pole'],
      variantIds: [VARIANT_ID],
      quantity: 15,
    });
  });

  it('Enter inside the field picks nothing', async () => {
    const traffic = serve({ variant: [NO_COSTS], profiles: [FLAG] });
    const user = await openPopover();
    await pickerOption('Flag');

    await user.type(pickerField(), '10{Enter}');

    expect(pickerField()).toHaveValue('10');
    expect(traffic.attaches).toEqual([]);
  });

  it('a failed pick brings the typed quantity back, so a second try does not link with 1', async () => {
    const attach = hold();
    const traffic = serve({
      variant: [NO_COSTS],
      profiles: [FLAG],
      attach: { ...SERVER_ERROR, gate: attach.promise },
    });
    const user = await openPopover();

    await user.type(pickerField(), '10');
    try {
      await user.click(await pickerOption('Flag'));
      await waitFor(() => expect(traffic.attaches).toHaveLength(1));
      expect(pickerField()).toHaveValue('');
    } finally {
      attach.release();
    }

    await waitFor(() => expect(pickerField()).toHaveValue('10'));
  });

  it('the field is empty again after the popover closes', async () => {
    serve({ variant: [NO_COSTS], profiles: [FLAG] });
    const user = await openPopover();

    await user.type(pickerField(), '10');
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: tPopover('title') })).toBeNull(),
    );
    await reopenPopover(user);

    expect(pickerField()).toHaveValue('');
  });

  /** Fills in and saves the create dialog the popover handed over to. */
  async function createProfile(user: User, title: string): Promise<void> {
    const dialog = await screen.findByRole('dialog', { name: title });
    await user.type(within(dialog).getByLabelText(tCostForm('fields.name')), 'New');
    await user.type(within(dialog).getByLabelText(tCostForm('fields.amountGross')), '30,00');
    await pickFormVatRate(user, '20');
    await user.click(within(dialog).getByRole('button', { name: tCostForm('submit') }));
  }
  const newPurchaseButton = (): HTMLElement =>
    screen.getByRole('button', { name: tPopover('newPurchaseProfile') });
  const newExtraButton = (): HTMLElement =>
    screen.getByRole('button', { name: tPopover('newExtraProfile') });

  it('10 in the field links a purchase profile created from the panel with 10', async () => {
    const traffic = serve({ variant: [NO_COSTS], created: FLAG });
    const user = await openPopover();

    await user.type(pickerField(), '10');
    await user.click(newPurchaseButton());
    // The popover and its field are gone: the dialog says which quantity the save links with.
    expect(
      await screen.findByRole('dialog', { name: trMessages.costs.createDialog.purchaseTitle }),
    ).toHaveAccessibleDescription(tCreateDialog('purchaseQuantityDescription', { count: 10 }));
    await createProfile(user, trMessages.costs.createDialog.purchaseTitle);

    await waitFor(() => expect(traffic.attaches).toHaveLength(1));
    expect(traffic.attaches[0]).toEqual({
      profileIds: ['flag'],
      variantIds: [VARIANT_ID],
      quantity: 10,
    });
  });

  it('the quantity of a profile created from the panel waits until the server linked it', async () => {
    const attach = hold();
    const traffic = serve({
      variant: [NO_COSTS, { body: flagCosts(10, '250.00') }],
      created: FLAG,
      attach: { gate: attach.promise },
    });
    // The row the create adds at once stays on screen: a reopening reads the fresh cache.
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 60_000, staleTime: 60_000 },
        mutations: { retry: false },
      },
    });
    const user = await openPopover({}, queryClient);
    await user.type(pickerField(), '10');
    await user.click(newPurchaseButton());
    await createProfile(user, trMessages.costs.createDialog.purchaseTitle);
    await waitFor(() => expect(traffic.attaches).toHaveLength(1));

    await reopenPopover(user);

    // An edit sent now would find no link: a 404, and the typed quantity would be lost.
    expect(quantityButton('Flag', 10)).toBeDisabled();

    attach.release();
    await waitFor(() => expect(quantityButton('Flag', 10)).toBeEnabled());
  });

  it.each([
    ['an empty field and a new purchase profile', '', newPurchaseButton, FLAG, 'purchaseTitle'],
    ['10 and a new extra expense', '10', newExtraButton, GIFT_BOX, 'extraTitle'],
  ] as const)('%s send no quantity', async (_case, text, createButton, created, titleKey) => {
    const traffic = serve({ variant: [NO_COSTS], created });
    const user = await openPopover();

    if (text !== '') await user.type(pickerField(), text);
    await user.click(createButton());
    await createProfile(user, trMessages.costs.createDialog[titleKey]);

    await waitFor(() => expect(traffic.attaches).toHaveLength(1));
    expect(traffic.attaches[0]).toEqual({ profileIds: [created.id], variantIds: [VARIANT_ID] });
  });

  it('a refused quantity disables the new purchase profile button, not the extra expense one', async () => {
    serve({ variant: [NO_COSTS] });
    const user = await openPopover();

    await user.type(pickerField(), '1,5');
    expect(newPurchaseButton()).toBeDisabled();
    expect(newExtraButton()).toBeEnabled();

    await user.clear(pickerField());
    expect(newPurchaseButton()).toBeEnabled();
  });
});

describe('CostCellPopover first focus', () => {
  it('the search box, not the quantity field, takes it while the costs are read', async () => {
    const read = hold();
    serve({ variant: [{ body: makeVariantCostProfilesResponse(), gate: read.promise }] });
    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    try {
      await user.click(screen.getByRole('button', { name: 'Open' }));
      await waitFor(() => expect(searchBox()).toHaveFocus());
      await user.keyboard('box');
      expect(searchBox()).toHaveValue('box');
      expect(pickerField()).toHaveValue('');
    } finally {
      read.release();
    }
  });

  it('the search box takes it too over a cached product with no cost that is read again', async () => {
    const read = hold();
    serve({
      variant: [
        { body: makeVariantCostProfilesResponse() },
        { body: makeVariantCostProfilesResponse(), gate: read.promise },
      ],
    });
    const user = await openPopover({}, keepingQueryClient());
    // Read and shown: the purchase form comes first, as in any panel.
    await closePopover(user);

    try {
      await user.click(screen.getByRole('button', { name: 'Open' }));
      await waitFor(() => expect(searchBox()).toHaveFocus());
    } finally {
      read.release();
    }
  });
});
