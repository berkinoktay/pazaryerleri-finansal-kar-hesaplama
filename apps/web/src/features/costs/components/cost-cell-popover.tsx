'use client';

import Decimal from 'decimal.js';
import { Cancel01Icon, Edit01Icon, PlusSignIcon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { MoneyInput } from '@/components/patterns/money-input';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { TodayImpactNote } from '@/components/patterns/today-impact-note';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Skeleton } from '@/components/ui/skeleton';
import {
  CostProfileTypeIconSquare,
  ProfileAmount,
} from '@/features/costs/components/cost-profile-glyphs';
import { useAttachCostProfiles } from '@/features/costs/hooks/use-attach-cost-profiles';
import { useCostProfiles } from '@/features/costs/hooks/use-cost-profiles';
import { useDetachCostProfiles } from '@/features/costs/hooks/use-detach-cost-profiles';
import { useUpdateCostProfile } from '@/features/costs/hooks/use-update-cost-profile';
import { useVariantCostProfiles } from '@/features/costs/hooks/use-variant-cost-profiles';
import type { CostProfile } from '@/features/costs/types/cost-profile.types';
import { CostProfileType } from '@/features/costs/types/cost-profile.types';
import { useTodayImpactGate } from '@/lib/today-order-impact/use-today-impact-gate';
import { cn } from '@/lib/utils';

import { CostCellCreateBridge } from './cost-cell-create-bridge';

/** The amount scale: a cost amount has at most two fraction digits (kurus). */
const AMOUNT_MAX_FRACTION_DIGITS = 2;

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
   * Called after an attach, a detach, an amount edit or a create-and-attach
   * succeeds; never on error. Lets an outside caller (e.g. live performance)
   * refresh its own queries. Fires even if the popover unmounts before the
   * request settles.
   */
  onChanged?: () => void;
  children: React.ReactNode;
}

/**
 * Popover anchored to a cost cell. Attaches / detaches cost profiles for a
 * single variant and bridges to the create-profile dialog.
 *
 * Composition (top → bottom):
 *   Title row (name + attached count)
 *   Attached profile list (or inline empty message)
 *   Flat search input — no nested popup, no extra border
 *   Search results / "no match" message
 *   Footer: "+ Yeni profil oluştur"
 *
 * A detach that would leave today's orders without any cost asks first: the
 * impact dialog replaces the popover (rendered outside PopoverContent).
 *
 * The pencil of an attached row edits the profile's amount in place, one row
 * at a time, with a note on how many of today's orders the save recalculates.
 * Enter or Save commits; Escape or Cancel leaves edit mode without a request.
 * When another product also uses the profile the save asks first, through
 * the same kind of impact dialog (other sizes of this product never ask).
 *
 * The search uses `Command` (cmdk) inline so the input and option list
 * live in the same layer as the panel. Borders between sections come
 * from the panel's own divider rule, not from the CommandInput's wrapper
 * (which is stripped to avoid the "input floating inside panel" look).
 *
 * Lives in the `costs` feature — a costs-domain primitive consumed
 * cross-feature (products cost cell, live-performance missing-cost). The
 * `products.costCell.popover` i18n namespace is retained for copy continuity.
 */
export function CostCellPopover({
  orgId,
  storeId,
  variantId,
  onChanged,
  children,
}: CostCellPopoverProps): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  const tCommon = useTranslations('common');
  const tDetachConfirm = useTranslations('costs.detachConfirm');
  const tEditConfirm = useTranslations('costs.editConfirm');
  const [open, setOpen] = React.useState(false);
  const [createOpen, setCreateOpen] = React.useState(false);
  // The attached row whose amount is being edited; one row at a time.
  const [editingProfileId, setEditingProfileId] = React.useState<string | null>(null);

  const attachedQuery = useVariantCostProfiles(open ? { orgId, variantId } : null);
  const allProfilesQuery = useCostProfiles(
    open ? { orgId, storeId, filters: { archived: 'false' } } : null,
  );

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
  // One check, dialog or write at a time: a detach and an amount save never
  // stack, and no second detach is previewed while the first one is written.
  const rowActionsBusy = detachGateBusy || detachMutation.isPending || editBusy;
  // Id of the latest amount save; bumped when a save still being checked is dropped.
  const saveIdRef = React.useRef(0);
  // Id of the latest detach; bumped when a detach still being checked is dropped.
  const detachIdRef = React.useRef(0);

  const attachedProfiles = attachedQuery.data?.data ?? [];
  const attachedIds = React.useMemo(
    () => new Set(attachedProfiles.map((p) => p.id)),
    [attachedProfiles],
  );

  const availableProfiles = React.useMemo(() => {
    const all = allProfilesQuery.data?.data ?? [];
    return all.filter((p) => !attachedIds.has(p.id));
  }, [allProfilesQuery.data, attachedIds]);

  function handleAttach(profileId: string) {
    const profile = allProfilesQuery.data?.data.find((p) => p.id === profileId);
    attachMutation.mutate({
      orgId,
      profileIds: [profileId],
      variantIds: [variantId],
      ...(profile !== undefined ? { optimisticProfiles: [profile] } : {}),
    });
  }

  async function handleDetach(profile: CostProfile): Promise<void> {
    if (rowActionsBusy) return;
    detachIdRef.current += 1;
    const detachId = detachIdRef.current;
    const profileIds = [profile.id];
    const variantIds = [variantId];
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
        },
      });
    } catch {
      // A detach run at once failed: the global MutationCache onError has
      // already toasted it and onError restored the attached list.
      return;
    }
    // Dropped while checking (the popover closed): no dialog opened and nothing
    // was detached, so a popover reopened meanwhile is left open.
    if (detachIdRef.current !== detachId) return;
    // The impact dialog replaces the popover, as the create bridge does.
    if (!detachedAtOnce) setOpen(false);
  }

  // Drops an amount save whose preview is still loading (no dialog yet). The
  // bumped id tells handleSaveAmount that its run was dropped, not answered.
  function dropCheckingSave() {
    if (!editGate.isChecking || editGate.pending !== null) return;
    editGate.cancel();
    saveIdRef.current += 1;
  }

  // Drops a detach whose preview is still loading (no dialog yet), like a save.
  function dropCheckingDetach() {
    if (!detachGate.isChecking || detachGate.pending !== null) return;
    detachGate.cancel();
    detachIdRef.current += 1;
  }

  function handleOpenChange(next: boolean) {
    // Every open starts on the list, whichever way the popover was closed.
    if (next) setEditingProfileId(null);
    // Closing while an amount save or a detach is still being checked drops it.
    // Once its dialog is up the popover is already closed.
    if (!next) {
      dropCheckingSave();
      dropCheckingDetach();
    }
    setOpen(next);
  }

  function leaveEditMode() {
    // Leaving while the save is still being checked drops it as well.
    dropCheckingSave();
    setEditingProfileId(null);
  }

  async function handleSaveAmount(profile: CostProfile, amount: Decimal): Promise<void> {
    if (rowActionsBusy) return;
    saveIdRef.current += 1;
    const saveId = saveIdRef.current;
    // The API takes a dot decimal with at most two fraction digits. Only the
    // amount is sent: the PATCH keeps every omitted field, and the cached VAT
    // rate could undo a VAT change made elsewhere since the popover loaded.
    const body = { amountGross: amount.toFixed(AMOUNT_MAX_FRACTION_DIGITS) };
    // Set when the gate saves at once (no other product uses the profile).
    // Still false once `run` resolves means the gate opened its dialog instead.
    let savedAtOnce = false;
    try {
      await editGate.run({
        change: { kind: 'COST_PROFILE_EDIT', profileId: profile.id, originVariantId: variantId },
        policy: 'WHEN_SHARED',
        action: async () => {
          savedAtOnce = true;
          await updateMutation.mutateAsync({ orgId, profileId: profile.id, body });
          onChanged?.();
        },
      });
    } catch {
      // A save run at once failed: the global MutationCache onError has
      // already toasted it; the editor stays open for another try.
      return;
    }
    // Dropped while checking (Escape, Cancel, the popover closed): no dialog
    // opened and nothing was saved, so the popover is left as the seller left it.
    if (saveIdRef.current !== saveId) return;
    if (savedAtOnce) {
      setEditingProfileId(null);
      return;
    }
    // The impact dialog replaces the popover, as the create bridge does.
    setOpen(false);
  }

  const isInitialLoading = attachedQuery.isLoading;

  return (
    <>
      <Popover open={open} onOpenChange={handleOpenChange}>
        <PopoverTrigger asChild>{children}</PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={6}
          className="w-dropdown-popover max-w-popover-available p-0"
          onEscapeKeyDown={(event) => {
            // Escape in edit mode leaves edit mode; the popover stays open.
            if (editingProfileId === null) return;
            event.preventDefault();
            leaveEditMode();
          }}
        >
          {/* Title row */}
          <div className="px-md pt-sm pb-2xs flex items-baseline justify-between">
            <h3 className="text-foreground text-sm font-semibold">{t('title')}</h3>
            {attachedProfiles.length > 0 ? (
              <span className="text-muted-foreground text-2xs tabular-nums">
                {t('attachedCount', { count: attachedProfiles.length })}
              </span>
            ) : null}
          </div>

          {/* Attached profiles list / loading / empty */}
          {isInitialLoading ? (
            // px-xs/pb-xs matches the loaded <ul> container below, so the rows
            // don't shift horizontally when the data lands.
            <div className="px-xs pb-xs gap-3xs flex flex-col">
              <Skeleton className="h-8 w-full" />
              <Skeleton className="h-8 w-4/5" />
            </div>
          ) : attachedProfiles.length === 0 ? (
            <p className="px-md pb-sm text-muted-foreground text-xs">{t('emptyAttached')}</p>
          ) : (
            <ul className="px-xs pb-xs gap-3xs flex flex-col">
              {attachedProfiles.map((profile) =>
                profile.id === editingProfileId ? (
                  <AttachedProfileAmountEditor
                    key={profile.id}
                    orgId={orgId}
                    storeId={storeId}
                    variantId={variantId}
                    profile={profile}
                    isPending={rowActionsBusy}
                    onSave={(amount) => void handleSaveAmount(profile, amount)}
                    onCancel={leaveEditMode}
                  />
                ) : (
                  <AttachedProfileRow
                    key={profile.id}
                    profile={profile}
                    onEdit={() => setEditingProfileId(profile.id)}
                    editLabel={t('editAmountLabel', { name: profile.name })}
                    onRemove={() => void handleDetach(profile)}
                    removeLabel={t('removeLabel', { name: profile.name })}
                    isPending={rowActionsBusy}
                  />
                ),
              )}
            </ul>
          )}

          {/* Inline cmdk — flat input integrates with the panel via wrapperClassName override */}
          <Command className="border-border border-t">
            <CommandInput
              placeholder={t('searchPlaceholder')}
              className="text-sm"
              wrapperClassName="border-0 shadow-none rounded-none m-0 border-b border-border h-9 px-md"
            />
            <CommandList className="max-h-48">
              {allProfilesQuery.isLoading ? (
                // Loading is NOT an empty catalog: skeleton option rows keep
                // CommandEmpty ("no results") for genuinely empty responses.
                <div
                  role="status"
                  aria-busy
                  aria-label={tCommon('loading')}
                  className="p-xs gap-3xs flex flex-col"
                >
                  <Skeleton className="h-8 w-full" />
                  <Skeleton className="h-8 w-4/5" />
                  <Skeleton className="h-8 w-full" />
                </div>
              ) : (
                <CommandEmpty className="text-muted-foreground px-md py-sm text-xs">
                  {t('noResults')}
                </CommandEmpty>
              )}
              {availableProfiles.length > 0 ? (
                <CommandGroup className="p-xs">
                  {availableProfiles.map((profile) => (
                    <CommandItem
                      key={profile.id}
                      value={`${profile.name} ${profile.amountGross}`}
                      onSelect={() => handleAttach(profile.id)}
                      className="gap-sm flex items-center"
                      disabled={attachMutation.isPending}
                    >
                      <CostProfileTypeIconSquare type={profile.type as CostProfileType} />
                      <span className="text-foreground min-w-0 flex-1 truncate text-sm">
                        {profile.name}
                      </span>
                      <ProfileAmount
                        amount={profile.amountGross}
                        className="text-muted-foreground shrink-0 text-xs"
                      />
                    </CommandItem>
                  ))}
                </CommandGroup>
              ) : null}
            </CommandList>
          </Command>

          {/* Footer: create new */}
          <div className="border-border p-xs border-t">
            <button
              type="button"
              onClick={() => {
                // Through handleOpenChange: a save or detach still being
                // checked is dropped, as on any other close.
                handleOpenChange(false);
                setCreateOpen(true);
              }}
              className="text-primary hover:bg-primary/5 duration-fast gap-xs flex w-full items-center rounded-sm px-2 py-1.5 text-xs font-medium transition-colors"
            >
              <PlusSignIcon className="size-icon-xs" />
              {t('newProfile')}
            </button>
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
      />

      <TodayImpactConfirm
        gate={detachGate}
        title={tDetachConfirm('title')}
        confirmLabel={tDetachConfirm('confirm')}
      />

      <TodayImpactConfirm
        gate={editGate}
        title={editImpactUnknown ? tEditConfirm('unknownTitle') : tEditConfirm('title')}
        description={
          editImpactUnknown ? tEditConfirm('unknownDescription') : tEditConfirm('description')
        }
        confirmLabel={tEditConfirm('confirm')}
        tone="default"
      />
    </>
  );
}

// ─── Attached row ────────────────────────────────────────────────────────────

interface AttachedProfileRowProps {
  profile: CostProfile;
  onEdit: () => void;
  editLabel: string;
  onRemove: () => void;
  removeLabel: string;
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
 * Dense attached-profile row. The edit and remove buttons stay visible at low
 * opacity so the affordances are discoverable; full opacity on hover.
 * Amount snaps to the visible content edge via `ml-auto` rather than
 * stretching across the full panel width with `flex-1`.
 */
function AttachedProfileRow({
  profile,
  onEdit,
  editLabel,
  onRemove,
  removeLabel,
  isPending = false,
}: AttachedProfileRowProps): React.ReactElement {
  return (
    <li className="gap-sm group hover:bg-muted/60 duration-fast flex items-center rounded-sm px-2 py-1.5 transition-colors">
      <CostProfileTypeIconSquare type={profile.type as CostProfileType} />
      <span className="text-foreground min-w-0 flex-1 truncate text-sm">{profile.name}</span>
      <ProfileAmount amount={profile.amountGross} className="text-foreground shrink-0 text-xs" />
      <button
        type="button"
        aria-label={editLabel}
        onClick={onEdit}
        disabled={isPending}
        className={cn(ROW_ICON_BUTTON_CLASS, 'hover:text-foreground hover:bg-muted')}
      >
        <Edit01Icon />
      </button>
      <button
        type="button"
        aria-label={removeLabel}
        onClick={onRemove}
        disabled={isPending}
        className={cn(ROW_ICON_BUTTON_CLASS, 'hover:text-destructive hover:bg-destructive-surface')}
      >
        <Cancel01Icon />
      </button>
    </li>
  );
}

// ─── Attached row in edit mode ───────────────────────────────────────────────

interface AttachedProfileAmountEditorProps {
  orgId: string;
  storeId: string;
  /** The popover's variant: its product is never counted as another product. */
  variantId: string;
  profile: CostProfile;
  /** True while the save is checked, asks or is sent. */
  isPending: boolean;
  /** Called with a valid amount that differs from the saved one. */
  onSave: (amount: Decimal) => void;
  onCancel: () => void;
}

/**
 * The attached row in edit mode: the amount (VAT included), the note on how
 * many of today's orders the save recalculates, Save and Cancel. Stacked as a
 * column so it fits a 375 px panel. An empty or unparsable amount shows an
 * inline message; an unchanged amount leaves edit mode without a request.
 * Blur never commits.
 */
function AttachedProfileAmountEditor({
  orgId,
  storeId,
  variantId,
  profile,
  isPending,
  onSave,
  onCancel,
}: AttachedProfileAmountEditorProps): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  const inputId = React.useId();
  const errorId = React.useId();
  // Seeded with the saved amount: MoneyInput reports only keystrokes, so an
  // Enter without typing must read as unchanged, not as empty.
  const [amount, setAmount] = React.useState<Decimal | null>(
    () => new Decimal(profile.amountGross),
  );
  const [invalid, setInvalid] = React.useState(false);

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isPending) return;
    // More than two fraction digits is refused, not rounded: the seller sees the
    // amount that is saved.
    if (
      amount === null ||
      amount.isNegative() ||
      amount.decimalPlaces() > AMOUNT_MAX_FRACTION_DIGITS
    ) {
      setInvalid(true);
      return;
    }
    if (amount.eq(profile.amountGross)) {
      onCancel();
      return;
    }
    onSave(amount);
  }

  return (
    <li className="px-2 py-1.5">
      <form onSubmit={handleSubmit} noValidate className="gap-xs flex min-w-0 flex-col">
        <div className="gap-sm flex min-w-0 items-center">
          <CostProfileTypeIconSquare type={profile.type} />
          <span className="text-foreground min-w-0 flex-1 truncate text-sm">{profile.name}</span>
        </div>
        <label htmlFor={inputId} className="text-muted-foreground text-xs">
          {t('amountInputLabel')}
        </label>
        <MoneyInput
          id={inputId}
          defaultValue={new Decimal(profile.amountGross)}
          onChange={(next) => {
            setAmount(next);
            setInvalid(false);
          }}
          autoFocus
          autoComplete="off"
          invalid={invalid}
          aria-describedby={invalid ? errorId : undefined}
        />
        {invalid ? (
          <p id={errorId} className="text-destructive text-xs">
            {t('amountInvalid')}
          </p>
        ) : null}
        <TodayImpactNote
          orgId={orgId}
          storeId={storeId}
          change={{ kind: 'COST_PROFILE_EDIT', profileId: profile.id, originVariantId: variantId }}
        />
        <div className="gap-xs flex flex-wrap items-center justify-end">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {t('cancelEdit')}
          </Button>
          <Button type="submit" size="sm" disabled={isPending}>
            {t('saveAmount')}
          </Button>
        </div>
      </form>
    </li>
  );
}
