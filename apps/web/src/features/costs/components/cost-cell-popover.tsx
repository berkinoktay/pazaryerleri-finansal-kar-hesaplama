'use client';

import { COST_PROFILE_NAME_MAX_LENGTH, MAX_COST_LINK_QUANTITY } from '@pazarsync/utils';
import { useIsMutating } from '@tanstack/react-query';
import { Cancel01Icon, Edit01Icon, PlusSignIcon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Currency } from '@/components/patterns/currency';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Skeleton } from '@/components/ui/skeleton';
import { CostLinkQuantityEditor } from '@/features/costs/components/cost-link-quantity-editor';
import { CostLinkQuantityField } from '@/features/costs/components/cost-link-quantity-field';
import { CostProfileAmountEditor } from '@/features/costs/components/cost-profile-amount-editor';
import {
  CostProfileTypeIconSquare,
  ProfileAmount,
} from '@/features/costs/components/cost-profile-glyphs';
import {
  CostProfilePickerLoadError,
  CostProfilePickerStatus,
  pickerStateOf,
} from '@/features/costs/components/cost-profile-picker-status';
import { QuickCostConflictDialog } from '@/features/costs/components/quick-cost-conflict-dialog';
import { QuickCostConvertDialog } from '@/features/costs/components/quick-cost-convert-dialog';
import {
  QuickPurchaseForm,
  type QuickPurchaseDraft,
} from '@/features/costs/components/quick-purchase-form';
import {
  COST_ATTACH_MUTATION_KEY,
  useAttachCostProfiles,
} from '@/features/costs/hooks/use-attach-cost-profiles';
import { useCostProfiles } from '@/features/costs/hooks/use-cost-profiles';
import { useDetachCostProfiles } from '@/features/costs/hooks/use-detach-cost-profiles';
import {
  useQuickCostEntry,
  type QuickCostEntry,
  type QuickCostSubmitInput,
} from '@/features/costs/hooks/use-quick-cost-entry';
import { useSetCostLinkQuantity } from '@/features/costs/hooks/use-set-cost-link-quantity';
import { useUpdateCostProfile } from '@/features/costs/hooks/use-update-cost-profile';
import { useVariantCostProfiles } from '@/features/costs/hooks/use-variant-cost-profiles';
import { isPerOrderExpense } from '@/features/costs/lib/charge-basis';
import { parseLinkQuantity } from '@/features/costs/lib/link-quantity';
import type {
  CostProfile,
  QuickAmount,
  VariantCostProfile,
} from '@/features/costs/types/cost-profile.types';
import { CostProfileType, isPurchaseProfile } from '@/features/costs/types/cost-profile.types';
import { EM_DASH } from '@/lib/format-percent';
import { focusFirst, focusIfLost, isFocusLost, returnFocusOnClose } from '@/lib/is-focus-lost';
import { pickNeighbourId } from '@/lib/pick-neighbour-id';
import {
  type TodayImpactRunResult,
  useTodayImpactGate,
} from '@/lib/today-order-impact/use-today-impact-gate';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { useIsMounted } from '@/lib/use-is-mounted';
import { SEARCH_DEBOUNCE_MS } from '@/lib/use-url-search-draft';
import { cn } from '@/lib/utils';

import { CostCellCreateBridge } from './cost-cell-create-bridge';

export interface CostCellPopoverProps {
  orgId: string;
  /**
   * The store the variant belongs to. Cost profiles are store-scoped, so the
   * attach picker lists (and creates) only THIS store's profiles. Every caller
   * is already store-scoped (products table, live-performance) and passes its
   * active store.
   */
  storeId: string;
  /**
   * The variant whose cost profiles this popover attaches/detaches. Only the
   * id is needed — the popover resolves everything else from the costs hooks —
   * so callers pass a bare id (products table row, live-performance missing-cost
   * row) without constructing a full variant object.
   */
  variantId: string;
  /**
   * Called after an attach, a detach, an amount edit, a quantity edit, a create-and-attach, a
   * quick cost write or its turning into a profile succeeds; never on error. Lets an outside
   * caller (e.g. live performance) refresh its own queries. Fires even if the popover unmounts
   * before the request settles.
   */
  onChanged?: () => void;
  children: React.ReactNode;
  /** Controlled open state; the popover keeps its own when omitted (buffer detail). */
  open?: boolean;
  /** Called on every open change, whether the trigger, the panel or a dialog caused it. */
  onOpenChange?: (open: boolean) => void;
  /** The product label shown as the panel title; falls back to the generic title. */
  title?: string;
  /**
   * Seed of the purchase form for the next opening: an amount typed elsewhere
   * that still needs a VAT rate. The owner drops it when the popover closes.
   */
  purchaseDraft?: QuickPurchaseDraft | null;
}

export interface CostCellPopoverViewProps extends CostCellPopoverProps {
  /** The quick-cost controller of the row; its conflict and clear dialogs live at the owner. */
  entry: QuickCostEntry;
  /**
   * The popover's trigger, for the owner's dialogs: they close with the popover already
   * shut, so the trigger takes the focus back. The view keeps its own ref when omitted.
   */
  triggerRef?: React.RefObject<HTMLButtonElement | null>;
}

/**
 * Standalone cost popover (buffer order detail): the panel plus the dialogs its
 * quick purchase form can raise. It owns one quick-cost controller for the
 * variant, renders the purchase-profile conflict dialog while a conflict is
 * open and the clear confirmation, both outside the panel.
 *
 * When "only this product" answers that a VAT rate is needed, the popover
 * reopens with the typed amount and the VAT select marked; that carried answer
 * is dropped when the popover closes and after the next save settles.
 */
export function CostCellPopover({
  orgId,
  storeId,
  variantId,
  onChanged,
  children,
  open: openProp,
  onOpenChange,
  title,
  purchaseDraft = null,
}: CostCellPopoverProps): React.ReactElement {
  const tClearConfirm = useTranslations('costs.quickClearConfirm');
  const entry = useQuickCostEntry({
    orgId,
    storeId,
    mode: 'SINGLE',
    variantIds: [variantId],
    onChanged,
  });
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false);
  const open = openProp ?? uncontrolledOpen;
  // The draft the conflict dialog hands back; the caller's draft applies when there is none.
  const [ownDraft, setOwnDraft] = React.useState<QuickPurchaseDraft | null>(null);
  // The popover's trigger: the conflict dialog and the clear confirmation close with the
  // popover already shut.
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);

  function handleOpenChange(next: boolean): void {
    if (!next) setOwnDraft(null);
    if (openProp === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  }

  function handleVatRequired(input: QuickCostSubmitInput, detachedProfileIds: string[]): void {
    setOwnDraft({ amountGross: input.amountGross, vatRequired: true, detachedProfileIds });
    handleOpenChange(true);
  }

  /**
   * The conflict dialog or the clear confirmation closed. Neither has a trigger of its own,
   * so Radix would leave the focus on the body: the popover's trigger takes it. A VAT answer
   * reopens the popover, which takes the focus itself, so it is left alone.
   */
  function handleDialogCloseAutoFocus(event: Event): void {
    returnFocusOnClose(event, triggerRef.current);
  }

  // The panel saves through this entry: after any settled save the carried
  // answer is dropped, so a later save asks the conflict question again.
  const viewEntry: QuickCostEntry = {
    ...entry,
    submit: async (input, options) => {
      try {
        return await entry.submit(input, options);
      } finally {
        setOwnDraft(null);
      }
    },
  };

  return (
    <>
      <CostCellPopoverView
        orgId={orgId}
        storeId={storeId}
        variantId={variantId}
        onChanged={onChanged}
        entry={viewEntry}
        open={open}
        onOpenChange={handleOpenChange}
        title={title}
        purchaseDraft={ownDraft ?? purchaseDraft}
        triggerRef={triggerRef}
      >
        {children}
      </CostCellPopoverView>

      {entry.conflictState !== null ? (
        <QuickCostConflictDialog
          orgId={orgId}
          storeId={storeId}
          entry={entry}
          mode="SINGLE"
          originVariantId={variantId}
          onVatRequired={handleVatRequired}
          onCloseAutoFocus={handleDialogCloseAutoFocus}
        />
      ) : null}

      <TodayImpactConfirm
        gate={entry.clearGate}
        title={tClearConfirm('title')}
        confirmLabel={tClearConfirm('confirm')}
        onCloseAutoFocus={handleDialogCloseAutoFocus}
      />
    </>
  );
}

/** The attached row in edit mode, and what is edited: the profile's amount or the link's quantity. */
interface RowEdit {
  profileId: string;
  field: 'amount' | 'quantity';
}

/**
 * The cost panel anchored to a cost cell, for a single variant. It renders no
 * quick-cost conflict dialog and no clear confirmation: the owner of `entry`
 * does (the row cell, or the standalone `CostCellPopover`).
 *
 * Composition (top → bottom):
 *   Title row (the product label, or the generic title)
 *   Purchase cost: the quick amount form, then the attached purchase cost profiles
 *   Extra expenses: the attached profiles of every other type, or an empty line
 *   Total unit cost, and the sum of the expenses charged once per order when there are any
 *     (the backend totals, a skeleton while anything may change them)
 *   Optional quantity of the next purchase cost profile, picked or created
 *   Flat search input with the store's profiles in two groups
 *   Footer: a new purchase cost profile, a new extra expense
 * When the variant's costs cannot be read, one neutral line replaces the two
 * sections and the total, so a failed read never reads as "no cost".
 *
 * The purchase form sits right under the title so it stays in view when the
 * soft keyboard opens, and the panel scrolls inside the viewport height Radix
 * leaves it. A 409 from the form closes the panel (the owner's conflict dialog
 * replaces it); Clear closes it at once and the owner's confirmation asks. Turning
 * the quick amount into a profile closes it too: a dialog of this view, outside
 * the panel, asks for the name.
 *
 * A detach that would leave today's orders without any cost asks first: the
 * impact dialog replaces the popover (rendered outside PopoverContent). A
 * detach made at once hands the focus to the next row's remove button (the
 * previous row's when it was last, the search box when none is left); a failed
 * one hands it back to the restored row.
 *
 * The pencil of an attached row edits the profile's amount in place, one row
 * at a time, with a note on how many of today's orders the save recalculates.
 * Enter or Save commits; Escape or Cancel leaves edit mode without a request.
 * When another product also uses the profile the save asks first, through
 * the same kind of impact dialog (other sizes of this product never ask).
 *
 * An attached purchase cost row also says how many units of the profile this product contains;
 * that line is a button that edits the quantity in place, under the same rules. A quantity
 * reaches this product only, so its save never asks. It goes through the update-only quantity
 * route: when another session removed the link meanwhile, the refetch takes the row away
 * instead of linking the profile again. Extra expenses and the quick amount have no quantity.
 *
 * The quantity field above the picker belongs to the next purchase cost profile, picked from the
 * list or created from the footer: empty, a new link gets 1. An extra expense is linked without
 * a quantity and leaves the field as it is. A text that is not a quantity disables the list and
 * the new purchase cost profile button, so it can never end up as a link with 1.
 *
 * The search uses `Command` (cmdk) inline so the input and option list
 * live in the same layer as the panel. Borders between sections come
 * from the panel's own divider rule, not from the CommandInput's wrapper
 * (which is stripped to avoid the "input floating inside panel" look).
 * The typed text is searched on the server (debounced); cmdk does not
 * filter. Until the list for the typed text lands, the previous rows stay
 * visible but cannot be picked.
 *
 * Lives in the `costs` feature — a costs-domain primitive consumed
 * cross-feature (products cost cell, live-performance missing-cost). The
 * `products.costCell.popover` i18n namespace is retained for copy continuity.
 */
export function CostCellPopoverView({
  orgId,
  storeId,
  variantId,
  onChanged,
  children,
  entry,
  open: openProp,
  onOpenChange,
  title,
  purchaseDraft = null,
  triggerRef: triggerRefProp,
}: CostCellPopoverViewProps): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  const tCommon = useTranslations('common');
  const tDetachConfirm = useTranslations('costs.detachConfirm');
  const tEditConfirm = useTranslations('costs.editConfirm');
  const titleId = React.useId();
  const [uncontrolledOpen, setUncontrolledOpen] = React.useState(false);
  const open = openProp ?? uncontrolledOpen;
  const [createOpen, setCreateOpen] = React.useState(false);
  // The type the create dialog presets; kept after it closes so the closing
  // dialog never flashes its role choice.
  const [createType, setCreateType] = React.useState<CostProfileType>(CostProfileType.COGS);
  // The quantity a purchase cost profile created in that dialog is linked with. Taken when the
  // dialog opens, since the popover closes with it and empties its field; undefined means 1.
  const [createQuantity, setCreateQuantity] = React.useState<number | undefined>(undefined);
  // The quick amount the convert dialog names; kept after it closes so the closing dialog
  // keeps its text. Null until the first convert: a table renders this view once per row, so
  // the dialog mounts only when it is needed.
  const [convertQuickAmount, setConvertQuickAmount] = React.useState<QuickAmount | null>(null);
  const [convertOpen, setConvertOpen] = React.useState(false);
  // The attached row in edit mode (its amount or its quantity); one row at a time.
  const [editing, setEditing] = React.useState<RowEdit | null>(null);
  const editingProfileId = editing?.profileId ?? null;
  // The editor that closed: the button that opened it takes the focus once it is back and
  // enabled. The editor held the focus, and its removal would drop it on the body. Cleared
  // once handed over.
  const [focusEditOf, setFocusEditOf] = React.useState<RowEdit | null>(null);
  // The row whose remove button takes the focus once it is enabled: the next row after a
  // removal made at once (the removed row held the focus), or the restored row after a failed
  // one. Cleared once handed over.
  const [focusRemoveOf, setFocusRemoveOf] = React.useState<string | null>(null);
  // The popover's trigger: a confirm this panel opened closes with the popover already shut.
  // The owner's ref when it passes one (its own dialogs return the focus there too).
  const ownTriggerRef = React.useRef<HTMLButtonElement | null>(null);
  const triggerRef = triggerRefProp ?? ownTriggerRef;
  // Bumped when the picker attaches a purchase cost profile: the attach removes
  // the quick amount, so the purchase form remounts empty instead of keeping the
  // old amount beside the "comes from the profile" hint. Back to 0 on close.
  const [purchaseAttachCount, setPurchaseAttachCount] = React.useState(0);
  // Bumped when such an attach fails: the hook puts the quick amount back in the cache, so
  // the form remounts once more and reads it (also after a close and reopen while it ran).
  const [purchaseAttachFailures, setPurchaseAttachFailures] = React.useState(0);
  // The picker's search text. Controlled so an attach clears it: the attached profile leaves
  // the list at once, and a search left behind would filter what remains to "no results".
  const [pickerSearch, setPickerSearch] = React.useState('');
  // The quantity the next purchase cost profile (picked or created) is linked with, as typed;
  // empty means 1.
  const [pickerQuantityText, setPickerQuantityText] = React.useState('');
  // The picker's search box: a retry takes the focus there, since the retry button leaves the
  // DOM with the error row and the non-modal popover would drop the focus on the body.
  const pickerInputRef = React.useRef<HTMLInputElement | null>(null);

  const debouncedPickerSearch = useDebouncedValue(pickerSearch, SEARCH_DEBOUNCE_MS);

  const attachedQuery = useVariantCostProfiles(open ? { orgId, variantId } : null);
  const allProfilesQuery = useCostProfiles(
    open ? { orgId, storeId, filters: { archived: 'false', q: debouncedPickerSearch } } : null,
  );
  // The listed rows do not answer the typed text yet: they stay on screen but cannot be
  // picked, since cmdk highlights the first row after every keystroke and a fast Enter would
  // attach a profile that does not match what was typed.
  const searchSettling =
    pickerSearch.trim() !== debouncedPickerSearch.trim() || allProfilesQuery.isPlaceholderData;
  const pickerState = searchSettling ? 'loading' : pickerStateOf(allProfilesQuery);

  const pickerQuantity = parseLinkQuantity(pickerQuantityText);
  // An empty field is the quantity 1 and never refused; anything else must be a quantity, or a
  // pick would link a pack product with 1.
  const pickerQuantityRefused = pickerQuantityText.trim() !== '' && pickerQuantity === null;
  // No listed row can be picked, neither by a click nor by Enter.
  const pickerLocked = searchSettling || pickerQuantityRefused;

  const attachMutation = useAttachCostProfiles({ onSuccess: onChanged });
  const detachMutation = useDetachCostProfiles({ onSuccess: onChanged });
  const detachGate = useTodayImpactGate({ orgId, storeId });
  const detachGateBusy = detachGate.isChecking || detachGate.pending !== null;
  // The amount edit lives here, not in the row editor: the editor unmounts
  // when the popover closes, and its dialog must outlive the popover.
  const updateMutation = useUpdateCostProfile();
  const editGate = useTodayImpactGate({ orgId, storeId });
  const editGateBusy = editGate.isChecking || editGate.pending !== null;
  // The preview failed, so whether another product shares the cost is unknown.
  const editImpactUnknown = editGate.pending?.preview.status === 'failed';
  const editBusy = editGateBusy || updateMutation.isPending;
  const quantityMutation = useSetCostLinkQuantity({ onSuccess: onChanged });
  // One check, dialog or write at a time: a detach, an amount save and a quantity save never
  // stack, and no second detach is previewed while the first one is written.
  const rowActionsBusy =
    detachGateBusy || detachMutation.isPending || editBusy || quantityMutation.isPending;
  // The listed rows may already show a change whose total the cache does not
  // hold yet: the total waits for the refetch instead of showing the old one.
  const totalPending =
    attachedQuery.isFetching ||
    attachMutation.isPending ||
    detachMutation.isPending ||
    updateMutation.isPending ||
    quantityMutation.isPending ||
    entry.isBusy;

  const attached = attachedQuery.data;
  // A failed refetch leaves both totals unknown: the rows may already carry an amount saved
  // since (the update patches them), so a cached total is not shown.
  const knownTotals = attachedQuery.isRefetchError ? undefined : attached;
  // A read that failed with nothing cached is not "no cost": the sections and the total give
  // way to one neutral line (the global toast has fired). A failed refetch keeps the cache.
  const attachedReadFailed = attachedQuery.isError && attached === undefined;
  // The purchase form reads its seed once per mount. An opening over a stale cache entry
  // refetches, and the form waits for that read to settle, so it never seeds an amount that
  // another session already changed. Once shown it stays mounted until the popover closes:
  // the refetch after the seller's own save must not reset the field.
  const [purchaseFormShown, setPurchaseFormShown] = React.useState(false);
  const purchaseSeedSettled = attached !== undefined && !attachedQuery.isFetching;
  if (open && purchaseSeedSettled && !purchaseFormShown) setPurchaseFormShown(true);
  if (!open && purchaseFormShown) setPurchaseFormShown(false);
  // A closed panel hands no focus over: a save that answers after the popover closed (or any
  // close, the owner's included) must not pull the focus to a row at the next opening.
  if (!open && focusEditOf !== null) setFocusEditOf(null);
  if (!open && focusRemoveOf !== null) setFocusRemoveOf(null);
  // Every opening starts with an empty search and no quantity, whichever way the popover was
  // closed.
  if (!open && pickerSearch !== '') setPickerSearch('');
  if (!open && pickerQuantityText !== '') setPickerQuantityText('');
  const quickAmount = attached?.quickAmount ?? null;
  const attachedProfiles = attached?.data ?? [];
  const purchaseProfiles = attachedProfiles.filter(isPurchaseProfile);
  const extraProfiles = attachedProfiles.filter((profile) => !isPurchaseProfile(profile));
  // An editor whose row left the list (another session removed the link) goes with it: left
  // behind, it would swallow the next Escape and reopen if the profile were attached again.
  const [editorsLost, setEditorsLost] = React.useState(0);
  if (
    editingProfileId !== null &&
    attached !== undefined &&
    !attachedProfiles.some((profile) => profile.id === editingProfileId)
  ) {
    setEditing(null);
    setEditorsLost((count) => count + 1);
  }
  // Such an editor may have held the focus, and no row button is left to take it: the search box
  // does, so the focus stays inside the panel. A focus the seller moved on stays where it went.
  React.useEffect(() => {
    if (editorsLost > 0) focusIfLost(pickerInputRef.current);
  }, [editorsLost]);
  // A hand-over whose row left the list or opened its editor (which has no remove button) is
  // dropped, so that button cannot take the focus later in the same opening.
  if (
    focusRemoveOf !== null &&
    attached !== undefined &&
    (focusRemoveOf === editingProfileId ||
      !attachedProfiles.some((profile) => profile.id === focusRemoveOf))
  ) {
    setFocusRemoveOf(null);
  }
  const attachedIds = React.useMemo(
    () => new Set((attached?.data ?? []).map((p) => p.id)),
    [attached],
  );

  const availableProfiles = React.useMemo(() => {
    const all = allProfilesQuery.data?.data ?? [];
    return all.filter((p) => !attachedIds.has(p.id));
  }, [allProfilesQuery.data, attachedIds]);
  const availablePurchase = availableProfiles.filter(isPurchaseProfile);
  const availableExtras = availableProfiles.filter((profile) => !isPurchaseProfile(profile));
  // The highlighted option (its profile id). Controlled so the first row of a settled search
  // is highlighted: cmdk highlights the first row only when the search text changes or a row
  // mounts, and while the search settles every row is disabled, so a row that was already
  // listed would stay unhighlighted and Enter would pick nothing.
  const [activePickerOption, setActivePickerOption] = React.useState('');
  // A closed picker forgets it, so the next opening highlights its first row again.
  if (!open && activePickerOption !== '') setActivePickerOption('');
  const [pickerWasSettling, setPickerWasSettling] = React.useState(false);
  if (pickerWasSettling !== searchSettling) {
    setPickerWasSettling(searchSettling);
    if (!searchSettling) {
      setActivePickerOption(availablePurchase[0]?.id ?? availableExtras[0]?.id ?? '');
    }
  }

  function setOpen(next: boolean): void {
    // Every opening starts on the lists, whichever way the popover was closed.
    if (!next) {
      setEditing(null);
      setPurchaseAttachCount(0);
    }
    if (openProp === undefined) setUncontrolledOpen(next);
    onOpenChange?.(next);
  }

  function handleAttach(profile: CostProfile) {
    // Both the click and the Enter path land here; the popover stays open for the next attach.
    // The picked row is taken as it was listed: once the search is cleared the list that held
    // it is gone, so it is never looked up afterwards.
    setPickerSearch('');
    const typedQuantity = pickerQuantityText;
    const purchase = isPurchaseProfile(profile);
    if (purchase) {
      // The quantity belongs to this purchase cost profile only: left behind, it would go to the
      // next one too. An extra expense does not use it, so it stays for the profile it is for.
      setPickerQuantityText('');
      setPurchaseAttachCount((count) => count + 1);
    }
    attachMutation.mutate(
      {
        orgId,
        profileIds: [profile.id],
        variantIds: [variantId],
        // The server refuses a quantity for an extra expense.
        ...(purchase && pickerQuantity !== null ? { quantity: pickerQuantity } : {}),
        optimisticProfiles: [profile],
      },
      {
        // Runs after the hook restored the cache: the bump is undone (never below the 0 a
        // close set) and the form remounts to read the quick amount again. The typed quantity
        // comes back, unless another one was typed since: a second try with an empty field
        // would link the product with 1.
        onError: () => {
          if (!purchase) return;
          setPickerQuantityText((current) => (current === '' ? typedQuantity : current));
          setPurchaseAttachCount((count) => Math.max(0, count - 1));
          setPurchaseAttachFailures((failures) => failures + 1);
        },
      },
    );
  }

  async function handleDetach(profile: CostProfile, removeButton: HTMLElement): Promise<void> {
    if (rowActionsBusy) return;
    const profileIds = [profile.id];
    const variantIds = [variantId];
    // The row that takes the focus once this one leaves, in the order the panel lists them.
    // Only rows with a remove button count: the row in edit mode shows its editor.
    const neighbourId = pickNeighbourId(
      [...purchaseProfiles, ...extraProfiles]
        .map((p) => p.id)
        .filter((id) => id !== editingProfileId),
      profile.id,
    );
    let result: TodayImpactRunResult;
    try {
      result = await detachGate.run({
        change: { kind: 'COST_DETACH', profileIds, variantIds },
        policy: 'WHEN_UNCALCULABLE',
        action: async () => {
          await detachMutation.mutateAsync({ orgId, profileIds, variantIds });
        },
      });
    } catch {
      // A detach run at once failed and onError restored the attached list. The
      // global MutationCache onError toasts most failures but silences a
      // VALIDATION_ERROR, so that one shows no message here; this detach sends
      // one server-issued profile id and one variant id, so the API has no field
      // to refuse in practice. The restored row's remove button takes the focus
      // back once it is enabled.
      setFocusRemoveOf(profile.id);
      return;
    }
    // Dropped while checking (the popover closed): no dialog opened and nothing
    // was detached, so a popover reopened meanwhile is left open.
    if (result === 'DROPPED') return;
    // The impact dialog replaces the popover, as the create bridge does.
    if (result === 'ASKED') {
      setOpen(false);
      return;
    }
    // The removed row held the focus: the next row's remove button takes it once enabled, or
    // the search box when no row is left. Both stay inside the panel, since a focus outside
    // the non-modal popover would close it.
    if (neighbourId !== null) {
      setFocusRemoveOf(neighbourId);
      return;
    }
    // The removed row may still be on screen, its disabled button keeping the focus: a focus
    // there is one the seller did not move either.
    if (document.activeElement === removeButton) {
      focusFirst(pickerInputRef.current);
      return;
    }
    focusIfLost(pickerInputRef.current);
  }

  // Drops an amount save whose preview is still loading (no dialog yet). The
  // dropped run resolves DROPPED, so handleSaveAmount leaves the popover alone.
  function dropCheckingSave() {
    if (!editGate.isChecking || editGate.pending !== null) return;
    editGate.cancel();
  }

  // Drops a detach whose preview is still loading (no dialog yet), like a save.
  function dropCheckingDetach() {
    if (!detachGate.isChecking || detachGate.pending !== null) return;
    detachGate.cancel();
  }

  function handleOpenChange(next: boolean) {
    // Every open starts on the list, whichever way the popover was closed.
    if (next) setEditing(null);
    // Closing while an amount save or a detach is still being checked drops it.
    // Once its dialog is up the popover is already closed. A quick-cost clear
    // is never dropped here: its confirmation lives at the owner.
    if (!next) {
      dropCheckingSave();
      dropCheckingDetach();
    }
    setOpen(next);
  }

  function leaveEditMode() {
    // Leaving while an amount save is still being checked drops it as well.
    dropCheckingSave();
    // Escape, Cancel and an unchanged Enter all leave from the editor's own controls.
    setFocusEditOf(editing);
    setEditing(null);
  }

  // Stable, so the ref of the button an editor hands the focus to runs again only when the
  // hand-over or the busy state changes, not on every render of the panel.
  const clearFocusEdit = React.useCallback((): void => setFocusEditOf(null), []);
  // Stable for the same reason, for a row's remove-button ref.
  const clearFocusRemove = React.useCallback((): void => setFocusRemoveOf(null), []);

  function startEditing(edit: RowEdit) {
    setFocusEditOf(null);
    setEditing(edit);
  }

  /**
   * A confirm or dialog this panel opened (a detach, an amount save that reaches another
   * product, a new profile, a quick amount turned into one) has closed. The popover shut when
   * it opened and the dialog has no trigger of its own, so Radix would leave the focus on the
   * body: the popover's trigger takes it. A focus that already moved on stays where it went.
   */
  function handleConfirmCloseAutoFocus(event: Event): void {
    returnFocusOnClose(event, triggerRef.current);
  }

  function openCreateDialog(type: CostProfileType) {
    // Through handleOpenChange: a save or detach still being checked is
    // dropped, as on any other close.
    handleOpenChange(false);
    setCreateType(type);
    // The server refuses a quantity for an extra expense.
    setCreateQuantity(isPurchaseProfile({ type }) ? (pickerQuantity ?? undefined) : undefined);
    setCreateOpen(true);
  }

  function handleClearQuick() {
    // The owner's confirmation replaces the popover at once.
    handleOpenChange(false);
    void entry.clear();
  }

  function handleConvertQuick(amount: QuickAmount) {
    // The dialog replaces the popover, as the create dialog does.
    handleOpenChange(false);
    setConvertQuickAmount(amount);
    setConvertOpen(true);
  }

  async function handleSaveAmount(profile: CostProfile, amountGross: string): Promise<void> {
    if (rowActionsBusy) return;
    // Only the amount is sent: the PATCH keeps every omitted field, and the
    // cached VAT rate could undo a VAT change made elsewhere since the popover loaded.
    const body = { amountGross };
    let result: TodayImpactRunResult;
    try {
      result = await editGate.run({
        change: { kind: 'COST_PROFILE_EDIT', profileId: profile.id, originVariantId: variantId },
        policy: 'WHEN_SHARED',
        action: async () => {
          await updateMutation.mutateAsync({ orgId, profileId: profile.id, body });
          onChanged?.();
        },
      });
    } catch {
      // A save run at once failed; the editor stays open for another try. The global
      // MutationCache onError toasts most failures but silences a VALIDATION_ERROR, so an
      // amount the API refuses as invalid shows no message here.
      return;
    }
    // Dropped while checking (Escape, Cancel, the popover closed): no dialog
    // opened and nothing was saved, so the popover is left as the seller left it.
    if (result === 'DROPPED') return;
    // The impact dialog replaces the popover, as the create bridge does.
    if (result === 'ASKED') {
      setOpen(false);
      return;
    }
    // The row's edit button takes the focus only if it is still lost: a seller who moved on
    // while the save ran keeps the focus where it went.
    setFocusEditOf({ profileId: profile.id, field: 'amount' });
    setEditing(null);
  }

  async function handleSaveQuantity(profileId: string, quantity: number): Promise<void> {
    if (rowActionsBusy) return;
    try {
      await quantityMutation.mutateAsync({ orgId, variantId, profileId, quantity });
    } catch {
      // The hook restored the row and the global toast has fired. The editor keeps the typed
      // quantity for another try; when the link is gone, the refetch takes the row and its
      // editor away and the search box takes the focus.
      return;
    }
    setFocusEditOf({ profileId, field: 'quantity' });
    setEditing(null);
  }

  function renderAttachedRow(profile: VariantCostProfile): React.ReactElement {
    if (editing?.profileId === profile.id && editing.field === 'quantity') {
      return (
        <CostLinkQuantityEditor
          key={profile.id}
          profile={profile}
          isPending={rowActionsBusy}
          onSave={(quantity) => void handleSaveQuantity(profile.id, quantity)}
          onCancel={leaveEditMode}
        />
      );
    }
    if (profile.id === editingProfileId) {
      return (
        <CostProfileAmountEditor
          key={profile.id}
          orgId={orgId}
          storeId={storeId}
          originVariantId={variantId}
          profile={profile}
          isPending={rowActionsBusy}
          onSave={(amountGross) => void handleSaveAmount(profile, amountGross)}
          onCancel={leaveEditMode}
        />
      );
    }
    const focusedEditor = focusEditOf?.profileId === profile.id ? focusEditOf.field : null;
    return (
      <AttachedProfileRow
        key={profile.id}
        profile={profile}
        secondLine={
          isPurchaseProfile(profile) ? (
            <LinkQuantityButton
              name={profile.name}
              quantity={profile.linkQuantity}
              onEdit={() => startEditing({ profileId: profile.id, field: 'quantity' })}
              disabled={rowActionsBusy}
              focus={focusedEditor === 'quantity'}
              onFocused={clearFocusEdit}
            />
          ) : (
            <PerOrderNote profile={profile} />
          )
        }
        onEdit={() => startEditing({ profileId: profile.id, field: 'amount' })}
        editLabel={t('editAmountLabel', { name: profile.name })}
        focusEdit={focusedEditor === 'amount'}
        onEditFocused={clearFocusEdit}
        onRemove={(removeButton) => void handleDetach(profile, removeButton)}
        removeLabel={t('removeLabel', { name: profile.name })}
        focusRemove={focusRemoveOf === profile.id}
        onRemoveFocused={clearFocusRemove}
        isPending={rowActionsBusy}
      />
    );
  }

  /**
   * The first focus of an opening. Radix gives it to the first field of the panel, which is the
   * purchase form. While that form still waits for its read and no row is listed, the first field
   * is the optional quantity: a profile name or an amount typed right after opening would land
   * there as a quantity, so the search box takes the focus instead.
   */
  function handleOpenAutoFocus(event: Event): void {
    if (purchaseFormShown || attachedProfiles.length > 0) return;
    if (focusFirst(pickerInputRef.current)) event.preventDefault();
  }

  return (
    <>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild ref={triggerRef}>
          {children}
        </PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={6}
          aria-labelledby={titleId}
          className={COST_POPOVER_CONTENT_CLASS}
          onOpenAutoFocus={handleOpenAutoFocus}
          onEscapeKeyDown={(event) => {
            // Escape in edit mode leaves edit mode; the popover stays open.
            if (editingProfileId === null) return;
            event.preventDefault();
            leaveEditMode();
          }}
        >
          <CostPopoverTitleRow
            title={title ?? t('title')}
            titleId={titleId}
            attachedCount={attachedProfiles.length}
          />

          {attachedReadFailed ? (
            <CostPopoverLoadError />
          ) : (
            <>
              {/* Purchase cost: the quick amount form, then the purchase cost profiles */}
              <CostPopoverSection heading={t('sections.purchase')} first>
                {!purchaseFormShown ? (
                  <Skeleton label={tCommon('loading')} className="h-10 w-full" />
                ) : null}
                {purchaseFormShown && attached !== undefined ? (
                  <QuickPurchaseForm
                    key={`${purchaseAttachCount}:${purchaseAttachFailures}`}
                    entry={entry}
                    quickAmount={quickAmount}
                    defaultQuickVatRate={attached.defaultQuickVatRate}
                    purchaseProfileCount={purchaseProfiles.length}
                    draft={purchaseDraft}
                    startEmpty={purchaseAttachCount > 0}
                    onConflict={() => handleOpenChange(false)}
                    onClear={handleClearQuick}
                    onConvert={quickAmount === null ? null : () => handleConvertQuick(quickAmount)}
                  />
                ) : null}
                {purchaseProfiles.length > 0 ? (
                  <CostLineList>{purchaseProfiles.map(renderAttachedRow)}</CostLineList>
                ) : null}
              </CostPopoverSection>

              {/* Extra expenses */}
              <CostPopoverSection heading={t('sections.extras')}>
                {attachedQuery.isPending ? (
                  <Skeleton className="h-8 w-4/5" />
                ) : extraProfiles.length === 0 ? (
                  <p className="text-muted-foreground text-xs">{t('extrasEmpty')}</p>
                ) : (
                  <CostLineList>{extraProfiles.map(renderAttachedRow)}</CostLineList>
                )}
              </CostPopoverSection>

              <CostTotalRow
                currentCostTry={knownTotals?.currentCostTry ?? null}
                perOrderCostTry={knownTotals?.perOrderCostTry ?? null}
                pending={totalPending}
              />
            </>
          )}

          {/* Outside the Command: its key handler would pick the highlighted profile on Enter. */}
          <div className="border-border px-md py-sm border-t">
            <CostLinkQuantityField
              label={t('pickerQuantity.label')}
              hint={t('pickerQuantity.hint')}
              error={
                pickerQuantityRefused
                  ? t('quantity.invalid', { max: MAX_COST_LINK_QUANTITY })
                  : null
              }
              value={pickerQuantityText}
              onChange={setPickerQuantityText}
            />
          </div>

          {/* Inline cmdk — flat input integrates with the panel via wrapperClassName override.
              The server answers the search, so cmdk's own filter is off. */}
          <Command
            className="border-border border-t"
            shouldFilter={false}
            value={activePickerOption}
            onValueChange={setActivePickerOption}
          >
            <CommandInput
              ref={pickerInputRef}
              value={pickerSearch}
              onValueChange={setPickerSearch}
              maxLength={COST_PROFILE_NAME_MAX_LENGTH}
              placeholder={t('searchPlaceholder')}
              className="text-sm"
              wrapperClassName="border-0 shadow-none rounded-none m-0 border-b border-border h-9 px-md"
            />
            {pickerState === 'error' ? (
              <CostProfilePickerLoadError
                onRetry={() => {
                  pickerInputRef.current?.focus();
                  void allProfilesQuery.refetch();
                }}
              />
            ) : null}
            <CommandList className="max-h-48">
              <CostProfilePickerStatus
                state={pickerState}
                emptyLabel={t('noResults')}
                hasRows={availableProfiles.length > 0}
              />
              {availablePurchase.length > 0 ? (
                <CommandGroup heading={t('pickerPurchaseGroup')} className="p-xs">
                  {availablePurchase.map((profile) => (
                    <CostPickerItem
                      key={profile.id}
                      profile={profile}
                      onSelect={() => handleAttach(profile)}
                      disabled={attachMutation.isPending || pickerLocked}
                    />
                  ))}
                </CommandGroup>
              ) : null}
              {availableExtras.length > 0 ? (
                <CommandGroup heading={t('pickerExtrasGroup')} className="p-xs">
                  {availableExtras.map((profile) => (
                    <CostPickerItem
                      key={profile.id}
                      profile={profile}
                      onSelect={() => handleAttach(profile)}
                      disabled={attachMutation.isPending || pickerLocked}
                    />
                  ))}
                </CommandGroup>
              ) : null}
            </CommandList>
            {allProfilesQuery.data?.meta.hasMore === true ? (
              <p className="text-muted-foreground px-md py-xs text-xs">{t('pickerMoreHint')}</p>
            ) : null}
          </Command>

          {/* Footer: a new profile for either section */}
          <div className="border-border p-xs gap-3xs flex flex-col border-t">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              leadingIcon={<PlusSignIcon />}
              className="text-primary w-full justify-start"
              // Like the list: a refused quantity is never dropped for a link with 1.
              disabled={pickerQuantityRefused}
              onClick={() => openCreateDialog(CostProfileType.COGS)}
            >
              {t('newPurchaseProfile')}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              leadingIcon={<PlusSignIcon />}
              className="text-primary w-full justify-start"
              onClick={() => openCreateDialog(CostProfileType.OTHER)}
            >
              {t('newExtraProfile')}
            </Button>
          </div>
        </PopoverContent>
      </Popover>

      <CostCellCreateBridge
        orgId={orgId}
        storeId={storeId}
        variantId={variantId}
        open={createOpen}
        onOpenChange={setCreateOpen}
        onChanged={onChanged}
        presetType={createType}
        quantity={createQuantity}
        onCloseAutoFocus={handleConfirmCloseAutoFocus}
      />

      {convertQuickAmount !== null ? (
        <QuickCostConvertDialog
          orgId={orgId}
          variantId={variantId}
          quickAmount={convertQuickAmount}
          open={convertOpen}
          onOpenChange={setConvertOpen}
          onChanged={onChanged}
          onCloseAutoFocus={handleConfirmCloseAutoFocus}
        />
      ) : null}

      <TodayImpactConfirm
        gate={detachGate}
        title={tDetachConfirm('title')}
        confirmLabel={tDetachConfirm('confirm')}
        onCloseAutoFocus={handleConfirmCloseAutoFocus}
      />

      <TodayImpactConfirm
        gate={editGate}
        title={editImpactUnknown ? tEditConfirm('unknownTitle') : tEditConfirm('title')}
        description={
          editImpactUnknown ? tEditConfirm('unknownDescription') : tEditConfirm('description')
        }
        confirmLabel={tEditConfirm('confirm')}
        tone="default"
        onCloseAutoFocus={handleConfirmCloseAutoFocus}
      />
    </>
  );
}

// ─── Shared frame (this panel and the read-only CostBreakdownPopover) ────────

/**
 * Width and height of both cost panels: the width tokens of a dropdown panel, and a height
 * capped at the room Radix leaves under the trigger, so the panel scrolls inside the viewport
 * (also with the soft keyboard open).
 */
export const COST_POPOVER_CONTENT_CLASS =
  'w-dropdown-popover max-w-popover-available max-h-popover-available-height overflow-y-auto p-0';

interface CostPopoverTitleRowProps {
  title: string;
  /** The heading's id: the panel's `aria-labelledby`, so the dialog is named by its title. */
  titleId: string;
  /** Listed profiles; the quick amount's own profile is not among them. */
  attachedCount: number;
}

/** The panel title (the product label) and how many profiles are attached. */
export function CostPopoverTitleRow({
  title,
  titleId,
  attachedCount,
}: CostPopoverTitleRowProps): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  return (
    <div className="px-md pt-sm pb-2xs gap-sm flex items-baseline justify-between">
      <h3 id={titleId} className="text-foreground min-w-0 truncate text-sm font-semibold">
        {title}
      </h3>
      {attachedCount > 0 ? (
        <span className="text-muted-foreground text-2xs shrink-0 tabular-nums">
          {t('attachedCount', { count: attachedCount })}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Shown in place of the sections and the total when the variant's costs could not be read:
 * one neutral line, so a failed read never reads as "no cost" (the global toast has fired).
 */
export function CostPopoverLoadError(): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  return <p className="px-md pt-xs pb-sm text-muted-foreground text-xs">{t('loadError')}</p>;
}

interface CostPopoverSectionProps {
  heading: string;
  /** The first section sits right under the title; every later one opens with a divider. */
  first?: boolean;
  children: React.ReactNode;
}

/** A named region of the panel (purchase cost, extra expenses). */
export function CostPopoverSection({
  heading,
  first = false,
  children,
}: CostPopoverSectionProps): React.ReactElement {
  const headingId = React.useId();
  return (
    <section
      aria-labelledby={headingId}
      className={cn(
        'px-md gap-xs flex flex-col',
        first ? 'pt-xs pb-sm' : 'border-border py-sm border-t',
      )}
    >
      <h4 id={headingId} className="text-muted-foreground text-xs font-medium">
        {heading}
      </h4>
      {children}
    </section>
  );
}

/** The list of cost rows inside a section. */
export function CostLineList({ children }: { children: React.ReactNode }): React.ReactElement {
  // -mx-xs: the rows keep the padding of the earlier attached list.
  return <ul className="gap-3xs -mx-xs flex flex-col">{children}</ul>;
}

interface CostLineRowProps {
  /** Picks the type glyph: a profile's wire type, or COGS for the quick amount. */
  type: CostProfileType;
  name: string;
  /** VAT included, as the backend sends it. */
  amountGross: string;
  /** A muted second line under the name (the quick amount's VAT rate, a link's quantity). */
  detail?: string;
  /** The second line in the detail's place: the writer's quantity button or a `PerOrderNote`. */
  secondLine?: React.ReactNode;
  className?: string;
  /** The row's actions; the read-only breakdown passes none. */
  children?: React.ReactNode;
}

/**
 * The display part of one cost row: type glyph, name and amount. The writer panel adds its
 * edit and remove buttons as children; the read-only breakdown shows the row as it is.
 */
export function CostLineRow({
  type,
  name,
  amountGross,
  detail,
  secondLine,
  className,
  children,
}: CostLineRowProps): React.ReactElement {
  return (
    <li className={cn('gap-sm flex items-center rounded-sm px-2 py-1.5', className)}>
      <CostProfileTypeIconSquare type={type} />
      <span className="min-w-0 flex-1">
        <span className="text-foreground block truncate text-sm">{name}</span>
        {detail !== undefined ? (
          <span className="text-muted-foreground text-2xs block truncate">{detail}</span>
        ) : null}
        {secondLine}
      </span>
      <ProfileAmount amount={amountGross} className="text-foreground shrink-0 text-xs" />
      {children}
    </li>
  );
}

interface PerOrderNoteProps {
  profile: Pick<CostProfile, 'type' | 'chargeBasis'>;
}

/**
 * The second line of an expense charged once per order; nothing for any other profile. It is
 * the only text in a row that tells the two kinds of expense apart, so it wraps instead of
 * being cut.
 */
export function PerOrderNote({ profile }: PerOrderNoteProps): React.ReactElement | null {
  const t = useTranslations('costs.chargeBasis');
  if (!isPerOrderExpense(profile)) return null;
  return <span className="text-muted-foreground text-2xs block">{t(profile.chargeBasis)}</span>;
}

// ─── Total row ───────────────────────────────────────────────────────────────

interface CostTotalLineProps {
  label: string;
  /** As the backend sends it; null shows a dash. */
  amount: string | null;
  busy: boolean;
  className?: string;
}

/** One total: its label, which wraps, and the amount, which keeps its width. */
function CostTotalLine({ label, amount, busy, className }: CostTotalLineProps): React.ReactElement {
  const tCommon = useTranslations('common');
  return (
    <div
      role="group"
      aria-label={label}
      className={cn('gap-sm flex items-center justify-between', className)}
    >
      <span className="text-muted-foreground text-xs font-medium">{label}</span>
      {busy ? (
        <Skeleton label={tCommon('loading')} className="h-4 w-16 shrink-0" />
      ) : amount === null ? (
        <span className="text-muted-foreground shrink-0 text-sm">{EM_DASH}</span>
      ) : (
        <Currency value={amount} className="text-foreground shrink-0 text-sm font-semibold" />
      )}
    </div>
  );
}

interface CostTotalRowProps {
  /** The backend total of one unit; null when the variant has no active per-unit cost. */
  currentCostTry: string | null;
  /** The backend sum of the expenses charged once per order; null when there is none. */
  perOrderCostTry: string | null;
  /** True while the panel's own data or writes may already differ from the totals. */
  pending: boolean;
}

/**
 * The variant's total unit cost, exactly as the backend sums it. Expenses charged once per order
 * are not in it: when there are any, the label says so and a second line shows their sum. The two
 * are never added, since an order carries the second one once, whatever number of units it has.
 *
 * A skeleton, never a number, while anything in flight may change a total: the list above can
 * already show the change while the cached totals are still the old ones. An
 * attach made by another instance (the create bridge) counts too. Mounted only
 * inside the open panel, so the mutation count is never read on the server.
 */
export function CostTotalRow({
  currentCostTry,
  perOrderCostTry,
  pending,
}: CostTotalRowProps): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  const isMounted = useIsMounted();
  const attachesInFlight = useIsMutating({ mutationKey: COST_ATTACH_MUTATION_KEY });
  const busy = pending || (isMounted && attachesInFlight > 0);

  if (perOrderCostTry === null) {
    return (
      <CostTotalLine
        label={t('total')}
        amount={currentCostTry}
        busy={busy}
        className="border-border px-md py-sm border-t"
      />
    );
  }
  return (
    <div className="border-border px-md py-sm gap-2xs flex flex-col border-t">
      <CostTotalLine label={t('totalWithoutPerOrder')} amount={currentCostTry} busy={busy} />
      <CostTotalLine label={t('perOrderTotal')} amount={perOrderCostTry} busy={busy} />
    </div>
  );
}

// ─── Picker item ─────────────────────────────────────────────────────────────

interface CostPickerItemProps {
  profile: CostProfile;
  onSelect: () => void;
  disabled: boolean;
}

/** One profile of an attach picker (this panel's and the parent row's). */
export function CostPickerItem({
  profile,
  onSelect,
  disabled,
}: CostPickerItemProps): React.ReactElement {
  return (
    <CommandItem
      // cmdk does not filter here (the server searches), so the value only identifies the row.
      value={profile.id}
      onSelect={onSelect}
      className="gap-sm flex items-center"
      disabled={disabled}
    >
      <CostProfileTypeIconSquare type={profile.type} />
      <span className="min-w-0 flex-1">
        <span className="text-foreground block truncate text-sm">{profile.name}</span>
        <PerOrderNote profile={profile} />
      </span>
      <ProfileAmount
        amount={profile.amountGross}
        className="text-muted-foreground shrink-0 text-xs"
      />
    </CommandItem>
  );
}

// ─── Attached row ────────────────────────────────────────────────────────────

interface AttachedProfileRowProps {
  profile: CostProfile;
  /** Under the name: the quantity button of a purchase cost, the note of an extra expense. */
  secondLine: React.ReactNode;
  onEdit: () => void;
  editLabel: string;
  /**
   * The edit button takes the focus once it is enabled, if the focus is still lost (the
   * editor it replaced held it). `onEditFocused` runs when the hand-over is settled.
   */
  focusEdit?: boolean;
  onEditFocused?: () => void;
  /** Gets the pressed remove button. */
  onRemove: (removeButton: HTMLButtonElement) => void;
  removeLabel: string;
  /**
   * The remove button takes the focus once it is enabled, if the focus is still lost (the
   * removed row held it). `onRemoveFocused` runs when the hand-over is settled.
   */
  focusRemove?: boolean;
  onRemoveFocused?: () => void;
  isPending?: boolean;
}

// Shared shape of the row's icon buttons: 24px under a mouse, 44px under a finger.
const ROW_ICON_BUTTON_CLASS = cn(
  'text-muted-foreground/50 group-hover:text-muted-foreground',
  'duration-fast flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-sm transition-colors',
  'pointer-coarse:size-11',
  'disabled:cursor-not-allowed disabled:opacity-50',
  '[&_svg]:size-icon-xs',
);

/**
 * The ref of a button that takes the focus over while `wanted` holds, if the focus is still lost
 * (what held it left the panel). A disabled button cannot take the focus: while a write still
 * runs the hand-over waits, and the ref runs again once the button is enabled. `onSettled` runs
 * when the hand-over is settled, whether the button took the focus or the seller had moved on.
 */
function useFocusHandOverRef(
  wanted: boolean,
  disabled: boolean,
  onSettled: (() => void) | undefined,
): React.RefCallback<HTMLButtonElement> {
  return React.useCallback(
    (node: HTMLButtonElement | null): void => {
      if (node === null || !wanted || disabled) return;
      if (isFocusLost()) node.focus();
      onSettled?.();
    },
    [wanted, disabled, onSettled],
  );
}

interface LinkQuantityButtonProps {
  /** The profile's name, for the button's accessible name. */
  name: string;
  /** How many units of the profile this product contains. */
  quantity: number;
  onEdit: () => void;
  disabled: boolean;
  /** The button takes the focus once enabled, if the focus is still lost (its editor held it). */
  focus: boolean;
  onFocused: () => void;
}

/**
 * The quantity of an attached purchase cost row; pressing it opens the quantity editor in the
 * row's place. The shown text is short because the row names the profile; a screen reader hears
 * the profile and the current quantity in one name.
 *
 * It waits for every attach in flight, the create bridge's included: an attach shows its row at
 * once, and an edit sent before the server made the link would be refused as not found.
 */
function LinkQuantityButton({
  name,
  quantity,
  onEdit,
  disabled,
  focus,
  onFocused,
}: LinkQuantityButtonProps): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  const isMounted = useIsMounted();
  const attachesInFlight = useIsMutating({ mutationKey: COST_ATTACH_MUTATION_KEY });
  const waiting = disabled || (isMounted && attachesInFlight > 0);
  const buttonRef = useFocusHandOverRef(focus, waiting, onFocused);
  return (
    <button
      ref={buttonRef}
      type="button"
      onClick={onEdit}
      disabled={waiting}
      className={cn(
        'text-muted-foreground hover:text-foreground text-2xs duration-fast transition-colors',
        'relative flex max-w-full cursor-pointer items-center rounded-sm text-left',
        'underline decoration-dotted underline-offset-2',
        'pointer-coarse:min-h-11',
        'disabled:cursor-not-allowed disabled:opacity-50',
      )}
    >
      <span aria-hidden="true">{t('linkQuantity', { count: quantity })}</span>
      <span className="sr-only">{t('linkQuantityButtonLabel', { name, count: quantity })}</span>
    </button>
  );
}

/**
 * Dense attached-profile row: the shared display part, on its second line the quantity button of
 * a purchase cost or the note of a per-order expense, and the edit and remove icon buttons. The
 * icon buttons stay visible at low opacity so the affordances are discoverable; full opacity on
 * hover. The quantity button is never faded; the panel builds it, with its own disabled rule and
 * focus hand-over.
 */
function AttachedProfileRow({
  profile,
  secondLine,
  onEdit,
  editLabel,
  focusEdit = false,
  onEditFocused,
  onRemove,
  removeLabel,
  focusRemove = false,
  onRemoveFocused,
  isPending = false,
}: AttachedProfileRowProps): React.ReactElement {
  const editButtonRef = useFocusHandOverRef(focusEdit, isPending, onEditFocused);
  const removeButtonRef = useFocusHandOverRef(focusRemove, isPending, onRemoveFocused);
  return (
    <CostLineRow
      type={profile.type}
      name={profile.name}
      amountGross={profile.amountGross}
      secondLine={secondLine}
      className="group hover:bg-muted/60 duration-fast transition-colors"
    >
      <button
        ref={editButtonRef}
        type="button"
        aria-label={editLabel}
        onClick={onEdit}
        disabled={isPending}
        className={cn(ROW_ICON_BUTTON_CLASS, 'hover:text-foreground hover:bg-muted')}
      >
        <Edit01Icon />
      </button>
      <button
        ref={removeButtonRef}
        type="button"
        aria-label={removeLabel}
        onClick={(event) => onRemove(event.currentTarget)}
        disabled={isPending}
        className={cn(ROW_ICON_BUTTON_CLASS, 'hover:text-destructive hover:bg-destructive-surface')}
      >
        <Cancel01Icon />
      </button>
    </CostLineRow>
  );
}
