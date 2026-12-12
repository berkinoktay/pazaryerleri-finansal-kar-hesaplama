import { QueryClient } from '@tanstack/react-query';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createTranslator, NextIntlClientProvider } from 'next-intl';

import {
  ProductsBulkCostActionBar,
  resolveVariantIds,
} from '@/features/products/components/products-bulk-cost-action-bar';
import type { CostProfile } from '@/features/costs/types/cost-profile.types';
import type { ProductRow } from '@/features/products/components/products-bulk-cost-action-bar.types';
import type {
  ProductWithVariants,
  VariantSummary,
} from '@/features/products/api/list-products.api';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { server, http, HttpResponse } from '../../../helpers/msw';
import { makeProductWithVariants, makeVariantSummary } from '../../../helpers/product-fixtures';
import { render, screen, waitFor, within } from '../../../helpers/render';

// ─── Mocks ────────────────────────────────────────────────────────────────────

// The profile list is served over MSW (see PROFILES_URL); the mutations stay mocked.
vi.mock('@/features/costs/hooks/use-attach-cost-profiles', () => ({
  useAttachCostProfiles: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@/features/costs/hooks/use-detach-cost-profiles', () => ({
  useDetachCostProfiles: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('@/features/costs/hooks/use-replace-cost-profiles', () => ({
  useReplaceCostProfiles: () => ({ mutate: vi.fn(), isPending: false }),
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
        description: 'Bu işlem {count} varyantın...',
        confirm: 'Evet, değiştir',
      },
      // The quick cost action and its dialog read the catalog's copy.
      quick: trMessages.products.bulkCost.quick,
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

function renderBar(
  rows: ProductRow[],
  onClear = vi.fn(),
  canWrite = true,
  queryClient?: QueryClient,
) {
  return render(
    <NextIntlClientProvider locale="tr" messages={messages}>
      <ProductsBulkCostActionBar
        orgId="org-1"
        storeId="store-1"
        selectedRows={rows}
        onClearSelection={onClear}
        canWrite={canWrite}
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

    it('without canWrite the write purchase cost action is absent; the others remain', () => {
      renderBar([makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])], vi.fn(), false);
      expect(screen.queryByRole('button', { name: tQuick('action') })).toBeNull();
      expect(barButtons()[1]).toBe(screen.getByRole('button', { name: bulkCopy.attach }));
      expect(screen.getByRole('button', { name: bulkCopy.detach })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: bulkCopy.replace })).toBeInTheDocument();
      // clear + attach + detach + replace + desi
      expect(barButtons()).toHaveLength(5);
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

    it('without canWrite the four actions stay inline and there is no More', () => {
      renderBar([makeParentRow('p1', ['v1']), makeParentRow('p2', ['v2'])], vi.fn(), false);
      expect(screen.queryByRole('button', { name: selectionCopy.more })).toBeNull();
      // clear + attach + detach + replace + desi
      expect(barButtons()).toHaveLength(5);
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
      const { user } = renderBar(twoRows(), vi.fn(), true, queryClient);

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
