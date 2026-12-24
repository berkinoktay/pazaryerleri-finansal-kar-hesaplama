import { formatCurrency } from '@pazarsync/utils';
import { QueryClient } from '@tanstack/react-query';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator, NextIntlClientProvider } from 'next-intl';
import { toast } from 'sonner';

import { Checkbox } from '@/components/ui/checkbox';
import {
  ProductsBulkCostActionBar,
  resolveVariantIds,
} from '@/features/products/components/products-bulk-cost-action-bar';
import {
  CostChargeBasis,
  CostProfileType,
  type CostProfile,
} from '@/features/costs/types/cost-profile.types';
import type { ProductRow } from '@/features/products/components/products-bulk-cost-action-bar.types';
import type {
  ProductWithVariants,
  VariantSummary,
} from '@/features/products/api/list-products.api';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { hold } from '../../../helpers/hold';
import { server, http, HttpResponse } from '../../../helpers/msw';
import { setOnlineInAct, whileOfflineRendered } from '../../../helpers/offline';
import { makeProductWithVariants, makeVariantSummary } from '../../../helpers/product-fixtures';
import {
  act,
  createTestQueryClient,
  render,
  screen,
  waitFor,
  within,
} from '../../../helpers/render';

// ─── Mocks ────────────────────────────────────────────────────────────────────

// The profile list is served over MSW (see PROFILES_URL); the mutations stay mocked. Opening
// a dialog resets all three (it clears the line of an earlier refused write). The write calls
// are shared spies, so a test can check that no write was sent.
const writes = vi.hoisted(() => ({ attach: vi.fn(), detach: vi.fn(), replace: vi.fn() }));
vi.mock('@/features/costs/hooks/use-attach-cost-profiles', () => ({
  useAttachCostProfiles: () => ({ mutate: writes.attach, reset: vi.fn(), isPending: false }),
}));
vi.mock('@/features/costs/hooks/use-detach-cost-profiles', () => ({
  useDetachCostProfiles: () => ({
    mutate: vi.fn(),
    mutateAsync: writes.detach,
    reset: vi.fn(),
    isPending: false,
  }),
}));
vi.mock('@/features/costs/hooks/use-replace-cost-profiles', () => ({
  useReplaceCostProfiles: () => ({ mutate: writes.replace, reset: vi.fn(), isPending: false }),
}));

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const messages = {
  products: {
    bulkCost: {
      selectedCount: '{count} ürün seçili',
      clearSelection: 'Seçimi temizle',
      attach: 'Maliyet ekle',
      detach: 'Maliyet kaldır',
      replace: 'Maliyetleri değiştir',
      attachDialog: {
        title: 'Maliyet ekle',
        placeholder: 'Profil seç…',
        search: 'Profil ara…',
        empty: 'Profil bulunamadı',
      },
      detachDialog: {
        title: 'Maliyet kaldır',
        placeholder: 'Kaldırılacak profili seç…',
        search: 'Profil ara…',
        empty: 'Profil bulunamadı',
      },
      replaceDialog: {
        title: 'Maliyetleri değiştir',
        placeholder: 'Yeni profili seç…',
        search: 'Profil ara…',
        empty: 'Profil bulunamadı',
      },
      replaceConfirm: {
        title: 'Maliyetleri değiştir',
        // The catalog's copy: it names the picked profile.
        description: trMessages.products.bulkCost.replaceConfirm.description,
        confirm: 'Evet, değiştir',
      },
      // The attach quantity, the quick cost action and its dialog, and the picker line of a
      // per-order expense read the catalog's copy.
      quantity: trMessages.products.bulkCost.quantity,
      quantityConfirm: trMessages.products.bulkCost.quantityConfirm,
      quick: trMessages.products.bulkCost.quick,
      perOrderDescription: trMessages.products.bulkCost.perOrderDescription,
    },
    bulkDesi: trMessages.products.bulkDesi,
    costCell: trMessages.products.costCell,
  },
  costs: trMessages.costs,
  todayImpact: trMessages.todayImpact,
  common: {
    ...trMessages.common,
    cancel: 'İptal',
    combobox: { searchPlaceholder: 'Ara…', empty: 'Sonuç yok', trigger: 'Seç…' },
  },
};

// Thin adapters over the shared builders: explicit ids keep the selected
// rows (and their variant ids) distinct.
function makeVariant(id: string): VariantSummary {
  return makeVariantSummary({ id });
}

function makeProduct(id: string, variantIds: string[]): ProductWithVariants {
  return makeProductWithVariants({ id, variants: variantIds.map((vid) => makeVariant(vid)) });
}

function makeParentRow(id: string, variantIds: string[]): ProductRow {
  return { kind: 'parent', product: makeProduct(id, variantIds) };
}

function makeVariantRow(parentId: string, variantId: string): ProductRow {
  return {
    kind: 'variant',
    parent: makeProduct(parentId, [variantId]),
    variant: makeVariant(variantId),
  };
}

/** The stripped catalog's bulk cost labels (the existing actions). */
const bulkCopy = messages.products.bulkCost;

const tQuick = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.bulkCost.quick',
});

const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});

const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const tBulkCost = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.bulkCost',
});

const PROFILES_URL = 'http://localhost:3001/v1/organizations/org-1/cost-profiles';

const PACKAGING_PROFILE = makeCostProfile({ id: 'profile-uuid-002', name: 'Paketleme' });

function serveProfiles(profiles: CostProfile[]): void {
  server.use(
    http.get(PROFILES_URL, () =>
      HttpResponse.json({ data: profiles, meta: { nextCursor: null, hasMore: false } }),
    ),
  );
}

function serveFailedProfiles(): void {
  server.use(
    http.get(PROFILES_URL, () =>
      HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 }),
    ),
  );
}

function renderBar(rows: ProductRow[], onClear = vi.fn(), queryClient?: QueryClient) {
  return render(
    <NextIntlClientProvider locale="tr" messages={messages}>
      <ProductsBulkCostActionBar
        orgId="org-1"
        storeId="store-1"
        selectedRows={rows}
        onClearSelection={onClear}
      />
    </NextIntlClientProvider>,
    queryClient === undefined ? {} : { queryClient },
  );
}

/** The bar's buttons in DOM order: the clear button first, then the actions. */
function barButtons(): HTMLElement[] {
  return within(screen.getByRole('region')).getAllByRole('button');
}

/** The shared selection bar copy ("More" trigger). */
const selectionCopy = trMessages.common.dataTable.selection;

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

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('<ProductsBulkCostActionBar>', () => {
  // A picker dialog reads the store's profile list; an empty one by default.
  beforeEach(() => serveProfiles([]));

  describe('visibility', () => {
    it('stays hidden at a single selected row (bulk cost ops are a ≥2 affordance)', () => {
      renderBar([makeParentRow('p1', ['v1'])]);
      // BulkActionBar gets minSelected={2}, so one selected product keeps the bar
      // hidden — single-product cost edits live in the row's own kebab. (The bar
      // is always mounted in products-table so its exit animation can play; the
      // ≥2 threshold now lives on the bar, not a caller gate.)
      expect(screen.queryByText('1 ürün seçili')).not.toBeInTheDocument();
    });

    it('renders the bar when 2+ rows are selected', () => {
      renderBar([makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])]);
      expect(screen.getByText('2 ürün seçili')).toBeInTheDocument();
    });
  });

  describe('action buttons', () => {
    it('renders all three action buttons', () => {
      renderBar([makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])]);
      expect(screen.getByRole('button', { name: 'Maliyet ekle' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Maliyet kaldır' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Maliyetleri değiştir' })).toBeInTheDocument();
    });

    it('opens attach dialog when "Maliyet ekle" is clicked', async () => {
      const { user } = renderBar([makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])]);
      await user.click(screen.getByRole('button', { name: 'Maliyet ekle' }));
      expect(screen.getByRole('dialog')).toBeInTheDocument();
    });

    it('the write purchase cost action is the first action and opens its dialog', async () => {
      const { user } = renderBar([makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])]);
      const quickAction = screen.getByRole('button', { name: tQuick('action') });
      // Index 0 is the clear button.
      expect(barButtons()[1]).toBe(quickAction);
      expect(barButtons()[2]).toBe(screen.getByRole('button', { name: bulkCopy.attach }));

      await user.click(quickAction);

      expect(
        await screen.findByRole('dialog', { name: tQuick('title', { count: 2 }) }),
      ).toBeInTheDocument();
    });
  });

  describe('clear button', () => {
    it('calls onClearSelection when the clear button is clicked', async () => {
      const onClear = vi.fn();
      const { user } = renderBar(
        [makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])],
        onClear,
      );
      await user.click(screen.getByRole('button', { name: 'Seçimi temizle' }));
      expect(onClear).toHaveBeenCalledOnce();
    });
  });

  describe('on a phone', () => {
    beforeEach(stubPhoneViewport);
    afterEach(() => vi.unstubAllGlobals());

    it('keeps only the write purchase cost action inline; the others move to More in order', async () => {
      const { user } = renderBar([makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])]);
      const more = screen.getByRole('button', { name: selectionCopy.more });
      const buttons = barButtons();
      // clear + write purchase cost + More
      expect(buttons).toHaveLength(3);
      expect(buttons[0]).toBe(screen.getByRole('button', { name: bulkCopy.clearSelection }));
      expect(buttons[1]).toBe(screen.getByRole('button', { name: tQuick('action') }));
      expect(buttons[2]).toBe(more);

      await user.click(more);

      expect(screen.getAllByRole('menuitem').map((item) => item.textContent)).toEqual([
        bulkCopy.attach,
        bulkCopy.detach,
        bulkCopy.replace,
        trMessages.products.bulkDesi.actionLabel,
      ]);
    });

    it('picking an action from More opens its dialog', async () => {
      const { user } = renderBar([makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])]);

      await user.click(screen.getByRole('button', { name: selectionCopy.more }));
      await user.click(screen.getByRole('menuitem', { name: bulkCopy.attach }));

      expect(
        await screen.findByRole('dialog', { name: bulkCopy.attachDialog.title }),
      ).toBeInTheDocument();
    });
  });

  describe('when the profile list fails', () => {
    const twoRows = (): ProductRow[] => [makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])];

    async function openAttachPicker(user: ReturnType<typeof render>['user']): Promise<void> {
      await user.click(screen.getByRole('button', { name: bulkCopy.attach }));
      const dialog = await screen.findByRole('dialog', { name: bulkCopy.attachDialog.title });
      await user.click(
        within(dialog).getByRole('button', { name: bulkCopy.attachDialog.placeholder }),
      );
    }

    it('the picker shows the load error instead of the empty text', async () => {
      serveFailedProfiles();
      const { user } = renderBar(twoRows());

      await openAttachPicker(user);

      // The dialog shows the same text in its own alert row; this checks the dropdown.
      const listbox = await screen.findByRole('listbox');
      expect(await within(listbox).findByText(tPopover('profilesLoadError'))).toBeInTheDocument();
      expect(screen.queryByText(bulkCopy.attachDialog.empty)).toBeNull();
    });

    it('the dialog shows the load error with a retry that loads the list', async () => {
      serveFailedProfiles();
      const { user } = renderBar(twoRows());

      await user.click(screen.getByRole('button', { name: bulkCopy.attach }));
      const dialog = await screen.findByRole('dialog', { name: bulkCopy.attachDialog.title });
      const alert = await within(dialog).findByRole('alert');
      expect(alert).toHaveTextContent(tPopover('profilesLoadError'));

      serveProfiles([PACKAGING_PROFILE]);
      await user.click(within(alert).getByRole('button', { name: tCommon('retry') }));
      await waitFor(() => expect(within(dialog).queryByRole('alert')).toBeNull());

      await user.click(
        within(dialog).getByRole('button', { name: bulkCopy.attachDialog.placeholder }),
      );
      expect(await screen.findByRole('option', { name: /Paketleme/ })).toBeInTheDocument();
    });

    it('closing and reopening the dialog loads the list again', async () => {
      serveFailedProfiles();
      // Keeps the failed query cached (as the app does), so the reopen must refetch it.
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const { user } = renderBar(twoRows(), vi.fn(), queryClient);

      await openAttachPicker(user);
      await within(await screen.findByRole('listbox')).findByText(tPopover('profilesLoadError'));
      // The first Escape closes the picker, the second the dialog.
      await user.keyboard('{Escape}');
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

      serveProfiles([PACKAGING_PROFILE]);
      await openAttachPicker(user);

      expect(await screen.findByRole('option', { name: /Paketleme/ })).toBeInTheDocument();
      expect(screen.queryByText(tPopover('profilesLoadError'))).toBeNull();
      queryClient.clear();
    });
  });

  describe('focus', () => {
    // The dialogs the bar opens have no trigger of their own. A close returns the focus to
    // the control that opened the dialog; a write ends the selection, and the products
    // table's select-all checkbox takes it.
    const selectAllLabel = trMessages.products.a11y.selectAll;
    const QUICK_COSTS_URL = 'http://localhost:3001/v1/organizations/org-1/quick-costs';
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

    /** Holds the selection the way the products table does: a clear empties it. */
    function FocusHarness({ onClear }: { onClear: () => void }): React.ReactElement {
      const [rows, setRows] = React.useState<ProductRow[]>(() => [
        makeParentRow('p1', ['v1']),
        makeParentRow('p2', ['v2']),
      ]);
      const selectAllRef = React.useRef<HTMLButtonElement>(null);
      return (
        <NextIntlClientProvider locale="tr" messages={messages}>
          <Checkbox ref={selectAllRef} aria-label={selectAllLabel} />
          <ProductsBulkCostActionBar
            orgId="org-1"
            storeId="store-1"
            selectedRows={rows}
            onClearSelection={() => {
              onClear();
              setRows([]);
            }}
            selectAllRef={selectAllRef}
          />
        </NextIntlClientProvider>
      );
    }

    function renderHarness(): ReturnType<typeof render> & { onClear: ReturnType<typeof vi.fn> } {
      const onClear = vi.fn();
      return { ...render(<FocusHarness onClear={onClear} />), onClear };
    }

    // The page outside an open modal is aria-hidden.
    const selectAll = (): HTMLElement =>
      screen.getByRole('checkbox', { name: selectAllLabel, hidden: true });

    type OpenerAction = 'quickCost' | 'attach' | 'detach' | 'replace' | 'desi';
    type CloseWay = 'X' | 'Escape' | 'cancel';

    const OPENER_LABEL: Record<OpenerAction, string> = {
      quickCost: tQuick('action'),
      attach: bulkCopy.attach,
      detach: bulkCopy.detach,
      replace: bulkCopy.replace,
      desi: trMessages.products.bulkDesi.actionLabel,
    };

    async function closeOpenDialog(
      user: ReturnType<typeof render>['user'],
      way: CloseWay,
    ): Promise<void> {
      const dialog = screen.getByRole('dialog');
      switch (way) {
        case 'X':
          await user.click(within(dialog).getByRole('button', { name: tCommon('close') }));
          return;
        case 'Escape':
          await user.keyboard('{Escape}');
          return;
        case 'cancel':
          await user.click(
            within(dialog).getByRole('button', { name: trMessages.products.bulkDesi.cancel }),
          );
          return;
        default: {
          const _exhaustive: never = way;
          throw new Error(`Unhandled close: ${String(_exhaustive)}`);
        }
      }
    }

    it.each([
      ['quickCost', 'X'],
      ['quickCost', 'Escape'],
      ['attach', 'Escape'],
      ['detach', 'Escape'],
      ['replace', 'Escape'],
      ['desi', 'cancel'],
      ['desi', 'Escape'],
      ['desi', 'X'],
    ] as const)(
      'closing the %s dialog with %s returns the focus to its opener',
      async (action, way) => {
        const { user, onClear } = renderHarness();
        const opener = screen.getByRole('button', { name: OPENER_LABEL[action] });

        await user.click(opener);
        await screen.findByRole('dialog');
        await closeOpenDialog(user, way);

        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(onClear).not.toHaveBeenCalled();
      },
    );

    describe('on a phone', () => {
      beforeEach(stubPhoneViewport);
      afterEach(() => vi.unstubAllGlobals());

      it('closing a dialog opened from More returns the focus to More', async () => {
        const { user } = renderHarness();
        const more = screen.getByRole('button', { name: selectionCopy.more });

        await user.click(more);
        await user.click(screen.getByRole('menuitem', { name: bulkCopy.attach }));
        await screen.findByRole('dialog', { name: bulkCopy.attachDialog.title });
        await user.keyboard('{Escape}');

        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await waitFor(() => expect(more).toHaveFocus());
      });
    });

    /** Opens the replace picker, picks the profile and returns the confirm it hands over to. */
    async function openReplaceConfirm(
      user: ReturnType<typeof render>['user'],
    ): Promise<HTMLElement> {
      await user.click(screen.getByRole('button', { name: bulkCopy.replace }));
      const picker = await screen.findByRole('dialog', { name: bulkCopy.replaceDialog.title });
      await user.click(
        within(picker).getByRole('button', { name: bulkCopy.replaceDialog.placeholder }),
      );
      await user.click(
        await screen.findByRole('option', { name: new RegExp(PACKAGING_PROFILE.name) }),
      );
      return screen.findByRole('alertdialog');
    }

    it.each(['cancel', 'Escape'] as const)(
      'closing the replace confirm with %s returns the focus to its opener',
      async (way) => {
        serveProfiles([PACKAGING_PROFILE]);
        const { user, onClear } = renderHarness();
        const opener = screen.getByRole('button', { name: bulkCopy.replace });
        const confirm = await openReplaceConfirm(user);

        if (way === 'cancel') {
          await user.click(within(confirm).getByRole('button', { name: messages.common.cancel }));
        } else {
          await user.keyboard('{Escape}');
        }

        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        await waitFor(() => expect(opener).toHaveFocus());
        expect(onClear).not.toHaveBeenCalled();
      },
    );

    it('picking in the replace picker hands the focus to the confirm and leaves it there', async () => {
      serveProfiles([PACKAGING_PROFILE]);
      const { user } = renderHarness();
      const confirm = await openReplaceConfirm(user);
      const cancel = within(confirm).getByRole('button', { name: messages.common.cancel });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(cancel).toHaveFocus());

      // The closed picker's focus return runs from a timer after it unmounts.
      await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

      expect(cancel).toHaveFocus();
    });

    it('Escape closes the quick cost dialog onto its opener; a second Escape clears onto select-all', async () => {
      const { user, onClear } = renderHarness();
      const opener = screen.getByRole('button', { name: tQuick('action') });
      await user.click(opener);
      await screen.findByRole('dialog', { name: tQuick('title', { count: 2 }) });

      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(opener).toHaveFocus());
      expect(onClear).not.toHaveBeenCalled();

      await user.keyboard('{Escape}');

      expect(onClear).toHaveBeenCalledOnce();
      await waitFor(() => expect(selectAll()).toHaveFocus());
    });

    /** Answers the quick-cost write, a profile conflict first when `conflictFirst`. */
    function serveQuickCostWrites(conflictFirst: boolean): unknown[] {
      const puts: unknown[] = [];
      server.use(
        http.put(QUICK_COSTS_URL, async ({ request }) => {
          puts.push(await request.json());
          if (conflictFirst && puts.length === 1) {
            return HttpResponse.json(
              problemApiError(409, 'QUICK_COST_PURCHASE_PROFILE_CONFLICT', {
                profileIds: [PACKAGING_PROFILE.id],
                conflictingVariantCount: 1,
                targetVariantCount: 2,
              }).problem,
              { status: 409 },
            );
          }
          return HttpResponse.json({ changedVariantCount: 2, bufferEntriesPromoted: 0 });
        }),
      );
      return puts;
    }

    async function submitQuickCost(user: ReturnType<typeof render>['user']): Promise<void> {
      await user.click(screen.getByRole('button', { name: tQuick('action') }));
      const dialog = await screen.findByRole('dialog', { name: tQuick('title', { count: 2 }) });
      await user.type(
        within(dialog).getByRole('textbox', { name: tCostCell('purchaseInput') }),
        '150{Enter}',
      );
    }

    it('a saved write purchase cost hands the focus to select-all', async () => {
      const puts = serveQuickCostWrites(false);
      const { user, onClear } = renderHarness();

      await submitQuickCost(user);

      await waitFor(() => expect(puts).toHaveLength(1));
      await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(selectAll()).toHaveFocus());
    });

    it('a write to all from the conflict dialog hands the focus to select-all', async () => {
      const puts = serveQuickCostWrites(true);
      const { user, onClear } = renderHarness();

      await submitQuickCost(user);
      const conflict = await screen.findByRole('dialog', { name: tConflict('bulk.title') });
      await user.click(within(conflict).getByRole('button', { name: tConflict('writeToAll') }));

      await waitFor(() => expect(puts).toHaveLength(2));
      await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(selectAll()).toHaveFocus());
    });
  });

  describe('bulk desi save', () => {
    // The bar owns the bulk desi save, so a dialog dismissed mid-save leaves the bar busy:
    // no action can reopen a dialog and the selection cannot be cleared until it lands.
    const DESI_URL =
      'http://localhost:3001/v1/organizations/org-1/stores/store-1/products/variants/dimensional-weight';
    const tBulkDesi = createTranslator({
      locale: 'tr',
      messages: trMessages,
      namespace: 'products.bulkDesi',
    });
    const selectAllLabel = trMessages.products.a11y.selectAll;

    /** Holds every bulk desi PATCH until `release` runs; `sent` counts the ones that arrived. */
    function holdDesiSaves(): { sent: () => number; release: () => void } {
      let sent = 0;
      const gate: { open?: () => void } = {};
      const released = new Promise<void>((resolve) => {
        gate.open = resolve;
      });
      server.use(
        http.patch(DESI_URL, async () => {
          sent += 1;
          await released;
          return HttpResponse.json({ updated: 2 });
        }),
      );
      return { sent: () => sent, release: () => gate.open?.() };
    }

    /** The bar with the table's select-all beside it; the selection stays as given. */
    function SelectAllHarness({
      rows,
      onClear,
    }: {
      rows: ProductRow[];
      onClear: () => void;
    }): React.ReactElement {
      const selectAllRef = React.useRef<HTMLButtonElement>(null);
      return (
        <NextIntlClientProvider locale="tr" messages={messages}>
          <Checkbox ref={selectAllRef} aria-label={selectAllLabel} />
          <ProductsBulkCostActionBar
            orgId="org-1"
            storeId="store-1"
            selectedRows={rows}
            onClearSelection={onClear}
            selectAllRef={selectAllRef}
          />
        </NextIntlClientProvider>
      );
    }

    it('a bulk desi save dismissed mid-flight keeps the bar busy until it lands', async () => {
      const save = holdDesiSaves();
      const toastSuccess = vi.spyOn(toast, 'success');
      try {
        const onClear = vi.fn();
        const rows = [makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])];
        const { user } = render(<SelectAllHarness rows={rows} onClear={onClear} />);
        const desiAction = screen.getByRole('button', { name: tBulkDesi('actionLabel') });

        await user.click(desiAction);
        const dialog = await screen.findByRole('dialog', { name: tBulkDesi('title') });
        await user.type(within(dialog).getByLabelText(tBulkDesi('fieldLabel')), '2,5');
        await user.click(
          within(dialog).getByRole('button', { name: tBulkDesi('apply', { count: 2 }) }),
        );
        await waitFor(() => expect(save.sent()).toBe(1));
        await user.keyboard('{Escape}');

        // A busy bar names no opener, so the dismissed dialog hands the focus to select-all.
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await waitFor(() =>
          expect(screen.getByRole('checkbox', { name: selectAllLabel })).toHaveFocus(),
        );
        const buttons = barButtons();
        expect(buttons).toContain(desiAction);
        expect(buttons).toContain(screen.getByRole('button', { name: bulkCopy.clearSelection }));
        for (const button of buttons) expect(button).toBeDisabled();

        await user.keyboard('{Escape}');
        expect(onClear).not.toHaveBeenCalled();
        await user.click(desiAction);
        expect(screen.queryByRole('dialog')).toBeNull();

        save.release();

        await waitFor(() =>
          expect(toastSuccess).toHaveBeenCalledWith(
            tBulkDesi('toast.applied', { count: 2, value: '2,5' }),
          ),
        );
        await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
        await waitFor(() => {
          for (const button of barButtons()) expect(button).toBeEnabled();
        });
        expect(onClear).toHaveBeenCalledOnce();
        expect(screen.queryByRole('dialog')).toBeNull();
      } finally {
        save.release();
        toastSuccess.mockRestore();
      }
    });
  });

  describe('offline', () => {
    const IMPACT_URL =
      'http://localhost:3001/v1/organizations/org-1/stores/store-1/live-performance/today-order-impact';
    const tNetwork = createTranslator({
      locale: 'tr',
      messages: trMessages,
      namespace: 'common.networkStatus',
    });
    const tDetachConfirm = createTranslator({
      locale: 'tr',
      messages: trMessages,
      namespace: 'costs.detachConfirm',
    });
    const twoRows = (): ProductRow[] => [makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])];

    /** Counts the impact previews that reach the API; `uncalculable` above 0 makes them ask. */
    function serveImpact(uncalculable: number): { count: number } {
      const counter = { count: 0 };
      server.use(
        http.post(IMPACT_URL, () => {
          counter.count += 1;
          return HttpResponse.json({
            businessDate: '2026-01-01',
            changedOrderCount: uncalculable,
            uncalculableOrderCount: uncalculable,
            recalculatedOrderCount: 0,
            linkedProductCount: 0,
            linkedVariantCount: 0,
            linkedNotOnSaleVariantCount: 0,
            otherProductCount: 0,
            sharedAcrossProducts: false,
            otherProducts: [],
          });
        }),
      );
      return counter;
    }

    const PICKERS = [
      { id: 'attach', action: bulkCopy.attach, dialog: bulkCopy.attachDialog },
      { id: 'detach', action: bulkCopy.detach, dialog: bulkCopy.detachDialog },
      { id: 'replace', action: bulkCopy.replace, dialog: bulkCopy.replaceDialog },
    ] as const;

    beforeEach(() => {
      writes.attach.mockClear();
      writes.detach.mockClear();
      writes.replace.mockClear();
    });

    /** Opens a picker online and its profile list; returns the trigger and the profile option. */
    async function openPickerList(
      user: ReturnType<typeof render>['user'],
      picker: (typeof PICKERS)[number],
    ): Promise<{ trigger: HTMLElement; option: HTMLElement }> {
      await user.click(screen.getByRole('button', { name: picker.action }));
      const dialog = await screen.findByRole('dialog', { name: picker.dialog.title });
      const trigger = await within(dialog).findByRole('button', {
        name: picker.dialog.placeholder,
      });
      await user.click(trigger);
      const option = await screen.findByRole('option', {
        name: new RegExp(PACKAGING_PROFILE.name),
      });
      return { trigger, option };
    }

    /** Opens a picker online and picks the profile; returns the confirm it hands over to. */
    async function pickInPicker(
      user: ReturnType<typeof render>['user'],
      picker: (typeof PICKERS)[number],
    ): Promise<HTMLElement> {
      const { option } = await openPickerList(user, picker);
      await user.click(option);
      return screen.findByRole('alertdialog');
    }

    it('offline: the attach, detach and replace pickers are disabled with the note, and Escape closes them', async () => {
      const queryClient = createTestQueryClient();

      await whileOfflineRendered(queryClient, async () => {
        const { user } = renderBar(twoRows(), vi.fn(), queryClient);

        for (const picker of PICKERS) {
          await user.click(screen.getByRole('button', { name: picker.action }));
          const dialog = await screen.findByRole('dialog', { name: picker.dialog.title });
          // Offline the paused profile list keeps the trigger's spinner in its name.
          const trigger = within(dialog).getByRole('button', {
            name: (name) => name.includes(picker.dialog.placeholder),
          });
          expect(trigger).toBeDisabled();
          // The spinner is a second status here: the note is found by its text.
          expect(within(dialog).getByText(tNetwork('sendDisabled'))).toBeInTheDocument();

          await user.keyboard('{Escape}');

          await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        }
      });
    });

    it.each(PICKERS)(
      'a profile picked in the $id list left open when the connection drops sends nothing, also after reconnect',
      async (picker) => {
        serveProfiles([PACKAGING_PROFILE]);
        // A preview that reached the API would ask, so a detach run from it would open the confirm.
        const impact = serveImpact(2);
        const queryClient = createTestQueryClient();
        const { user } = renderBar(twoRows(), vi.fn(), queryClient);
        const { trigger, option } = await openPickerList(user, picker);

        setOnlineInAct(false);
        try {
          expect(trigger).toBeDisabled();
          // The list stays open after the trigger is disabled, so the option still answers.
          await user.click(option);
        } finally {
          // Back online without clearing the cache: a preview the click started would show in
          // the impact count or open the confirm below.
          setOnlineInAct(true);
        }

        // A detach started offline would keep the trigger busy until its confirm replaced the picker.
        await waitFor(() => expect(trigger).toBeEnabled());
        expect(screen.getByRole('dialog', { name: picker.dialog.title })).toBeInTheDocument();
        expect(screen.queryByRole('alertdialog')).toBeNull();
        expect(impact.count).toBe(0);
        expect(writes[picker.id]).not.toHaveBeenCalled();
      },
    );

    it('offline: the replace confirm disables Confirm and keeps Cancel enabled', async () => {
      serveProfiles([PACKAGING_PROFILE]);
      const queryClient = createTestQueryClient();
      const { user } = renderBar(twoRows(), vi.fn(), queryClient);
      const replacePicker = PICKERS[2];

      const confirm = await pickInPicker(user, replacePicker);
      const confirmButton = within(confirm).getByRole('button', {
        name: bulkCopy.replaceConfirm.confirm,
      });
      expect(confirmButton).toBeEnabled();

      await whileOfflineRendered(queryClient, async () => {
        expect(confirmButton).toBeDisabled();
        expect(within(confirm).getByText(tNetwork('sendDisabled'))).toBeInTheDocument();
        const cancel = within(confirm).getByRole('button', { name: messages.common.cancel });
        expect(cancel).toBeEnabled();

        await user.click(cancel);

        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      });
    });

    it('offline: the detach impact confirm disables Confirm and keeps Cancel enabled', async () => {
      serveProfiles([PACKAGING_PROFILE]);
      const impact = serveImpact(2);
      const queryClient = createTestQueryClient();
      const { user } = renderBar(twoRows(), vi.fn(), queryClient);
      const detachPicker = PICKERS[1];

      const confirm = await pickInPicker(user, detachPicker);
      expect(impact.count).toBe(1);
      const confirmButton = within(confirm).getByRole('button', {
        name: tDetachConfirm('confirm'),
      });
      await waitFor(() => expect(confirmButton).toBeEnabled());

      await whileOfflineRendered(queryClient, async () => {
        expect(confirmButton).toBeDisabled();
        expect(within(confirm).getByText(tNetwork('sendDisabled'))).toBeInTheDocument();
        const cancel = within(confirm).getByRole('button', { name: messages.common.cancel });
        expect(cancel).toBeEnabled();

        await user.click(cancel);

        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      });
    });
  });

  describe('the pickers search on the server', () => {
    const BAYRAK = makeCostProfile({ id: 'profile-uuid-003', name: 'Bayrak 100x150' });
    const twoRows = (): ProductRow[] => [makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])];

    /** The `q` of every profile list request; null for a request without one. */
    interface PickerTraffic {
      searches: (string | null)[];
    }

    // The store list answers PACKAGING_PROFILE; a search for "bayrak" answers BAYRAK, held by `gate`.
    function servePicker(options: { gate?: Promise<void> } = {}): PickerTraffic {
      const traffic: PickerTraffic = { searches: [] };
      server.use(
        http.get(PROFILES_URL, async ({ request }) => {
          const q = new URL(request.url).searchParams.get('q');
          traffic.searches.push(q);
          if (q === 'bayrak' && options.gate !== undefined) await options.gate;
          return HttpResponse.json({
            data: q === 'bayrak' ? [BAYRAK] : [PACKAGING_PROFILE],
            meta: { nextCursor: null, hasMore: false },
          });
        }),
      );
      return traffic;
    }

    type PickerCopy = typeof bulkCopy.attachDialog;

    /** Opens a picker dialog and its list; returns the dialog, its trigger and the search box. */
    async function openPicker(
      user: ReturnType<typeof render>['user'],
      action: string,
      copy: PickerCopy,
    ): Promise<{ dialog: HTMLElement; trigger: HTMLElement; search: HTMLElement }> {
      await user.click(screen.getByRole('button', { name: action }));
      const dialog = await screen.findByRole('dialog', { name: copy.title });
      const trigger = await within(dialog).findByRole('button', { name: copy.placeholder });
      await user.click(trigger);
      await screen.findByRole('option', { name: new RegExp(PACKAGING_PROFILE.name) });
      const search = screen.getByPlaceholderText(copy.search);
      expect(search).toHaveAttribute('maxlength', '120');
      return { dialog, trigger, search };
    }

    beforeEach(() => {
      writes.attach.mockClear();
      writes.replace.mockClear();
    });

    it('typing in the attach picker sends q to the list endpoint', async () => {
      const traffic = servePicker();
      const { user } = renderBar(twoRows());
      const { search } = await openPicker(user, bulkCopy.attach, bulkCopy.attachDialog);

      await user.type(search, 'bayrak');

      expect(await screen.findByRole('option', { name: /Bayrak 100x150/ })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: new RegExp(PACKAGING_PROFILE.name) })).toBeNull();
      expect(traffic.searches).toEqual([null, 'bayrak']);
    });

    it('a search that follows an empty answer says loading, not that no profile was found', async () => {
      const gate = hold();
      servePicker({ gate: gate.promise });
      // A search for "bayrakx" finds nothing; "bayrak" waits for `gate`.
      server.use(
        http.get(PROFILES_URL, ({ request }) => {
          if (new URL(request.url).searchParams.get('q') !== 'bayrakx') return undefined;
          return HttpResponse.json({ data: [], meta: { nextCursor: null, hasMore: false } });
        }),
      );
      const { user } = renderBar(twoRows());
      const { search } = await openPicker(user, bulkCopy.attach, bulkCopy.attachDialog);

      await user.type(search, 'bayrakx');
      expect(await screen.findByText(bulkCopy.attachDialog.empty)).toBeInTheDocument();

      await user.type(search, '{Backspace}');
      expect(screen.queryByText(bulkCopy.attachDialog.empty)).toBeNull();
      expect(
        within(screen.getByRole('listbox')).getByText(messages.common.loading),
      ).toBeInTheDocument();
      // Past the debounce too, while the answer is on its way.
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(screen.queryByText(bulkCopy.attachDialog.empty)).toBeNull();

      gate.release();
      expect(await screen.findByRole('option', { name: /Bayrak 100x150/ })).toBeInTheDocument();
    });

    it('Enter pressed before the new results land attaches nothing', async () => {
      const gate = hold();
      const traffic = servePicker({ gate: gate.promise });
      const { user } = renderBar(twoRows());
      const { trigger, search } = await openPicker(user, bulkCopy.attach, bulkCopy.attachDialog);

      await user.type(search, 'bayrak{Enter}');

      expect(
        screen.getByRole('option', { name: new RegExp(PACKAGING_PROFILE.name) }),
      ).toHaveAttribute('aria-disabled', 'true');
      // The trigger shows its spinner while the search settles.
      expect(within(trigger).getByRole('status')).toBeInTheDocument();
      // Past the debounce too, the old row still cannot be picked.
      await waitFor(() => expect(traffic.searches).toContain('bayrak'));
      await user.keyboard('{Enter}');
      expect(writes.attach).not.toHaveBeenCalled();

      gate.release();
      const bayrak = await screen.findByRole('option', { name: /Bayrak 100x150/ });
      await waitFor(() => expect(bayrak).toHaveAttribute('aria-selected', 'true'));
      await user.keyboard('{Enter}');

      expect(writes.attach).toHaveBeenCalledTimes(1);
      expect(writes.attach).toHaveBeenCalledWith(
        {
          orgId: 'org-1',
          profileIds: [BAYRAK.id],
          variantIds: ['v1', 'v2'],
          optimisticProfiles: [BAYRAK],
        },
        expect.anything(),
      );
    });

    it('the replace confirm names the picked profile and sends it as optimistic data', async () => {
      servePicker();
      const { user } = renderBar(twoRows());
      const { search } = await openPicker(user, bulkCopy.replace, bulkCopy.replaceDialog);

      await user.type(search, 'bayrak');
      await user.click(await screen.findByRole('option', { name: /Bayrak 100x150/ }));
      const confirm = await screen.findByRole('alertdialog');

      expect(
        within(confirm).getByText(
          tBulkCost('replaceConfirm.description', { count: 2, name: BAYRAK.name }),
        ),
      ).toBeInTheDocument();

      // The picker (and its list) is gone by now: the confirm sends the profile it picked.
      await user.click(
        within(confirm).getByRole('button', { name: bulkCopy.replaceConfirm.confirm }),
      );

      expect(writes.replace).toHaveBeenCalledWith(
        {
          orgId: 'org-1',
          profileIds: [BAYRAK.id],
          variantIds: ['v1', 'v2'],
          optimisticProfiles: [BAYRAK],
        },
        expect.anything(),
      );
    });

    it('closing a picker clears its search', async () => {
      const traffic = servePicker();
      const { user } = renderBar(twoRows());
      const first = await openPicker(user, bulkCopy.attach, bulkCopy.attachDialog);
      await user.type(first.search, 'bayrak');
      await screen.findByRole('option', { name: /Bayrak 100x150/ });

      // The first Escape closes the list, the second the dialog.
      await user.keyboard('{Escape}');
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      const requestsBeforeReopen = traffic.searches.length;

      const reopened = await openPicker(user, bulkCopy.attach, bulkCopy.attachDialog);

      expect(reopened.search).toHaveValue('');
      expect(traffic.searches.slice(requestsBeforeReopen)).toEqual([null]);
    });
  });

  describe('the charge basis in the pickers', () => {
    it('names a per-order expense; another profile shows its amount only', async () => {
      const giftCard = makeCostProfile({
        id: 'profile-uuid-004',
        name: 'Gift card',
        type: CostProfileType.OTHER,
        amountGross: '6.00',
      });
      const bag = makeCostProfile({
        id: 'profile-uuid-005',
        name: 'Shipping bag',
        type: CostProfileType.OTHER,
        chargeBasis: CostChargeBasis.PER_ORDER,
        amountGross: '4.00',
      });
      serveProfiles([PACKAGING_PROFILE, giftCard, bag]);
      const { user } = renderBar([makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])]);

      await user.click(screen.getByRole('button', { name: bulkCopy.attach }));
      const dialog = await screen.findByRole('dialog', { name: bulkCopy.attachDialog.title });
      await user.click(
        within(dialog).getByRole('button', { name: bulkCopy.attachDialog.placeholder }),
      );

      const bagOption = await screen.findByRole('option', { name: /Shipping bag/ });
      const description = within(bagOption).getByText(
        tBulkCost('perOrderDescription', { amount: formatCurrency('4.00') }),
      );
      // The line carries the amount and the basis, so it wraps instead of being cut.
      expect(description).not.toHaveClass('truncate');
      expect(screen.getByRole('option', { name: /Gift card/ })).toHaveTextContent(
        `Gift card${formatCurrency('6.00')}`,
      );
      expect(
        screen.getByRole('option', { name: new RegExp(PACKAGING_PROFILE.name) }),
      ).toHaveTextContent(`${PACKAGING_PROFILE.name}${formatCurrency('25.00')}`);
    });
  });

  describe('resolveVariantIds integration', () => {
    it('expands parent rows to their child variant ids', () => {
      const rows: ProductRow[] = [makeParentRow('p1', ['v1', 'v2']), makeVariantRow('p2', 'v3')];
      const ids = resolveVariantIds(rows);
      expect(ids).toContain('v1');
      expect(ids).toContain('v2');
      expect(ids).toContain('v3');
      expect(ids.length).toBe(3);
    });
  });
});
