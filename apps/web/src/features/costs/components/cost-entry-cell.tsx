'use client';

import { useQueryClient, type QueryKey } from '@tanstack/react-query';
import Decimal from 'decimal.js';
import { Alert02Icon, MoreHorizontalIcon, PlusSignIcon, Tick02Icon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Currency } from '@/components/patterns/currency';
import { MoneyInput } from '@/components/patterns/money-input';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { CostBreakdownPopover } from '@/features/costs/components/cost-breakdown-popover';
import { CostCellPopoverView } from '@/features/costs/components/cost-cell-popover';
import { QuickCostConflictDialog } from '@/features/costs/components/quick-cost-conflict-dialog';
import type { QuickPurchaseDraft } from '@/features/costs/components/quick-purchase-form';
import {
  useQuickCostEntry,
  type QuickCostEntry,
  type QuickCostSubmitInput,
} from '@/features/costs/hooks/use-quick-cost-entry';
import {
  quickAmountRefusalMessage,
  quickAmountUnchanged,
  readAmountDraft,
  type AmountRefusal,
} from '@/features/costs/lib/quick-amount-draft';
import type { QuickCostFieldCode } from '@/features/costs/lib/quick-cost-error';
import type { QuickAmount } from '@/features/costs/types/cost-profile.types';
import { EM_DASH } from '@/lib/format-percent';
import { isFocusLost, returnFocusOnClose } from '@/lib/is-focus-lost';
import { cn } from '@/lib/utils';

export interface CostEntryCellProps {
  orgId: string;
  storeId: string;
  variantId: string;
  /**
   * Mapped by the caller from its backend status field ('NO_PURCHASE_COST' / 'missing'):
   * true when the variant has no purchase cost, even if an extra expense gives it a total.
   */
  isMissing: boolean;
  /** Backend total. The only number the cell ever shows as the cost. */
  currentCostTry: string | null;
  /** Backend count of active cost links; a quick amount is one hidden own profile among them. */
  profileCount: number;
  quickAmount: QuickAmount | null;
  /**
   * The host list query that carries this row's quick amount. While it fetches, a write
   * elsewhere on the page (the parent row, another row, the bulk dialog) may already have
   * changed what the row still shows, so an amount equal to it is sent anyway.
   */
  rowQueryKey: QueryKey;
  canWrite: boolean;
  /** Product name or barcode: popover title and aria labels. */
  productLabel: string;
  /** 'alert' = the outline warning button live performance uses for a missing row. Default 'quiet'. */
  missingTone?: 'quiet' | 'alert';
  /**
   * The column edge the cell aligns to; the count chip goes on the opposite side so the digits
   * always sit next to the details button. Default 'start'.
   */
  align?: 'start' | 'end';
  onChanged?: () => void;
}

/** What the amount button shows: the backend total, or the add-cost action in one of two tones. */
type AmountFace = 'COSTED' | 'MISSING_QUIET' | 'MISSING_ALERT';

const AMOUNT_BUTTON_VARIANT: Record<AmountFace, 'ghost' | 'outline'> = {
  COSTED: 'ghost',
  MISSING_QUIET: 'ghost',
  MISSING_ALERT: 'outline',
};

const AMOUNT_BUTTON_CLASS: Record<AmountFace, string> = {
  COSTED: 'h-7 px-xs text-sm font-normal tabular-nums pointer-coarse:h-11',
  MISSING_QUIET:
    'h-7 px-xs text-xs font-normal text-muted-foreground hover:text-primary pointer-coarse:h-11',
  MISSING_ALERT: 'gap-2xs shrink-0 pointer-coarse:h-11',
};

/** Why the in-cell field refuses the draft: the text itself, or a field issue the server named. */
type EntryError =
  | { kind: 'AMOUNT_REFUSED'; reason: AmountRefusal }
  | { kind: 'SERVER'; code: QuickCostFieldCode };

/**
 * One field compared with its own earlier value (same source, same format), so a string
 * compare is correct: it tells whether the row's quick amount moved since a save.
 */
function quickAmountKey(quickAmount: QuickAmount | null): string {
  return quickAmount === null ? 'none' : `${quickAmount.amountGross}|${quickAmount.vatRate}`;
}

function amountFaceOf(isMissing: boolean, missingTone: 'quiet' | 'alert'): AmountFace {
  if (!isMissing) return 'COSTED';
  return missingTone === 'alert' ? 'MISSING_ALERT' : 'MISSING_QUIET';
}

/**
 * The cost cell of a product row (products table, live performance): the backend total,
 * a direct purchase cost entry, and the cost popover behind a details button.
 *
 * The outer element is one span in every state, so a costed/missing flip or a list refetch
 * never remounts the popover, a dialog or a typed draft. A member who cannot write sees the
 * total as text with a details button that opens the read-only cost breakdown, or a muted
 * "no cost" line with no button (UX only; the backend refuses the write).
 *
 * Direct entry writes the purchase cost (the quick amount), never the total:
 * - The field is seeded with the quick amount, or empty when the row has none (also when its
 *   purchase cost comes from a profile; the server then answers with the conflict dialog).
 * - Enter or the confirm button commits; Escape discards; blur never commits and never drops a
 *   changed draft (iOS "Done" blurs, which is why the confirm button exists).
 * - The text is read with `readAmountDraft`: a dot followed by one or two digits is the decimal
 *   ("12.50"), three digits after a dot stay a thousands group ("1.250"), and a sign, a
 *   misplaced dot or an amount above the column ceiling is refused inline, never reinterpreted
 *   (an amount above the ceiling, such as a pasted barcode, says it is too large).
 * - The save sends no VAT rate, so the server applies the variant's default rate.
 * - An amount equal to the saved quick amount sends nothing.
 * - After a save the cell keeps showing what the backend last said, marked busy, until the
 *   row's quick amount changes: it never echoes the typed amount as the cost.
 * - A conflict keeps the typed amount: Cancel returns to the field; only a resolution ends the
 *   edit.
 *
 * The row owns one quick-cost controller. Its conflict dialog is mounted only while a conflict
 * is open, and the clear confirmation renders nothing until the clear asks.
 */
export function CostEntryCell(props: CostEntryCellProps): React.ReactElement {
  return (
    <span className="gap-3xs inline-flex items-center">
      {props.canWrite ? <WritableCostEntry {...props} /> : <ReadOnlyCost {...props} />}
    </span>
  );
}

function CostAmount({ currentCostTry }: { currentCostTry: string | null }): React.ReactElement {
  if (currentCostTry === null) return <span className="text-muted-foreground">{EM_DASH}</span>;
  return <Currency value={currentCostTry} className="text-sm tabular-nums" />;
}

interface ProfileCountChipProps {
  profileCount: number;
  quickAmount: QuickAmount | null;
}

/**
 * How many profiles the popover lists, shown when more than one: the quick amount's hidden
 * own profile (counted in profileCount) is left out, so the chip matches "{count} attached".
 * A screen reader hears the count with its noun, since the chip may precede the amount.
 */
function ProfileCountChip({
  profileCount,
  quickAmount,
}: ProfileCountChipProps): React.ReactElement | null {
  const t = useTranslations('products.costCell');
  const listedProfileCount = quickAmount === null ? profileCount : profileCount - 1;
  if (listedProfileCount <= 1) return null;
  return (
    <Badge
      tone="neutral"
      size="sm"
      radius="full"
      className="text-2xs px-1.5 font-medium tabular-nums"
    >
      <span aria-hidden>{listedProfileCount}</span>
      <span className="sr-only">{t('profileCount', { count: listedProfileCount })}</span>
    </Badge>
  );
}

interface CostDetailsButtonProps extends React.ComponentProps<typeof Button> {
  productLabel: string;
}

/**
 * Size of the icon buttons at the end of a cost cell. One copy: a read-only row keeps an empty
 * slot of this size, so its digits end on the same line as a row that has the button.
 */
export const COST_CELL_ICON_BUTTON_SIZE = 'size-7 min-w-7 pointer-coarse:size-11';

/**
 * The details button of both faces. It is a popover trigger (`asChild`), so the props and the
 * ref the trigger passes are spread onto the button.
 */
function CostDetailsButton({ productLabel, ...props }: CostDetailsButtonProps): React.ReactElement {
  const t = useTranslations('products.costCell');
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon-sm"
      aria-label={t('detailsAria', { product: productLabel })}
      className={cn('text-muted-foreground', COST_CELL_ICON_BUTTON_SIZE)}
      {...props}
    >
      <MoreHorizontalIcon />
    </Button>
  );
}

/**
 * The face of a member who cannot write: the total as plain text, the count chip, and the
 * details button that opens the read-only cost breakdown. A missing row is one muted "no
 * cost" line with no button.
 */
function ReadOnlyCost({
  orgId,
  variantId,
  isMissing,
  currentCostTry,
  profileCount,
  quickAmount,
  productLabel,
  align = 'start',
}: CostEntryCellProps): React.ReactElement {
  const t = useTranslations('products.costCell');
  if (isMissing) {
    return (
      <span className="text-muted-foreground text-xs whitespace-nowrap">
        {t('missingReadOnly')}
      </span>
    );
  }
  // On an end-aligned column the chip goes before the amount, so the digits meet the button.
  const chipFirst = align === 'end';
  const chip = <ProfileCountChip profileCount={profileCount} quickAmount={quickAmount} />;
  return (
    <>
      {chipFirst ? chip : null}
      <CostAmount currentCostTry={currentCostTry} />
      {chipFirst ? null : chip}
      <CostBreakdownPopover orgId={orgId} variantId={variantId} title={productLabel}>
        <CostDetailsButton productLabel={productLabel} />
      </CostBreakdownPopover>
    </>
  );
}

function WritableCostEntry({
  orgId,
  storeId,
  variantId,
  isMissing,
  currentCostTry,
  profileCount,
  quickAmount,
  rowQueryKey,
  productLabel,
  missingTone = 'quiet',
  align = 'start',
  onChanged,
}: CostEntryCellProps): React.ReactElement {
  const t = useTranslations('products.costCell');
  const tPopover = useTranslations('products.costCell.popover');
  const tErrors = useTranslations('costs.quickCost.errors');
  const tClearConfirm = useTranslations('costs.quickClearConfirm');
  const queryClient = useQueryClient();
  const errorId = React.useId();
  const entry = useQuickCostEntry({
    orgId,
    storeId,
    mode: 'SINGLE',
    variantIds: [variantId],
    onChanged,
  });

  const [editing, setEditing] = React.useState(false);
  // Set by the first change event of an edit session.
  const [dirty, setDirty] = React.useState(false);
  const [error, setError] = React.useState<EntryError | null>(null);
  const [popoverOpen, setPopoverOpen] = React.useState(false);
  // Seed of the popover's purchase form; dropped when the popover closes and after any
  // settled save from the popover, so a later save asks the conflict question again.
  const [purchaseDraft, setPurchaseDraft] = React.useState<QuickPurchaseDraft | null>(null);
  // The quick amount key a save started from; the cell is busy while the row still carries it.
  const [awaitingFromKey, setAwaitingFromKey] = React.useState<string | null>(null);
  // The quick amount key a write from this cell changed; while the row still carries it, the
  // unchanged-amount skip is off. Unlike awaitingFromKey, a new edit session keeps it.
  const [staleKey, setStaleKey] = React.useState<string | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const editRef = React.useRef<HTMLSpanElement | null>(null);
  // Written only in handlers: the next mounted amount button takes the focus.
  const focusAmountRef = React.useRef(false);
  // The mounted amount button, written by its ref callback; read in handlers only.
  const amountButtonNodeRef = React.useRef<HTMLButtonElement | null>(null);
  // The popover's trigger (the details button); read in handlers only.
  const popoverTriggerRef = React.useRef<HTMLButtonElement | null>(null);
  // Whether the open conflict came from the in-cell field (true) or from the popover (false).
  // Written when a save answers with a conflict, read when the conflict resolves: only a
  // conflict from the field ends the field's edit. Read in handlers only.
  const conflictFromFieldRef = React.useRef(false);

  const currentKey = quickAmountKey(quickAmount);
  // The first change of the row's key after a save is that save's answer and ends the busy
  // state for good: a later return to the same key (a clear or an attach from the popover)
  // must not bring it back. React's "store information from previous renders" pattern: a
  // guarded setState during render, no effect.
  if (awaitingFromKey !== null && awaitingFromKey !== currentKey) {
    setAwaitingFromKey(null);
  }
  if (staleKey !== null && staleKey !== currentKey) {
    setStaleKey(null);
  }
  // No save from this cell is still waiting for the list to refetch (see rowMatchesServer).
  const rowFresh = staleKey === null;
  const isAwaiting = awaitingFromKey !== null && awaitingFromKey === currentKey;
  const face = amountFaceOf(isMissing, missingTone);

  const amountButtonRef = React.useCallback((node: HTMLButtonElement | null): void => {
    amountButtonNodeRef.current = node;
    if (node === null || !focusAmountRef.current) return;
    focusAmountRef.current = false;
    node.focus();
  }, []);

  // The edit span's ref: it keeps editRef current and, when the field opens, scrolls the
  // cell's controls (the field, its confirm button and the details button) into view, since
  // on a phone they can open off-screen. Stable, so a re-render (a keystroke) never scrolls
  // again; 'nearest' leaves controls that are already visible where they are.
  const editSpanRef = React.useCallback((node: HTMLSpanElement | null): void => {
    editRef.current = node;
    node?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, []);

  // The popover saves through this entry: after any settled save the carried
  // answer is dropped, so a later save asks the conflict question again.
  const viewEntry: QuickCostEntry = {
    ...entry,
    submit: async (input, options) => {
      // The key of the render that saved, as in commit().
      const fromKey = currentKey;
      try {
        const result = await entry.submit(input, options);
        if (result.status === 'SAVED' && result.changedVariantCount > 0) setStaleKey(fromKey);
        if (result.status === 'CONFLICT') conflictFromFieldRef.current = false;
        return result;
      } finally {
        setPurchaseDraft(null);
      }
    },
  };

  // The conflict dialog resolves through this entry: a resolution of a conflict from the field
  // ends the cell's edit, with the focus on the amount button. Cancel and Escape only drop the
  // conflict, so the field keeps the typed amount. A conflict raised from the popover leaves the
  // cell as it is, also a field left open with an unsaved amount while the popover saved.
  const conflictEntry: QuickCostEntry = {
    ...entry,
    resolveWithOnlyTheseProducts: async () => {
      // The key of the render that resolved, as in commit().
      const fromKey = currentKey;
      const result = await entry.resolveWithOnlyTheseProducts();
      if (result.status === 'SAVED') {
        // Like every other save, the cell stays busy until the row's quick amount changes.
        if (result.changedVariantCount > 0) {
          setAwaitingFromKey(fromKey);
          setStaleKey(fromKey);
        }
        if (editing && conflictFromFieldRef.current) leaveEditingToAmount();
      }
      return result;
    },
    resolveWithProfileUpdate: async () => {
      const updated = await entry.resolveWithProfileUpdate();
      // No busy mark: the quick amount stays null after a profile update, so it would never clear.
      if (updated && editing && conflictFromFieldRef.current) leaveEditingToAmount();
      return updated;
    },
  };

  function startEditing(): void {
    setAwaitingFromKey(null);
    setDirty(false);
    setError(null);
    setEditing(true);
  }

  function leaveEditing(): void {
    setEditing(false);
    setDirty(false);
    setError(null);
  }

  /** Leaves edit mode and hands the focus to the amount button, so Tab moves to the next row. */
  function leaveEditingToAmount(): void {
    focusAmountRef.current = true;
    leaveEditing();
  }

  /**
   * True while the focus is still in this cell's field (or fell to the body). A focus the
   * seller moved on while a save ran (another row, another control) must not be pulled back.
   */
  function focusStayedInCell(): boolean {
    return isFocusLost() || (editRef.current?.contains(document.activeElement) ?? false);
  }

  /**
   * Whether the row's quick amount is what the server holds: no save from this cell waits for
   * the list, and the host list is not refetching (any quick-cost write on the page refetches
   * it). Read in handlers only, never during render.
   */
  function rowMatchesServer(): boolean {
    return rowFresh && queryClient.isFetching({ queryKey: rowQueryKey }) === 0;
  }

  /**
   * The conflict dialog closed; it has no trigger of its own, so Radix would leave the focus on
   * the body. After Cancel or Escape the cell is still editing and the field takes the focus
   * back, as it does after any close of a conflict the popover raised next to an open field.
   * After a resolution, or for a conflict raised from the popover, the amount button takes it.
   * A focus that already moved on (the popover a VAT answer opened) stays where it
   * went; taking it would dismiss that popover.
   */
  function handleConflictCloseAutoFocus(event: Event): void {
    // In edit mode the amount button is not mounted (Cancel or Escape, or any close of a
    // conflict a popover save raised next to a dirty field): the field takes the focus back.
    returnFocusOnClose(event, amountButtonNodeRef.current, inputRef.current);
  }

  /**
   * The clear confirmation closed. It replaced the popover and has no trigger of its own, so
   * Radix would leave the focus on the body: the popover's details button takes it. A focus
   * that already moved on stays where it went.
   */
  function handleClearConfirmCloseAutoFocus(event: Event): void {
    returnFocusOnClose(event, popoverTriggerRef.current);
  }

  function openPopoverWithDraft(draft: QuickPurchaseDraft): void {
    setPurchaseDraft(draft);
    setPopoverOpen(true);
  }

  async function commit(): Promise<void> {
    if (entry.isBusy) return;
    if (!dirty) {
      leaveEditingToAmount();
      return;
    }
    const draft = readAmountDraft(inputRef.current?.value ?? '');
    if (!draft.ok) {
      setError({ kind: 'AMOUNT_REFUSED', reason: draft.reason });
      return;
    }
    // The saved quick amount retyped ('150' or '150,00' for 150.00) changes nothing: nothing is
    // sent, as in the popover. Not while the row may still show an amount a save has changed
    // (the list has not refetched yet): the typed amount may undo that save. Other attached
    // profiles do not matter: a quick amount is the variant's only purchase source
    // (quickAmountUnchanged), so the skip never hides a purchase-profile conflict.
    if (quickAmountUnchanged(quickAmount, draft.amountGross) && rowMatchesServer()) {
      leaveEditingToAmount();
      return;
    }
    setError(null);
    // The key of the render that saved: the list may already have refetched by the time
    // the write answers, and then the cell must not turn busy.
    const fromKey = currentKey;
    // No VAT rate: the server applies the variant's default rate.
    const result = await entry.submit({ amountGross: draft.amountGross });
    switch (result.status) {
      case 'SAVED': {
        // Read before any state change, while the field is still mounted.
        const takeFocus = focusStayedInCell();
        if (result.changedVariantCount > 0) {
          setAwaitingFromKey(fromKey);
          setStaleKey(fromKey);
        }
        if (takeFocus) leaveEditingToAmount();
        else leaveEditing();
        return;
      }
      case 'CONFLICT':
        // The conflict dialog opens over the field and takes the focus. The field keeps the
        // typed amount: Cancel or Escape hand the focus back to it (handleConflictCloseAutoFocus);
        // a resolution ends the edit (conflictEntry).
        conflictFromFieldRef.current = true;
        return;
      case 'VAT_REQUIRED':
        leaveEditing();
        openPopoverWithDraft({
          amountGross: draft.amountGross,
          vatRequired: true,
          detachedProfileIds: result.detachedProfileIds,
        });
        return;
      case 'INVALID':
        setError({ kind: 'SERVER', code: result.code });
        return;
      case 'FAILED':
        // The global toast has fired; the field keeps the draft.
        return;
      default: {
        const _exhaustive: never = result;
        throw new Error(`Unhandled quick cost result: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      void commit();
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      if (entry.isBusy) return;
      leaveEditingToAmount();
    }
  }

  // Blur never commits. An untouched field leaves edit mode once the focus leaves the
  // field and its confirm button; a changed draft stays until Enter, confirm or Escape.
  function handleEditBlur(event: React.FocusEvent<HTMLSpanElement>): void {
    const next = event.relatedTarget;
    if (next instanceof Node && editRef.current?.contains(next)) return;
    if (dirty) return;
    leaveEditing();
  }

  function handlePopoverOpenChange(next: boolean): void {
    if (!next) setPurchaseDraft(null);
    setPopoverOpen(next);
  }

  function handleConflictVatRequired(
    input: QuickCostSubmitInput,
    detachedProfileIds: string[],
  ): void {
    // A field-raised conflict moves the typed amount into the popover's form, so the cell's
    // field (same accessible name) must not stay mounted next to it. A popover-raised one
    // leaves the field and its unsaved text alone, as every other popover save does.
    if (conflictFromFieldRef.current) leaveEditing();
    openPopoverWithDraft({ amountGross: input.amountGross, vatRequired: true, detachedProfileIds });
  }

  function errorMessage(value: EntryError): string {
    switch (value.kind) {
      case 'AMOUNT_REFUSED':
        return quickAmountRefusalMessage(value.reason, tPopover, tErrors);
      case 'SERVER':
        return tErrors(value.code);
      default: {
        const _exhaustive: never = value;
        throw new Error(`Unhandled cost entry error: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  // On an end-aligned column the chip goes before the amount, so the digits meet the button.
  const chipFirst = align === 'end';
  const chip = <ProfileCountChip profileCount={profileCount} quickAmount={quickAmount} />;

  return (
    <>
      {editing ? (
        <span ref={editSpanRef} onBlur={handleEditBlur} className="gap-3xs flex flex-col items-end">
          <span className="gap-3xs flex items-center">
            <MoneyInput
              ref={inputRef}
              autoFocus
              // The seed is selected, so typing replaces it instead of appending to it.
              onFocus={(event) => event.currentTarget.select()}
              size="sm"
              aria-label={t('purchaseInput')}
              placeholder={t('purchaseInput')}
              defaultValue={quickAmount === null ? null : new Decimal(quickAmount.amountGross)}
              fixedFraction
              onChange={() => {
                setDirty(true);
                setError(null);
              }}
              onKeyDown={handleKeyDown}
              readOnly={entry.isBusy}
              autoComplete="off"
              invalid={error !== null}
              aria-describedby={error !== null ? errorId : undefined}
              className="max-w-input-price pointer-coarse:h-11"
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('saveAria')}
              disabled={entry.isBusy}
              // Keeps the focus in the field, so a pointer save is not a blur first.
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => void commit()}
              className={cn('text-primary', COST_CELL_ICON_BUTTON_SIZE)}
            >
              <Tick02Icon />
            </Button>
          </span>
          {error !== null ? (
            <span
              id={errorId}
              role="alert"
              className="text-destructive text-2xs max-w-input-price text-right whitespace-normal"
            >
              {errorMessage(error)}
            </span>
          ) : null}
        </span>
      ) : (
        <>
          {chipFirst ? chip : null}
          <Button
            ref={amountButtonRef}
            type="button"
            variant={AMOUNT_BUTTON_VARIANT[face]}
            size="sm"
            // The add-cost face is named by its visible label first (WCAG 2.5.3, label in name).
            aria-label={
              face === 'COSTED'
                ? t('editAria', { product: productLabel })
                : t('addCostAria', { product: productLabel })
            }
            aria-busy={isAwaiting || undefined}
            onClick={startEditing}
            className={cn(AMOUNT_BUTTON_CLASS[face], isAwaiting && 'text-muted-foreground')}
          >
            {face === 'COSTED' ? <CostAmount currentCostTry={currentCostTry} /> : null}
            {face === 'MISSING_QUIET' ? <PlusSignIcon /> : null}
            {face === 'MISSING_ALERT' ? <Alert02Icon className="text-warning" /> : null}
            {face === 'COSTED' ? null : t('addCost')}
          </Button>
          {chipFirst ? null : chip}
        </>
      )}

      <CostCellPopoverView
        orgId={orgId}
        storeId={storeId}
        variantId={variantId}
        onChanged={onChanged}
        entry={viewEntry}
        open={popoverOpen}
        onOpenChange={handlePopoverOpenChange}
        title={productLabel}
        purchaseDraft={purchaseDraft}
        triggerRef={popoverTriggerRef}
      >
        <CostDetailsButton productLabel={productLabel} />
      </CostCellPopoverView>

      {entry.conflictState !== null ? (
        <QuickCostConflictDialog
          orgId={orgId}
          storeId={storeId}
          entry={conflictEntry}
          mode="SINGLE"
          originVariantId={variantId}
          onVatRequired={handleConflictVatRequired}
          onCloseAutoFocus={handleConflictCloseAutoFocus}
        />
      ) : null}

      <TodayImpactConfirm
        gate={entry.clearGate}
        title={tClearConfirm('title')}
        confirmLabel={tClearConfirm('confirm')}
        onCloseAutoFocus={handleClearConfirmCloseAutoFocus}
      />
    </>
  );
}
