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

import { COST_WRITE_MAX_VARIANT_IDS, formatCurrency } from '@pazarsync/utils';

import {
  BulkActionBar,
  type BulkAction,
  type BulkActionBarHandle,
} from '@/components/patterns/bulk-action-bar';
import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { Combobox, type ComboboxOption } from '@/components/patterns/combobox';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { Alert, AlertDescription } from '@/components/ui/alert';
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
import { useIsMobile } from '@/hooks/use-mobile';
import { returnFocusOnClose } from '@/lib/is-focus-lost';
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
  /**
   * The table's select-all checkbox. Takes the focus when the bar closes while holding it,
   * and when a dialog closes after a write that ended the selection (the bar is gone, so
   * the control that opened the dialog is too).
   */
  selectAllRef?: React.RefObject<HTMLElement | null>;
}

/** The dialogs that pick a profile from a combobox. */
type PickerDialog = 'attach' | 'detach' | 'replace';
type BulkDialog = 'quickCost' | PickerDialog | 'desi';
type ActiveDialog = BulkDialog | null;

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
  selectAllRef,
}: ProductsBulkCostActionBarProps): React.ReactElement | null {
  const t = useTranslations('products.bulkCost');
  const tDesi = useTranslations('products.bulkDesi');
  const tDetachConfirm = useTranslations('costs.detachConfirm');
  const tPopover = useTranslations('products.costCell.popover');

  const [activeDialog, setActiveDialog] = React.useState<ActiveDialog>(null);
  // The variant ids the open (or closing) dialog acts on, taken when its action
  // opened it. The table clears the selection on a new page, search, filter,
  // tab or store and after every write, so a dialog still open keeps counting,
  // previewing and writing what the seller opened it with, never an empty list
  // the API would refuse with a silent 422.
  const [dialogVariantIds, setDialogVariantIds] = React.useState<string[]>([]);
  const [replaceProfileId, setReplaceProfileId] = React.useState<string | null>(null);
  const [replaceConfirmOpen, setReplaceConfirmOpen] = React.useState(false);
  // One page of parent rows can expand past the cost write cap: the picker
  // dialogs then say so and send nothing (no write, no detach preview, not even
  // the profile list of a picker that cannot be used), as the quick cost dialog
  // does.
  const costOverLimit = dialogVariantIds.length > COST_WRITE_MAX_VARIANT_IDS;
  const profilePickerUsable = PROFILE_PICKER_DIALOGS.has(activeDialog) && !costOverLimit;

  const profilesQuery = useCostProfiles(
    profilePickerUsable ? { orgId, storeId, filters: { archived: 'false' } } : null,
  );
  // A failed list is not an empty catalog: the dialog shows the load error with
  // a retry, and the picker says it did not load. Closing and reopening the
  // dialog fetches it again too: the observer moves back to the failed query,
  // which has no data, so React Query refetches it.
  const profilesPickerState = pickerStateOf(profilesQuery);
  const profilesFailed = profilePickerUsable && profilesPickerState === 'error';
  // Gated on an open, usable picker dialog: a closing dialog stays mounted for its exit
  // animation while the query already moved to the disabled key, which is pending without
  // fetching, and a picker over the cap never fetches the list at all.
  const profilesLoading = profilePickerUsable && profilesPickerState === 'loading';

  const attachMutation = useAttachCostProfiles();
  const detachMutation = useDetachCostProfiles();
  const replaceMutation = useReplaceCostProfiles();
  // A bulk detach that would leave today's orders without any cost asks first.
  const detachGate = useTodayImpactGate({ orgId, storeId });
  const detachGateBusy = detachGate.isChecking || detachGate.pending !== null;
  // Id of the latest bulk detach; bumped when a detach still being checked is dropped.
  const detachIdRef = React.useRef(0);
  const barRef = React.useRef<BulkActionBarHandle>(null);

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
      icon: <CostProfileTypeBadge type={p.type} iconOnly />,
    }));
  }, [profilesQuery.data]);

  // ─── Action handlers ────────────────────────────────────────────────────────

  function openDialog(dialog: BulkDialog): void {
    setDialogVariantIds(variantIds);
    setActiveDialog(dialog);
  }

  // Closes `dialog` only while it is still the open one. The bulk desi save
  // can be dismissed mid-flight and closes its dialog when it lands; by then
  // the seller may have opened another dialog, which must stay open.
  function closeDialog(dialog: BulkDialog): void {
    setActiveDialog((current) => (current === dialog ? null : current));
  }

  // Drops a detach whose preview is still loading (no impact dialog yet): the
  // seller closed the picker, so the detach must not run once the preview lands.
  function dropCheckingDetach(): void {
    if (!detachGate.isChecking || detachGate.pending !== null) return;
    detachGate.cancel();
    detachIdRef.current += 1;
  }

  function closePicker(): void {
    dropCheckingDetach();
    setActiveDialog(null);
  }

  // Every dialog the bar opens has no trigger, so its own close would drop the focus on the
  // body. It goes back to the control that opened `dialog` (its inline button, or More when
  // the action sits in the overflow menu); after a write the selection is cleared in the same
  // batch as the close, the closing bar names no control, and select-all takes it. A busy bar
  // names none either. A dialog that hands over to another (a picker to its confirm) finds
  // the focus already on that one and leaves it.
  function handleDialogCloseAutoFocus(dialog: BulkDialog, event: Event): void {
    returnFocusOnClose(event, barRef.current?.actionControl(dialog), selectAllRef?.current);
  }

  function handleAttach(profileId: string | null) {
    if (profileId === null || costOverLimit) return;
    const profile = profilesQuery.data?.data.find((p) => p.id === profileId);
    const affected = dialogVariantIds.length;
    attachMutation.mutate(
      {
        orgId,
        profileIds: [profileId],
        variantIds: dialogVariantIds,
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
    // Before the id bump and the gate: over the cap no preview is sent either.
    if (profileId === null || detachGateBusy || costOverLimit) return;
    detachIdRef.current += 1;
    const detachId = detachIdRef.current;
    const profileIds = [profileId];
    const affected = dialogVariantIds.length;
    // Set when the gate runs the detach itself (nothing to ask). Still false
    // once `run` resolves means the gate opened its dialog instead.
    let detachedAtOnce = false;
    try {
      await detachGate.run({
        change: { kind: 'COST_DETACH', profileIds, variantIds: dialogVariantIds },
        policy: 'WHEN_UNCALCULABLE',
        action: async () => {
          detachedAtOnce = true;
          await detachMutation.mutateAsync({
            orgId,
            profileIds,
            variantIds: dialogVariantIds,
          });
          toast.success(t('toast.detached', { count: affected }));
          setActiveDialog(null);
          onClearSelection();
        },
      });
    } catch {
      // A detach run at once failed and the picker stays open for another try.
      // The global MutationCache onError toasts most failures, but it silences
      // VALIDATION_ERROR (and UNAUTHENTICATED, handled by the session-expired
      // flow), so such a refusal shows no message here.
      return;
    }
    // Dropped while checking (the picker closed): nothing was detached and no
    // dialog opened, so any dialog the seller opened meanwhile (attach, replace,
    // desi, quick cost or the detach picker again, all driven by activeDialog)
    // is left open. Required: once cancel() clears isChecking the bar is no
    // longer busy, so another dialog can open before the dropped preview lands.
    if (detachIdRef.current !== detachId) return;
    // The impact dialog replaces the picker, as the replace confirm does.
    if (!detachedAtOnce) setActiveDialog(null);
  }

  function handleReplacePick(profileId: string | null) {
    // Over the cap the replace confirm never opens.
    if (profileId === null || costOverLimit) return;
    setReplaceProfileId(profileId);
    setActiveDialog(null);
    setReplaceConfirmOpen(true);
  }

  async function handleReplaceConfirm(): Promise<void> {
    if (replaceProfileId === null) return;
    const profile = profilesQuery.data?.data.find((p) => p.id === replaceProfileId);
    const affected = dialogVariantIds.length;
    return new Promise<void>((resolve, reject) => {
      replaceMutation.mutate(
        {
          orgId,
          profileIds: [replaceProfileId],
          variantIds: dialogVariantIds,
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
    onClick: () => openDialog('quickCost'),
    tone: 'primary',
  };

  const actions: BulkAction[] = [
    ...(canWrite ? [quickCostAction] : []),
    {
      id: 'attach',
      label: t('attach'),
      icon: <AddCircleIcon className="size-icon-sm" />,
      onClick: () => openDialog('attach'),
    },
    {
      id: 'detach',
      label: t('detach'),
      icon: <Delete01Icon className="size-icon-sm" />,
      onClick: () => openDialog('detach'),
    },
    {
      id: 'replace',
      label: t('replace'),
      icon: <RepeatIcon className="size-icon-sm" />,
      onClick: () => openDialog('replace'),
      tone: 'destructive' as const,
    },
    {
      id: 'desi',
      label: tDesi('actionLabel'),
      icon: <WeightScaleIcon className="size-icon-sm" />,
      onClick: () => openDialog('desi'),
      // Group break visually separates the cost cluster (the actions on the
      // left) from the dimensional-weight cluster (this action, and any
      // future per-weight bulk operations to the right of it).
      groupBreakBefore: true,
    },
  ];

  // A picked profile goes to its dialog's handler. Dispatched by id instead of a
  // handler in the dialog config: the detach handler reads a ref, and the React
  // Compiler refuses a ref-reading function inside a value mapped during render.
  function handlePick(dialog: PickerDialog, profileId: string | null): void {
    switch (dialog) {
      case 'attach':
        handleAttach(profileId);
        return;
      case 'detach':
        void handleDetach(profileId);
        return;
      case 'replace':
        handleReplacePick(profileId);
        return;
      default: {
        const _exhaustive: never = dialog;
        throw new Error(`Unhandled bulk picker dialog: ${String(_exhaustive)}`);
      }
    }
  }

  // Config for the three combobox dialogs — same structure, different strings.
  const comboboxDialogs: Array<{
    id: PickerDialog;
    titleKey: Parameters<typeof t>[0];
    placeholderKey: Parameters<typeof t>[0];
    searchKey: Parameters<typeof t>[0];
    emptyKey: Parameters<typeof t>[0];
    loading: boolean;
    disabled?: boolean;
  }> = [
    {
      id: 'attach',
      titleKey: 'attachDialog.title',
      placeholderKey: 'attachDialog.placeholder',
      searchKey: 'attachDialog.search',
      emptyKey: 'attachDialog.empty',
      loading: attachMutation.isPending || profilesLoading,
      disabled: attachMutation.isPending || costOverLimit,
    },
    {
      id: 'detach',
      titleKey: 'detachDialog.title',
      placeholderKey: 'detachDialog.placeholder',
      searchKey: 'detachDialog.search',
      emptyKey: 'detachDialog.empty',
      loading: detachMutation.isPending || detachGate.isChecking || profilesLoading,
      disabled: detachMutation.isPending || detachGateBusy || costOverLimit,
    },
    {
      id: 'replace',
      titleKey: 'replaceDialog.title',
      placeholderKey: 'replaceDialog.placeholder',
      searchKey: 'replaceDialog.search',
      emptyKey: 'replaceDialog.empty',
      loading: profilesLoading,
      disabled: costOverLimit,
    },
  ];

  return (
    <>
      <BulkActionBar
        ref={barRef}
        returnFocusRef={selectAllRef}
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
          onOpenChange={(open) => {
            if (!open) closePicker();
          }}
        >
          <DialogContent
            className="max-w-input-narrow"
            onCloseAutoFocus={(event) => handleDialogCloseAutoFocus(dialog.id, event)}
          >
            <DialogHeader>
              <DialogTitle>{t(dialog.titleKey)}</DialogTitle>
            </DialogHeader>
            {costOverLimit ? (
              <Alert tone="warning" size="sm">
                <AlertDescription>
                  {t('tooMany', {
                    count: dialogVariantIds.length,
                    max: COST_WRITE_MAX_VARIANT_IDS,
                  })}
                </AlertDescription>
              </Alert>
            ) : null}
            <Combobox
              value={null}
              onChange={(profileId) => handlePick(dialog.id, profileId)}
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
        description={t('replaceConfirm.description', { count: dialogVariantIds.length })}
        confirmLabel={t('replaceConfirm.confirm')}
        tone="destructive"
        onConfirm={handleReplaceConfirm}
        loading={replaceMutation.isPending}
        onCloseAutoFocus={(event) => handleDialogCloseAutoFocus('replace', event)}
      />

      <TodayImpactConfirm
        gate={detachGate}
        title={tDetachConfirm('title')}
        confirmLabel={tDetachConfirm('confirm')}
        onCloseAutoFocus={(event) => handleDialogCloseAutoFocus('detach', event)}
      />

      <BulkDesiDialog
        open={activeDialog === 'desi'}
        onOpenChange={(o) => (o ? setActiveDialog('desi') : closeDialog('desi'))}
        orgId={orgId}
        storeId={storeId}
        variantIds={dialogVariantIds}
        onClearSelection={onClearSelection}
        onCloseAutoFocus={(event) => handleDialogCloseAutoFocus('desi', event)}
      />

      {canWrite ? (
        <BulkQuickCostDialog
          open={activeDialog === 'quickCost'}
          onOpenChange={(o) => setActiveDialog(o ? 'quickCost' : null)}
          orgId={orgId}
          storeId={storeId}
          variantIds={dialogVariantIds}
          onDone={() => {
            setActiveDialog(null);
            onClearSelection();
          }}
          onCloseAutoFocus={(event) => handleDialogCloseAutoFocus('quickCost', event)}
        />
      ) : null}
    </>
  );
}
