'use client';

import {
  AddCircleIcon,
  Coins01Icon,
  Delete01Icon,
  RepeatIcon,
  WeightScaleIcon,
} from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { toast } from 'sonner';

import { formatCurrency } from '@pazarsync/utils';

import { BulkActionBar, type BulkAction } from '@/components/patterns/bulk-action-bar';
import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { Combobox, type ComboboxOption } from '@/components/patterns/combobox';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import {
  CostProfilePickerLoadError,
  pickerStateOf,
} from '@/features/costs/components/cost-profile-picker-status';
import { CostProfileTypeBadge } from '@/features/costs/components/cost-profile-type-badge';
import { useAttachCostProfiles } from '@/features/costs/hooks/use-attach-cost-profiles';
import { useDetachCostProfiles } from '@/features/costs/hooks/use-detach-cost-profiles';
import { useReplaceCostProfiles } from '@/features/costs/hooks/use-replace-cost-profiles';
import { useCostProfiles } from '@/features/costs/hooks/use-cost-profiles';
import { CostProfileType } from '@/features/costs/types/cost-profile.types';
import { useIsMobile } from '@/hooks/use-mobile';
import { useTodayImpactGate } from '@/lib/today-order-impact/use-today-impact-gate';

import { BulkDesiDialog } from './bulk-desi-dialog';
import { BulkQuickCostDialog } from './bulk-quick-cost-dialog';
import type { ProductRow } from './products-bulk-cost-action-bar.types';

export type { ProductRow };

/**
 * Resolves the full set of variant IDs from a selection of product rows.
 *
 * - Variant rows   → use their own id directly.
 * - Parent rows    → expand to all their child variant IDs so bulk operations
 *   apply to every variant under the product.
 */
export function resolveVariantIds(rows: ProductRow[]): string[] {
  const ids: string[] = [];
  for (const row of rows) {
    if (row.kind === 'variant') {
      ids.push(row.variant.id);
    } else {
      for (const v of row.product.variants) {
        ids.push(v.id);
      }
    }
  }
  return ids;
}

export interface ProductsBulkCostActionBarProps {
  orgId: string;
  storeId: string;
  /** Currently selected rows from the TanStack table's getSelectedRowModel().rows */
  selectedRows: ProductRow[];
  /** Clears the table's row selection state */
  onClearSelection: () => void;
  /**
   * DATA_WRITE: shows the "write purchase cost" action, so a member who cannot
   * write is not offered a write the API would refuse. UX only.
   */
  canWrite: boolean;
}

type ActiveDialog = 'quickCost' | 'attach' | 'detach' | 'replace' | 'desi' | null;

/** The dialogs that pick from the store's cost profile list; only they read it. */
const PROFILE_PICKER_DIALOGS: ReadonlySet<ActiveDialog> = new Set<ActiveDialog>([
  'attach',
  'detach',
  'replace',
]);

/**
 * Actions kept inline on a phone when the write purchase cost action is shown.
 * The bar never collapses a primary action to its icon, so the labelled
 * primary plus four icon actions overflow a 375 px screen (the clear button
 * and the desi action fall off the edges). On a phone only the primary stays
 * inline; the rest go to the bar's own "More" menu. Without the primary the
 * four icon actions still fit, so a viewer's bar is unchanged.
 */
const PHONE_INLINE_ACTIONS = 1;

/**
 * Floating action bar for bulk cost operations on selected products table rows.
 *
 * Visible when ≥ 2 rows are selected. With `canWrite` it first offers "write
 * purchase cost" (one amount for every selected product, BulkQuickCostDialog).
 * Then three profile operations:
 *   1. "Maliyet ekle"          → combobox → useAttachCostProfiles
 *   2. "Maliyet kaldır"        → combobox → useDetachCostProfiles
 *   3. "Maliyetleri değiştir"  → combobox + ConfirmDialog (destructive)
 *      → useReplaceCostProfiles
 *
 * Parent rows are automatically expanded to their child variant IDs via
 * `resolveVariantIds` — the seller's selection of a parent product row
 * implies intent to operate on all its variants.
 */
export function ProductsBulkCostActionBar({
  orgId,
  storeId,
  selectedRows,
  onClearSelection,
  canWrite,
}: ProductsBulkCostActionBarProps): React.ReactElement | null {
  const t = useTranslations('products.bulkCost');
  const tDesi = useTranslations('products.bulkDesi');
  const tDetachConfirm = useTranslations('costs.detachConfirm');
  const tPopover = useTranslations('products.costCell.popover');

  const [activeDialog, setActiveDialog] = React.useState<ActiveDialog>(null);
  const [replaceProfileId, setReplaceProfileId] = React.useState<string | null>(null);
  const [replaceConfirmOpen, setReplaceConfirmOpen] = React.useState(false);

  const profilesQuery = useCostProfiles(
    PROFILE_PICKER_DIALOGS.has(activeDialog)
      ? { orgId, storeId, filters: { archived: 'false' } }
      : null,
  );
  // A failed list is not an empty catalog: the dialog shows the load error with
  // a retry, and the picker says it did not load. Closing and reopening the
  // dialog fetches it again too: the observer moves back to the failed query,
  // which has no data, so React Query refetches it.
  const profilesPickerState = pickerStateOf(profilesQuery);
  const profilesFailed = profilesPickerState === 'error';
  // Gated on an open picker dialog: a closing dialog stays mounted for its exit animation
  // while the query already moved to the disabled key, which is pending without fetching.
  const profilesLoading =
    PROFILE_PICKER_DIALOGS.has(activeDialog) && profilesPickerState === 'loading';

  const attachMutation = useAttachCostProfiles();
  const detachMutation = useDetachCostProfiles();
  const replaceMutation = useReplaceCostProfiles();
  // A bulk detach that would leave today's orders without any cost asks first.
  const detachGate = useTodayImpactGate({ orgId, storeId });
  const detachGateBusy = detachGate.isChecking || detachGate.pending !== null;

  const variantIds = React.useMemo(() => resolveVariantIds(selectedRows), [selectedRows]);

  const selectedCount = selectedRows.length;

  // The bar stays mounted (exit animation), so the viewport is known before a
  // selection first shows it.
  const isMobile = useIsMobile();
  const overflowAfter = canWrite && isMobile ? PHONE_INLINE_ACTIONS : undefined;

  // Any cost mutation in flight (or a detach preview still checking) drives the
  // bar's busy state — disables every action + the clear button so a seller
  // can't double-fire or deselect mid-op.
  const busy =
    attachMutation.isPending ||
    detachMutation.isPending ||
    replaceMutation.isPending ||
    detachGate.isChecking;

  // Build combobox options from the non-archived profiles list.
  const profileOptions: ComboboxOption[] = React.useMemo(() => {
    const all = profilesQuery.data?.data ?? [];
    return all.map((p) => ({
      value: p.id,
      label: p.name,
      description: formatCurrency(p.amountGross),
      icon: <CostProfileTypeBadge type={p.type as CostProfileType} iconOnly />,
    }));
  }, [profilesQuery.data]);

  // ─── Action handlers ────────────────────────────────────────────────────────

  function handleAttach(profileId: string | null) {
    if (profileId === null) return;
    const profile = profilesQuery.data?.data.find((p) => p.id === profileId);
    const affected = variantIds.length;
    attachMutation.mutate(
      {
        orgId,
        profileIds: [profileId],
        variantIds,
        ...(profile !== undefined ? { optimisticProfiles: [profile] } : {}),
      },
      {
        onSuccess: () => {
          toast.success(t('toast.attached', { count: affected }));
          setActiveDialog(null);
          onClearSelection();
        },
      },
    );
  }

  async function handleDetach(profileId: string | null): Promise<void> {
    if (profileId === null || detachGateBusy) return;
    const profileIds = [profileId];
    const affected = variantIds.length;
    // Set when the gate runs the detach itself (nothing to ask). Still false
    // once `run` resolves means the gate opened its dialog instead.
    let detachedAtOnce = false;
    try {
      await detachGate.run({
        change: { kind: 'COST_DETACH', profileIds, variantIds },
        policy: 'WHEN_UNCALCULABLE',
        action: async () => {
          detachedAtOnce = true;
          await detachMutation.mutateAsync({ orgId, profileIds, variantIds });
          toast.success(t('toast.detached', { count: affected }));
          setActiveDialog(null);
          onClearSelection();
        },
      });
    } catch {
      // A detach run at once failed: the global MutationCache onError has
      // already toasted it; the picker stays open for another try.
      return;
    }
    // The impact dialog replaces the picker, as the replace confirm does.
    if (!detachedAtOnce) setActiveDialog(null);
  }

  function handleReplacePick(profileId: string | null) {
    if (profileId === null) return;
    setReplaceProfileId(profileId);
    setActiveDialog(null);
    setReplaceConfirmOpen(true);
  }

  async function handleReplaceConfirm(): Promise<void> {
    if (replaceProfileId === null) return;
    const profile = profilesQuery.data?.data.find((p) => p.id === replaceProfileId);
    const affected = variantIds.length;
    return new Promise<void>((resolve, reject) => {
      replaceMutation.mutate(
        {
          orgId,
          profileIds: [replaceProfileId],
          variantIds,
          ...(profile !== undefined ? { optimisticProfiles: [profile] } : {}),
        },
        {
          onSuccess: () => {
            toast.success(t('toast.replaced', { count: affected }));
            setReplaceProfileId(null);
            setReplaceConfirmOpen(false);
            onClearSelection();
            resolve();
          },
          onError: (error) => {
            reject(error);
          },
        },
      );
    });
  }

  // ─── BulkActionBar actions ──────────────────────────────────────────────────

  const quickCostAction: BulkAction = {
    id: 'quickCost',
    label: t('quick.action'),
    icon: <Coins01Icon className="size-icon-sm" />,
    onClick: () => setActiveDialog('quickCost'),
    tone: 'primary',
  };

  const actions: BulkAction[] = [
    ...(canWrite ? [quickCostAction] : []),
    {
      id: 'attach',
      label: t('attach'),
      icon: <AddCircleIcon className="size-icon-sm" />,
      onClick: () => setActiveDialog('attach'),
    },
    {
      id: 'detach',
      label: t('detach'),
      icon: <Delete01Icon className="size-icon-sm" />,
      onClick: () => setActiveDialog('detach'),
    },
    {
      id: 'replace',
      label: t('replace'),
      icon: <RepeatIcon className="size-icon-sm" />,
      onClick: () => setActiveDialog('replace'),
      tone: 'destructive' as const,
    },
    {
      id: 'desi',
      label: tDesi('actionLabel'),
      icon: <WeightScaleIcon className="size-icon-sm" />,
      onClick: () => setActiveDialog('desi'),
      // Group break visually separates the cost cluster (the actions on the
      // left) from the dimensional-weight cluster (this action, and any
      // future per-weight bulk operations to the right of it).
      groupBreakBefore: true,
    },
  ];

  // Config for the three combobox dialogs — same structure, different strings + handler.
  const comboboxDialogs: Array<{
    id: Exclude<ActiveDialog, null>;
    titleKey: Parameters<typeof t>[0];
    placeholderKey: Parameters<typeof t>[0];
    searchKey: Parameters<typeof t>[0];
    emptyKey: Parameters<typeof t>[0];
    onChange: (id: string | null) => void;
    loading: boolean;
    disabled?: boolean;
  }> = [
    {
      id: 'attach',
      titleKey: 'attachDialog.title',
      placeholderKey: 'attachDialog.placeholder',
      searchKey: 'attachDialog.search',
      emptyKey: 'attachDialog.empty',
      onChange: handleAttach,
      loading: attachMutation.isPending || profilesLoading,
      disabled: attachMutation.isPending,
    },
    {
      id: 'detach',
      titleKey: 'detachDialog.title',
      placeholderKey: 'detachDialog.placeholder',
      searchKey: 'detachDialog.search',
      emptyKey: 'detachDialog.empty',
      onChange: (id) => void handleDetach(id),
      loading: detachMutation.isPending || detachGate.isChecking || profilesLoading,
      disabled: detachMutation.isPending || detachGateBusy,
    },
    {
      id: 'replace',
      titleKey: 'replaceDialog.title',
      placeholderKey: 'replaceDialog.placeholder',
      searchKey: 'replaceDialog.search',
      emptyKey: 'replaceDialog.empty',
      onChange: handleReplacePick,
      loading: profilesLoading,
    },
  ];

  return (
    <>
      <BulkActionBar
        selectedCount={selectedCount}
        onClear={onClearSelection}
        actions={actions}
        busy={busy}
        // Bulk cost ops stay a ≥2 affordance (single-product cost edits live in
        // the row's own kebab). This preserves the previous caller-gate
        // threshold now that the gate moved into the always-mounted bar so the
        // exit animation can play.
        minSelected={2}
        overflowAfter={overflowAfter}
        countLabel={(count) => t('selectedCount', { count })}
        clearLabel={t('clearSelection')}
      />

      {comboboxDialogs.map((dialog) => (
        <Dialog
          key={dialog.id}
          open={activeDialog === dialog.id}
          onOpenChange={(o) => !o && setActiveDialog(null)}
        >
          <DialogContent className="max-w-input-narrow">
            <DialogHeader>
              <DialogTitle>{t(dialog.titleKey)}</DialogTitle>
            </DialogHeader>
            <Combobox
              value={null}
              onChange={dialog.onChange}
              options={profileOptions}
              placeholder={t(dialog.placeholderKey)}
              searchPlaceholder={t(dialog.searchKey)}
              emptyMessage={profilesFailed ? tPopover('profilesLoadError') : t(dialog.emptyKey)}
              loading={dialog.loading}
              disabled={dialog.disabled}
            />
            {profilesFailed ? (
              <CostProfilePickerLoadError onRetry={() => void profilesQuery.refetch()} />
            ) : null}
          </DialogContent>
        </Dialog>
      ))}

      <ConfirmDialog
        open={replaceConfirmOpen}
        onOpenChange={setReplaceConfirmOpen}
        title={t('replaceConfirm.title')}
        description={t('replaceConfirm.description', { count: variantIds.length })}
        confirmLabel={t('replaceConfirm.confirm')}
        tone="destructive"
        onConfirm={handleReplaceConfirm}
        loading={replaceMutation.isPending}
      />

      <TodayImpactConfirm
        gate={detachGate}
        title={tDetachConfirm('title')}
        confirmLabel={tDetachConfirm('confirm')}
      />

      <BulkDesiDialog
        open={activeDialog === 'desi'}
        onOpenChange={(o) => setActiveDialog(o ? 'desi' : null)}
        orgId={orgId}
        storeId={storeId}
        variantIds={variantIds}
        onClearSelection={onClearSelection}
      />

      {canWrite ? (
        <BulkQuickCostDialog
          open={activeDialog === 'quickCost'}
          onOpenChange={(o) => setActiveDialog(o ? 'quickCost' : null)}
          orgId={orgId}
          storeId={storeId}
          variantIds={variantIds}
          onDone={() => {
            setActiveDialog(null);
            onClearSelection();
          }}
        />
      ) : null}
    </>
  );
}
