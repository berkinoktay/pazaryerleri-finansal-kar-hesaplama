import type { QueryClient } from '@tanstack/react-query';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_COST_LINK_QUANTITY } from '@pazarsync/utils';

import { Checkbox } from '@/components/ui/checkbox';
import { CostProfileType } from '@/features/costs/types/cost-profile.types';
import { ProductsBulkCostActionBar } from '@/features/products/components/products-bulk-cost-action-bar';
import type { ProductRow } from '@/features/products/components/products-bulk-cost-action-bar.types';

import trMessages from '../../../../messages/tr.json';
import { validationApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { whileOfflineRendered } from '../../../helpers/offline';
import { makeProductWithVariants, makeVariantSummary } from '../../../helpers/product-fixtures';
import {
  act,
  createTestQueryClient,
  render,
  screen,
  waitFor,
  within,
} from '../../../helpers/render';

// The bulk attach dialog's optional quantity, with the real cost hooks: MSW records what is sent.

const toastSuccess = vi.hoisted(() => vi.fn());
const toastInfo = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: toastSuccess, info: toastInfo, error: vi.fn() } }));

// Expected copy comes from the catalog so these tests stay ASCII.
const tBulk = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.bulkCost',
});
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const VARIANT_IDS = [
  '00000000-0000-0000-0000-0000000000b1',
  '00000000-0000-0000-0000-0000000000b2',
];
const API = 'http://localhost:3001/v1';
const ATTACH_URL = `${API}/organizations/${ORG_ID}/cost-profile-attachments/attach`;
const PROFILES_URL = `${API}/organizations/${ORG_ID}/cost-profiles`;
const SELECT_ALL_LABEL = trMessages.products.a11y.selectAll;

const FLAG = makeCostProfile({
  id: '00000000-0000-0000-0000-0000000000c1',
  name: 'Single flag',
  type: CostProfileType.COGS,
});
const PACKAGING = makeCostProfile({
  id: '00000000-0000-0000-0000-0000000000c2',
  name: 'Packaging cost',
  type: CostProfileType.OTHER,
});

// Two selected products, one variant each.
const SELECTED_ROWS: ProductRow[] = VARIANT_IDS.map((variantId, index) => ({
  kind: 'parent',
  product: makeProductWithVariants({
    id: `00000000-0000-0000-0000-0000000000d${index}`,
    variants: [makeVariantSummary({ id: variantId })],
  }),
}));

interface AttachAnswer {
  attached: number;
  updated: number;
  changedVariantCount: number;
}

const ALL_ATTACHED: AttachAnswer = {
  attached: VARIANT_IDS.length,
  updated: 0,
  changedVariantCount: VARIANT_IDS.length,
};

/** Answers every attach with `answer`; returns the bodies that arrived. */
function captureAttaches(answer: AttachAnswer = ALL_ATTACHED): unknown[] {
  const bodies: unknown[] = [];
  server.use(
    http.post(ATTACH_URL, async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json({ ...answer, bufferEntriesPromoted: 0 });
    }),
  );
  return bodies;
}

/** Holds the selection the way the products table does: a clear empties it. */
function Harness({ onClear }: { onClear: () => void }): React.ReactElement {
  const [rows, setRows] = React.useState<ProductRow[]>(SELECTED_ROWS);
  const selectAllRef = React.useRef<HTMLButtonElement>(null);
  return (
    <>
      <Checkbox ref={selectAllRef} aria-label={SELECT_ALL_LABEL} />
      <ProductsBulkCostActionBar
        orgId={ORG_ID}
        storeId={STORE_ID}
        selectedRows={rows}
        onClearSelection={() => {
          onClear();
          setRows([]);
        }}
        selectAllRef={selectAllRef}
      />
    </>
  );
}

type User = ReturnType<typeof render>['user'];

function renderBar(): {
  user: User;
  onClear: ReturnType<typeof vi.fn>;
  queryClient: QueryClient;
} {
  const queryClient = createTestQueryClient();
  const onClear = vi.fn();
  const { user } = render(<Harness onClear={onClear} />, { queryClient });
  return { user, onClear, queryClient };
}

type Picker = 'attach' | 'detach' | 'replace';

const PICKER_COPY = {
  attach: { title: 'attachDialog.title', placeholder: 'attachDialog.placeholder' },
  detach: { title: 'detachDialog.title', placeholder: 'detachDialog.placeholder' },
  replace: { title: 'replaceDialog.title', placeholder: 'replaceDialog.placeholder' },
} as const;

async function openPicker(user: User, picker: Picker): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: tBulk(picker) }));
  const dialog = await screen.findByRole('dialog', { name: tBulk(PICKER_COPY[picker].title) });
  // Ready once the profiles loaded: the trigger's spinner leaves its name.
  await within(dialog).findByRole('button', { name: tBulk(PICKER_COPY[picker].placeholder) });
  return dialog;
}

const profileTrigger = (dialog: HTMLElement, picker: Picker): HTMLElement =>
  within(dialog).getByRole('button', { name: tBulk(PICKER_COPY[picker].placeholder) });

const quantityField = (dialog: HTMLElement): HTMLElement =>
  within(dialog).getByRole('textbox', { name: tBulk('quantity.label') });

async function pick(
  user: User,
  dialog: HTMLElement,
  picker: Picker,
  profileName: string,
): Promise<void> {
  await user.click(profileTrigger(dialog, picker));
  await user.click(await screen.findByRole('option', { name: new RegExp(profileName) }));
}

/** Opens the attach dialog, types `quantity` and picks the purchase cost profile. */
async function pickWithQuantity(user: User, quantity: string): Promise<HTMLElement> {
  const dialog = await openPicker(user, 'attach');
  await user.type(quantityField(dialog), quantity);
  await pick(user, dialog, 'attach', FLAG.name);
  return screen.findByRole('alertdialog', { name: tBulk('quantityConfirm.title') });
}

const confirmButton = (confirm: HTMLElement): HTMLElement =>
  within(confirm).getByRole('button', { name: tBulk('quantityConfirm.confirm') });

const cancelButton = (confirm: HTMLElement): HTMLElement =>
  within(confirm).getByRole('button', { name: tCommon('cancel') });

/** Waits for the attach dialog the closing confirm goes back to. */
async function backInPicker(): Promise<HTMLElement> {
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  return screen.findByRole('dialog', { name: tBulk('attachDialog.title') });
}

describe('ProductsBulkCostActionBar attach with a quantity', () => {
  beforeEach(() => {
    toastSuccess.mockClear();
    toastInfo.mockClear();
    server.use(
      http.get(PROFILES_URL, () =>
        HttpResponse.json({ data: [FLAG, PACKAGING], meta: { nextCursor: null, hasMore: false } }),
      ),
    );
  });

  it('an empty field: the pick writes at once and sends no quantity', async () => {
    const bodies = captureAttaches();
    const { user, onClear } = renderBar();
    const dialog = await openPicker(user, 'attach');
    expect(quantityField(dialog)).toHaveValue('');
    expect(quantityField(dialog)).toHaveAccessibleDescription(tBulk('quantity.hint'));

    await pick(user, dialog, 'attach', FLAG.name);

    await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
    expect(bodies).toEqual([{ profileIds: [FLAG.id], variantIds: VARIANT_IDS }]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('opening the dialog focuses the profile picker, not the optional quantity above it', async () => {
    const { user } = renderBar();

    const dialog = await openPicker(user, 'attach');

    // On a phone a focused field would also open the keyboard over the dialog.
    expect(profileTrigger(dialog, 'attach')).toHaveFocus();
  });

  it('with a quantity the pick opens a confirm that names the profile, the quantity and the count, and sends nothing yet', async () => {
    const bodies = captureAttaches();
    const { user, onClear, queryClient } = renderBar();

    const confirm = await pickWithQuantity(user, '10');

    expect(confirm).toHaveAccessibleDescription(
      tBulk('quantityConfirm.description', { name: FLAG.name, count: 2, quantity: 10 }),
    );
    // The confirm replaces the picker.
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(queryClient.isMutating()).toBe(0);
    expect(bodies).toEqual([]);
    expect(onClear).not.toHaveBeenCalled();
  });

  it('confirming sends one attach with the quantity and closes everything', async () => {
    const bodies = captureAttaches();
    const { user, onClear } = renderBar();
    const confirm = await pickWithQuantity(user, '10');

    await user.click(confirmButton(confirm));

    await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
    expect(bodies).toEqual([{ profileIds: [FLAG.id], variantIds: VARIANT_IDS, quantity: 10 }]);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    // A finished write does not go back to the picker, as a cancel does.
    expect(screen.queryByRole('dialog')).toBeNull();
    // The selection is gone with the bar: select-all takes the focus.
    await waitFor(() =>
      expect(screen.getByRole('checkbox', { name: SELECT_ALL_LABEL })).toHaveFocus(),
    );
  });

  it.each(['cancel', 'Escape'] as const)(
    'closing the confirm with %s sends nothing and returns to the picker with the typed quantity',
    async (way) => {
      const bodies = captureAttaches();
      const { user, onClear } = renderBar();
      const confirm = await pickWithQuantity(user, '100');

      if (way === 'cancel') {
        await user.click(cancelButton(confirm));
      } else {
        await user.keyboard('{Escape}');
      }

      // Kept, not cleared: a second pick with an empty field would link the products with 1.
      const dialog = await backInPicker();
      expect(quantityField(dialog)).toHaveValue('100');
      // The closed confirm's focus return runs from a timer after it unmounts.
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
      expect(quantityField(dialog)).toHaveFocus();
      expect(bodies).toEqual([]);
      expect(onClear).not.toHaveBeenCalled();
    },
  );

  it('the quantity corrected after a cancel is the one sent', async () => {
    const bodies = captureAttaches();
    const { user } = renderBar();
    const first = await pickWithQuantity(user, '100');
    await user.click(cancelButton(first));
    const dialog = await backInPicker();

    await user.clear(quantityField(dialog));
    await user.type(quantityField(dialog), '10');
    await pick(user, dialog, 'attach', FLAG.name);
    const confirm = await screen.findByRole('alertdialog');
    await user.click(confirmButton(confirm));

    await waitFor(() =>
      expect(bodies).toEqual([{ profileIds: [FLAG.id], variantIds: VARIANT_IDS, quantity: 10 }]),
    );
  });

  it('a quantity and an extra expense profile write at once and send no quantity', async () => {
    const bodies = captureAttaches();
    const { user, onClear } = renderBar();
    const dialog = await openPicker(user, 'attach');
    await user.type(quantityField(dialog), '10');

    await pick(user, dialog, 'attach', PACKAGING.name);

    await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
    expect(bodies).toEqual([{ profileIds: [PACKAGING.id], variantIds: VARIANT_IDS }]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it.each(['1,5', '1.000', '10e', '0', '10000'])(
    '"%s" disables the picker, shows the invalid text and sends nothing',
    async (text) => {
      const bodies = captureAttaches();
      const { user } = renderBar();
      const dialog = await openPicker(user, 'attach');
      const field = quantityField(dialog);

      await user.type(field, text);

      expect(field).toHaveValue(text);
      expect(field).toBeInvalid();
      expect(
        within(dialog).getByText(tBulk('quantity.invalid', { max: MAX_COST_LINK_QUANTITY })),
      ).toBeInTheDocument();
      expect(profileTrigger(dialog, 'attach')).toBeDisabled();
      await user.click(profileTrigger(dialog, 'attach'));
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(bodies).toEqual([]);

      await user.clear(field);

      expect(field).toBeValid();
      expect(profileTrigger(dialog, 'attach')).toBeEnabled();
    },
  );

  it.each([
    {
      outcome: 'attached 2 and updated 3 toasts the neutral cost-updated text',
      answer: { attached: 2, updated: 3, changedVariantCount: 5 },
      success: tBulk('toast.costUpdated', { count: 5 }),
    },
    {
      outcome: 'attached 0 and updated 3 toasts the neutral cost-updated text',
      answer: { attached: 0, updated: 3, changedVariantCount: 3 },
      success: tBulk('toast.costUpdated', { count: 3 }),
    },
    {
      outcome: 'attached 2 and updated 0 toasts the attached text',
      answer: { attached: 2, updated: 0, changedVariantCount: 2 },
      success: tBulk('toast.attached', { count: 2 }),
    },
  ])('$outcome', async ({ answer, success }) => {
    captureAttaches(answer);
    const { user, onClear } = renderBar();
    const confirm = await pickWithQuantity(user, '10');

    await user.click(confirmButton(confirm));

    await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
    expect(toastSuccess.mock.calls).toEqual([[success]]);
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('a write that changed nothing toasts the unchanged note', async () => {
    captureAttaches({ attached: 0, updated: 0, changedVariantCount: 0 });
    const { user, onClear } = renderBar();
    const confirm = await pickWithQuantity(user, '10');

    await user.click(confirmButton(confirm));

    await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
    expect(toastInfo.mock.calls).toEqual([[tBulk('toast.attachUnchanged')]]);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('the field is cleared when the dialog closes', async () => {
    captureAttaches();
    const { user } = renderBar();
    const dialog = await openPicker(user, 'attach');
    await user.type(quantityField(dialog), '10');

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    expect(quantityField(await openPicker(user, 'attach'))).toHaveValue('');
  });

  it('a write refused as invalid keeps the confirm open and says so; the picker it returns to does not', async () => {
    const refusal = validationApiError([
      { field: 'quantity', code: 'QUANTITY_ONLY_FOR_PURCHASE_COST' },
    ]);
    let attempts = 0;
    server.use(
      http.post(ATTACH_URL, () => {
        attempts += 1;
        return HttpResponse.json(refusal.problem, { status: refusal.status });
      }),
    );
    const { user, onClear } = renderBar();
    const confirm = await pickWithQuantity(user, '10');

    await user.click(confirmButton(confirm));

    expect(await within(confirm).findByText(tBulk('writeRefused'))).toBeInTheDocument();
    expect(attempts).toBe(1);
    expect(screen.getByRole('alertdialog')).toBe(confirm);
    expect(onClear).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();

    await waitFor(() => expect(cancelButton(confirm)).toBeEnabled());
    await user.click(cancelButton(confirm));

    const dialog = await backInPicker();
    expect(within(dialog).queryByText(tBulk('writeRefused'))).toBeNull();
  });

  it('the confirm opens without the line of an earlier refused pick', async () => {
    const refusal = validationApiError([{ field: 'variantIds', code: 'INVALID_FIELD' }]);
    server.use(
      http.post(ATTACH_URL, () => HttpResponse.json(refusal.problem, { status: refusal.status })),
    );
    const { user } = renderBar();
    const dialog = await openPicker(user, 'attach');
    await pick(user, dialog, 'attach', FLAG.name);
    await within(dialog).findByText(tBulk('writeRefused'));

    await user.type(quantityField(dialog), '10');
    await pick(user, dialog, 'attach', FLAG.name);

    const confirm = await screen.findByRole('alertdialog');
    expect(within(confirm).queryByText(tBulk('writeRefused'))).toBeNull();
  });

  it('offline: the confirm disables its write and keeps Cancel enabled', async () => {
    const bodies = captureAttaches();
    const { user, queryClient } = renderBar();
    const confirm = await pickWithQuantity(user, '10');

    await whileOfflineRendered(queryClient, async () => {
      expect(confirmButton(confirm)).toBeDisabled();
      expect(
        within(confirm).getByText(trMessages.common.networkStatus.sendDisabled),
      ).toBeInTheDocument();
      expect(cancelButton(confirm)).toBeEnabled();
    });
    expect(bodies).toEqual([]);
  });

  it('the replace confirm says a linked product keeps its quantity', async () => {
    const { user } = renderBar();
    const dialog = await openPicker(user, 'replace');

    await pick(user, dialog, 'replace', FLAG.name);

    const confirm = await screen.findByRole('alertdialog', { name: tBulk('replaceConfirm.title') });
    expect(confirm).toHaveAccessibleDescription(
      tBulk('replaceConfirm.description', { name: FLAG.name, count: 2 }),
    );
    // The catalog's words for "its quantity there is kept" (ASCII).
    expect(confirm).toHaveTextContent('oradaki adedi korunur');
  });

  it.each(['replace', 'detach'] as const)('the %s dialog has no quantity field', async (picker) => {
    const { user } = renderBar();
    const dialog = await openPicker(user, picker);

    expect(within(dialog).queryByRole('textbox', { name: tBulk('quantity.label') })).toBeNull();
    expect(within(dialog).queryByText(tBulk('quantity.hint'))).toBeNull();
  });
});
