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

import {
  COST_PROFILE_NAME_MAX_LENGTH,
  COST_WRITE_MAX_VARIANT_IDS,
  formatCurrency,
} from '@pazarsync/utils';

import {
  BulkActionBar,
  type BulkAction,
  type BulkActionBarHandle,
} from '@/components/patterns/bulk-action-bar';
import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { Combobox, type ComboboxOption } from '@/components/patterns/combobox';
import { OfflineSendNote } from '@/components/patterns/offline-send-note';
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
import { isCostWriteValidationRefusal } from '@/features/costs/lib/cost-write-refusal';
import type { CostProfile } from '@/features/costs/types/cost-profile.types';
import { useIsMobile } from '@/hooks/use-mobile';
import { returnFocusOnClose } from '@/lib/is-focus-lost';
import {
  type TodayImpactRunResult,
  useTodayImpactGate,
} from '@/lib/today-order-impact/use-today-impact-gate';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { useIsOnline } from '@/lib/use-is-online';
import { SEARCH_DEBOUNCE_MS } from '@/lib/use-url-search-draft';

import { useBulkUpdateVariantDimensionalWeight } from '../hooks/use-bulk-update-variant-dimensional-weight';
import { announceBulkWrite } from '../lib/bulk-write-toast';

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
 * Actions kept inline on a phone. The bar never collapses a primary action to
 * its icon, so the labelled write purchase cost primary plus four icon actions
 * overflow a 375 px screen (the clear button and the desi action fall off the
 * edges). On a phone only the primary stays inline; the rest go to the bar's
 * own "More" menu.
 */
const PHONE_INLINE_ACTIONS = 1;

/**
 * Floating action bar for bulk cost operations on selected products table rows.
 *
 * Visible when ≥ 2 rows are selected. Every action writes, so the products
 * table mounts the bar for DATA_WRITE users only. It first offers "write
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
 *
 * The bar also owns the bulk desi save (BulkDesiDialog only renders it) and
 * counts it as busy, so a save dismissed mid-flight still blocks every action
 * and the clear until it lands.
 */
export function ProductsBulkCostActionBar({
  orgId,
  storeId,
  selectedRows,
  onClearSelection,
  selectAllRef,
}: ProductsBulkCostActionBarProps): React.ReactElement | null {
  const t = useTranslations('products.bulkCost');
  const tDesi = useTranslations('products.bulkDesi');
  const tDetachConfirm = useTranslations('costs.detachConfirm');
  const tPopover = useTranslations('products.costCell.popover');
  const tCommon = useTranslations('common');

  const [activeDialog, setActiveDialog] = React.useState<ActiveDialog>(null);
  // The variant ids the open (or closing) dialog acts on, taken when its action
  // opened it. The table clears the selection on a new page, search, filter,
  // tab or store and after every write, so a dialog still open keeps counting,
  // previewing and writing what the seller opened it with, never an empty list
  // the API would refuse as invalid (a 422).
  const [dialogVariantIds, setDialogVariantIds] = React.useState<string[]>([]);
  // The profile the replace picker picked, taken as it was listed: its confirm names it and
  // sends it as the optimistic profile after the picker (and its search) is gone.
  const [replaceProfile, setReplaceProfile] = React.useState<CostProfile | null>(null);
  const [replaceConfirmOpen, setReplaceConfirmOpen] = React.useState(false);
  // The search box of the three pickers (one is open at a time), searched on the server once
  // typing pauses. Opening or closing a picker clears it.
  const [pickerSearch, setPickerSearch] = React.useState('');
  const debouncedPickerSearch = useDebouncedValue(pickerSearch, SEARCH_DEBOUNCE_MS);
  // A cleared box lists the store's profiles at once: a picker opened right after another was
  // closed never waits on, or shows, the closed one's search.
  const pickerQuery = pickerSearch.trim() === '' ? '' : debouncedPickerSearch;
  // One page of parent rows can expand past the cost write cap: the picker
  // dialogs then say so and send nothing (no write, no detach preview, not even
  // the profile list of a picker that cannot be used), as the quick cost dialog
  // does.
  const costOverLimit = dialogVariantIds.length > COST_WRITE_MAX_VARIANT_IDS;
  const profilePickerUsable = PROFILE_PICKER_DIALOGS.has(activeDialog) && !costOverLimit;

  const profilesQuery = useCostProfiles(
    profilePickerUsable ? { orgId, storeId, filters: { archived: 'false', q: pickerQuery } } : null,
  );
  // The listed rows do not answer the typed text yet: they stay on screen but cannot be
  // picked, since cmdk highlights the first row after every keystroke and a fast Enter would
  // pick a profile that does not match what was typed. The trigger shows its spinner meanwhile.
  const searchSettling =
    pickerSearch.trim() !== pickerQuery.trim() || profilesQuery.isPlaceholderData;
  // A failed list is not an empty catalog: the dialog shows the load error with
  // a retry, and the picker says it did not load. Closing and reopening the
  // dialog fetches it again too: the observer moves back to the failed query,
  // which has no data, so React Query refetches it.
  const profilesPickerState = searchSettling ? 'loading' : pickerStateOf(profilesQuery);
  const profilesFailed = profilePickerUsable && profilesPickerState === 'error';
  // Gated on an open, usable picker dialog: a closing dialog stays mounted for its exit
  // animation while the query already moved to the disabled key, which is pending without
  // fetching, and a picker over the cap never fetches the list at all.
  const profilesLoading = profilePickerUsable && profilesPickerState === 'loading';

  const attachMutation = useAttachCostProfiles();
  const detachMutation = useDetachCostProfiles();
  const replaceMutation = useReplaceCostProfiles();
  // Owned here, not in the dialog: the bar stays mounted for the whole save, so a dismissed
  // save keeps it busy. Not reset in openDialog: the desi form shows its own inline errors.
  const desiMutation = useBulkUpdateVariantDimensionalWeight();
  // A write the API refused as invalid (422 VALIDATION_ERROR): the global toast leaves that code
  // to the surface that sent it. Read from the mutation: the next write of the same kind clears it
  // as it starts (mutate resets error), openDialog resets all three.
  const attachRefused = isCostWriteValidationRefusal(attachMutation.error);
  const detachRefused = isCostWriteValidationRefusal(detachMutation.error);
  const replaceRefused = isCostWriteValidationRefusal(replaceMutation.error);
  // A bulk detach that would leave today's orders without any cost asks first.
  const detachGate = useTodayImpactGate({ orgId, storeId });
  const detachGateBusy = detachGate.isChecking || detachGate.pending !== null;
  const barRef = React.useRef<BulkActionBarHandle>(null);
  // Offline the pickers and the confirms' Confirm are disabled (the note says why); every
  // dialog still closes.
  const isOnline = useIsOnline();

  const variantIds = React.useMemo(() => resolveVariantIds(selectedRows), [selectedRows]);

  const selectedCount = selectedRows.length;

  // The bar stays mounted (exit animation), so the viewport is known before a
  // selection first shows it.
  const isMobile = useIsMobile();
  const overflowAfter = isMobile ? PHONE_INLINE_ACTIONS : undefined;

  // Any cost mutation in flight, a bulk desi save (its dialog open or dismissed) or a
  // detach preview still checking drives the bar's busy state — disables every action +
  // the clear button so a seller can't double-fire or deselect mid-op.
  const busy =
    attachMutation.isPending ||
    detachMutation.isPending ||
    replaceMutation.isPending ||
    desiMutation.isPending ||
    detachGate.isChecking;

  // Build combobox options from the non-archived profiles list (the server's answer to the
  // search), not selectable while the search settles.
  const profileOptions: ComboboxOption[] = React.useMemo(() => {
    const all = profilesQuery.data?.data ?? [];
    return all.map((p) => ({
      value: p.id,
      label: p.name,
      description: formatCurrency(p.amountGross),
      icon: <CostProfileTypeBadge type={p.type} iconOnly />,
      disabled: searchSettling,
    }));
  }, [profilesQuery.data, searchSettling]);

  // ─── Action handlers ────────────────────────────────────────────────────────

  function openDialog(dialog: BulkDialog): void {
    // A new dialog starts without the line of an earlier refused write. Safe to reset here:
    // the bar is busy while any of these writes is in flight, so no action can open a dialog
    // then, and a reset never drops a pending write's own onSuccess.
    attachMutation.reset();
    detachMutation.reset();
    replaceMutation.reset();
    setDialogVariantIds(variantIds);
    setPickerSearch('');
    setActiveDialog(dialog);
  }

  // Closes `dialog` only while it is still the open one. A bulk desi save
  // dismissed mid-flight closes its dialog when it lands; the bar stays busy
  // for the whole save, so no other dialog can be open by then, and the guard
  // only keeps a late close from ever reaching another dialog.
  function closeDialog(dialog: BulkDialog): void {
    setActiveDialog((current) => (current === dialog ? null : current));
  }

  // Drops a detach whose preview is still loading (no impact dialog yet): the
  // seller closed the picker, so the detach must not run once the preview lands.
  function dropCheckingDetach(): void {
    if (!detachGate.isChecking || detachGate.pending !== null) return;
    detachGate.cancel();
  }

  function closePicker(): void {
    dropCheckingDetach();
    setPickerSearch('');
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

  function handleAttach(profile: CostProfile): void {
    if (costOverLimit || !isOnline) return;
    attachMutation.mutate(
      {
        orgId,
        profileIds: [profile.id],
        variantIds: dialogVariantIds,
        optimisticProfiles: [profile],
      },
      {
        onSuccess: (data) => {
          announceBulkWrite(data.changedVariantCount, {
            changed: t('toast.attached', { count: data.changedVariantCount }),
            unchanged: t('toast.attachUnchanged'),
          });
          setActiveDialog(null);
          onClearSelection();
        },
      },
    );
  }

  async function handleDetach(profileId: string | null): Promise<void> {
    // Before the gate: over the cap or offline no preview is sent either.
    if (
      profileId === null ||
      detachGateBusy ||
      detachMutation.isPending ||
      costOverLimit ||
      !isOnline
    ) {
      return;
    }
    // The preview runs before the write, so the line of an earlier refused detach would stay
    // on screen while it loads; clear it now. Never pending here (the guard above).
    detachMutation.reset();
    const profileIds = [profileId];
    let runResult: TodayImpactRunResult;
    try {
      runResult = await detachGate.run({
        change: { kind: 'COST_DETACH', profileIds, variantIds: dialogVariantIds },
        policy: 'WHEN_UNCALCULABLE',
        action: async () => {
          const result = await detachMutation.mutateAsync({
            orgId,
            profileIds,
            variantIds: dialogVariantIds,
          });
          announceBulkWrite(result.changedVariantCount, {
            changed: t('toast.detached', { count: result.changedVariantCount }),
            unchanged: t('toast.detachUnchanged'),
          });
          setActiveDialog(null);
          onClearSelection();
        },
      });
    } catch {
      // A detach run at once failed and the picker stays open for another try.
      // The global MutationCache onError toasts most failures; it silences
      // VALIDATION_ERROR, which the picker shows through `detachRefused`, and
      // UNAUTHENTICATED, handled by the session-expired flow.
      return;
    }
    // The impact dialog replaces the picker, as the replace confirm does. A
    // detach dropped while checking (the picker closed) must not close anything:
    // nothing was detached and no dialog opened, so any dialog the seller opened
    // meanwhile (attach, replace, desi, quick cost or the detach picker again, all
    // driven by activeDialog) is left open. Required: once cancel() clears
    // isChecking the bar is no longer busy, so another dialog can open before the
    // dropped preview lands.
    if (runResult === 'ASKED') setActiveDialog(null);
  }

  function handleReplacePick(profile: CostProfile): void {
    // Over the cap or offline the replace confirm never opens.
    if (costOverLimit || !isOnline) return;
    setReplaceProfile(profile);
    setActiveDialog(null);
    setReplaceConfirmOpen(true);
  }

  async function handleReplaceConfirm(): Promise<void> {
    if (replaceProfile === null) return;
    return new Promise<void>((resolve, reject) => {
      replaceMutation.mutate(
        {
          orgId,
          profileIds: [replaceProfile.id],
          variantIds: dialogVariantIds,
          optimisticProfiles: [replaceProfile],
        },
        {
          onSuccess: (data) => {
            announceBulkWrite(data.changedVariantCount, {
              changed: t('toast.replaced', { count: data.changedVariantCount }),
              unchanged: t('toast.replaceUnchanged'),
            });
            // The picked profile stays: the closing confirm still names it while it fades out,
            // and the next pick replaces it.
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

  const actions: BulkAction[] = [
    {
      id: 'quickCost',
      label: t('quick.action'),
      icon: <Coins01Icon className="size-icon-sm" />,
      onClick: () => openDialog('quickCost'),
      tone: 'primary',
    },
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

  // A picked profile goes to its dialog's handler, dispatched by the dialog id, so
  // the dialog config mapped during render holds data only, no handler. The attach and the
  // replace take the profile as it is listed now: the list changes with the search, and the
  // replace confirm outlives the picker.
  function handlePick(dialog: PickerDialog, profileId: string | null): void {
    const profile =
      profileId === null ? undefined : profilesQuery.data?.data.find((p) => p.id === profileId);
    switch (dialog) {
      case 'attach':
        if (profile !== undefined) handleAttach(profile);
        return;
      case 'detach':
        void handleDetach(profileId);
        return;
      case 'replace':
        if (profile !== undefined) handleReplacePick(profile);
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
    /** The picker's last write was refused as invalid; its line shows under the combobox. */
    refused: boolean;
  }> = [
    {
      id: 'attach',
      titleKey: 'attachDialog.title',
      placeholderKey: 'attachDialog.placeholder',
      searchKey: 'attachDialog.search',
      emptyKey: 'attachDialog.empty',
      loading: attachMutation.isPending || profilesLoading,
      disabled: attachMutation.isPending || costOverLimit || !isOnline,
      refused: attachRefused,
    },
    {
      id: 'detach',
      titleKey: 'detachDialog.title',
      placeholderKey: 'detachDialog.placeholder',
      searchKey: 'detachDialog.search',
      emptyKey: 'detachDialog.empty',
      loading: detachMutation.isPending || detachGate.isChecking || profilesLoading,
      disabled: detachMutation.isPending || detachGateBusy || costOverLimit || !isOnline,
      // A detach run at once fails in the picker; one run from the impact confirm fails there.
      refused: detachRefused,
    },
    {
      id: 'replace',
      titleKey: 'replaceDialog.title',
      placeholderKey: 'replaceDialog.placeholder',
      searchKey: 'replaceDialog.search',
      emptyKey: 'replaceDialog.empty',
      loading: profilesLoading,
      disabled: costOverLimit || !isOnline,
      // The replace writes from its confirm, which shows its own refusal.
      refused: false,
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
              // An empty list while the profiles load or a search settles is not "no profile":
              // the earlier answer may have been empty, the new one need not be.
              emptyMessage={
                profilesLoading
                  ? tCommon('loading')
                  : profilesFailed
                    ? tPopover('profilesLoadError')
                    : t(dialog.emptyKey)
              }
              loading={dialog.loading}
              disabled={dialog.disabled}
              search={{
                value: pickerSearch,
                onChange: setPickerSearch,
                maxLength: COST_PROFILE_NAME_MAX_LENGTH,
              }}
              footer={
                profilesQuery.data?.meta.hasMore === true ? (
                  <p className="text-muted-foreground px-md py-xs text-xs">
                    {tPopover('pickerMoreHint')}
                  </p>
                ) : null
              }
            />
            <OfflineSendNote />
            {dialog.refused ? <BulkWriteRefusedLine /> : null}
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
        description={t('replaceConfirm.description', {
          count: dialogVariantIds.length,
          name: replaceProfile?.name ?? '',
        })}
        confirmLabel={t('replaceConfirm.confirm')}
        tone="destructive"
        onConfirm={handleReplaceConfirm}
        loading={replaceMutation.isPending}
        confirmDisabled={!isOnline}
        onCloseAutoFocus={(event) => handleDialogCloseAutoFocus('replace', event)}
      >
        <OfflineSendNote />
        {replaceRefused ? <BulkWriteRefusedLine /> : null}
      </ConfirmDialog>

      <TodayImpactConfirm
        gate={detachGate}
        title={tDetachConfirm('title')}
        confirmLabel={tDetachConfirm('confirm')}
        confirmDisabled={!isOnline}
        onCloseAutoFocus={(event) => handleDialogCloseAutoFocus('detach', event)}
      >
        <OfflineSendNote />
        {/* The picker is already closed on this path, so the line never shows twice. */}
        {detachRefused ? <BulkWriteRefusedLine /> : null}
      </TodayImpactConfirm>

      <BulkDesiDialog
        open={activeDialog === 'desi'}
        onOpenChange={(o) => (o ? setActiveDialog('desi') : closeDialog('desi'))}
        orgId={orgId}
        storeId={storeId}
        variantIds={dialogVariantIds}
        mutation={desiMutation}
        onClearSelection={onClearSelection}
        onCloseAutoFocus={(event) => handleDialogCloseAutoFocus('desi', event)}
      />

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
    </>
  );
}

/** The line of a bulk cost write the API refused as invalid. */
function BulkWriteRefusedLine(): React.ReactElement {
  const t = useTranslations('products.bulkCost');
  return (
    <p role="alert" className="text-destructive text-xs">
      {t('writeRefused')}
    </p>
  );
}
