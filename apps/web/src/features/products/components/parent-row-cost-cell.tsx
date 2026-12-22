'use client';

import {
  COST_PROFILE_NAME_MAX_LENGTH,
  COST_WRITE_MAX_VARIANT_IDS,
  formatCurrency,
} from '@pazarsync/utils';
import { useQueryClient } from '@tanstack/react-query';
import Decimal from 'decimal.js';
import { MoreHorizontalIcon, PlusSignIcon, Tick02Icon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { Currency } from '@/components/patterns/currency';
import { MoneyInput } from '@/components/patterns/money-input';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from '@/components/ui/command';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  CostProfileTypeIconSquare,
  ProfileAmount,
} from '@/features/costs/components/cost-profile-glyphs';
import {
  COST_POPOVER_CONTENT_CLASS,
  CostPopoverSection,
} from '@/features/costs/components/cost-cell-popover';
import { COST_CELL_ICON_BUTTON_SIZE } from '@/features/costs/components/cost-entry-cell';
import {
  CostProfilePickerLoadError,
  CostProfilePickerStatus,
  pickerStateOf,
} from '@/features/costs/components/cost-profile-picker-status';
import { QuickCostConflictDialog } from '@/features/costs/components/quick-cost-conflict-dialog';
import { useAttachCostProfiles } from '@/features/costs/hooks/use-attach-cost-profiles';
import { useCostProfiles } from '@/features/costs/hooks/use-cost-profiles';
import {
  useQuickCostEntry,
  type QuickCostEntry,
  type QuickCostSubmitInput,
} from '@/features/costs/hooks/use-quick-cost-entry';
import {
  EACH_OWN_VAT,
  quickCostTargetIds,
  quickVatRateLabel,
  quickAmountRefusalMessage,
  quickVatRateOptions,
  readAmountDraft,
  readVatChoice,
  sameAmount,
  type AmountRefusal,
} from '@/features/costs/lib/quick-amount-draft';
import type { QuickCostFieldCode } from '@/features/costs/lib/quick-cost-error';
import type { CostProfile } from '@/features/costs/types/cost-profile.types';
import { isFocusLost, returnFocusOnClose } from '@/lib/is-focus-lost';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { SEARCH_DEBOUNCE_MS } from '@/lib/use-url-search-draft';
import { cn } from '@/lib/utils';

import type { ProductWithVariants, VariantSummary } from '../api/list-products.api';
import {
  parentQuickCostVariantIds,
  parentQuickSeedAmount,
  parentQuickWriteUnchanged,
  planParentQuickWrite,
} from '../lib/parent-quick-cost';
import { productKeys } from '../query-keys';

// ─── Aggregate helpers ─────────────────────────────────────────────────────

export interface CostAggregate {
  /** The lowest backend total among the costed variants, exactly as sent. */
  min: string;
  /** The highest backend total among the costed variants, exactly as sent. */
  max: string;
  /** Whether all costed variants share the same cost (compared by value). */
  isSame: boolean;
  /** Common value when isSame is true. */
  sameValue: string | null;
  /** Count of variants whose backend cost status is OK. */
  withProfiles: number;
}

/**
 * The parent row's cost summary from its variants' backend totals. The two ends of the
 * range are picked by value (`Decimal`) and returned exactly as the backend sent them: no
 * arithmetic, no float. Whether a variant counts as costed is read from its status field.
 */
export function computeCostAggregate(variants: readonly VariantSummary[]): CostAggregate | null {
  let min: string | null = null;
  let max: string | null = null;
  let withProfiles = 0;

  for (const v of variants) {
    if (v.costStatus !== 'OK') continue;
    withProfiles++;
    const cost = v.currentCostTry;
    if (cost === null) continue;
    if (min === null || new Decimal(cost).lt(min)) min = cost;
    if (max === null || new Decimal(cost).gt(max)) max = cost;
  }

  if (min === null || max === null) return null;

  const isSame = new Decimal(min).eq(max);
  return {
    min,
    max,
    isSame,
    sameValue: isSame ? min : null,
    withProfiles,
  };
}

// ─── Component ────────────────────────────────────────────────────────────────

export interface ParentRowCostCellProps {
  orgId: string;
  /** Active store — cost profiles are store-scoped (the product belongs to it). */
  storeId: string;
  product: ProductWithVariants;
  /** DATA_WRITE: the amount and details buttons. Without it the cost is text only. */
  canWrite: boolean;
}

/**
 * Cost cell for multi-variant parent rows in the products table.
 *
 * Display (the backend totals of the listed variants):
 *   - No costs anywhere → "+ add cost"
 *   - All same          → the amount alone
 *   - Range             → a variant-count chip + "₺120 – ₺180"
 *   - Some uncosted     → a missing chip ("3 variants missing") in place of the variant-count
 *                         chip, with the amount alone or the range; the backend counts them
 *
 * The column is end-aligned, so the chip sits before the amount and the digits end next to
 * the details button (a viewer gets a spacer of the button's size in its place).
 *
 * A member who can write gets two sibling buttons. The amount button opens a purchase
 * cost field that writes one quick amount to every variant the row lists (hidden,
 * delisted and archived variants are not written; owner decision, 2026-12-06). The
 * details button opens the parent popover: the same write with a VAT choice, and the
 * picker that attaches a profile to every listed variant. A member who cannot write
 * sees the display as text (UX only; the backend refuses the write).
 *
 * The outer element is one span in every state, so a list refetch never remounts the
 * popover, a dialog or a typed draft.
 */
export function ParentRowCostCell(props: ParentRowCostCellProps): React.ReactElement {
  return (
    <span className="gap-3xs inline-flex items-center">
      {props.canWrite ? (
        <WritableParentCost {...props} />
      ) : (
        <ReadOnlyParentCost product={props.product} />
      )}
    </span>
  );
}

// --- Display parts ---

function ParentCostAmount({ aggregate }: { aggregate: CostAggregate }): React.ReactElement {
  if (aggregate.isSame && aggregate.sameValue !== null) {
    return <Currency value={aggregate.sameValue} className="text-sm tabular-nums" />;
  }
  return (
    <span className="text-sm tabular-nums">
      <Currency value={aggregate.min} />
      {' – '}
      <Currency value={aggregate.max} />
    </span>
  );
}

/** A screen reader hears the count with its noun, since the chip precedes the amount. */
function VariantCountChip({ count }: { count: number }): React.ReactElement {
  const t = useTranslations('products.parentCostCell');
  return (
    <Badge
      tone="neutral"
      size="sm"
      radius="full"
      className="text-2xs px-1.5 font-medium tabular-nums"
    >
      <span aria-hidden>{count}</span>
      <span className="sr-only">{t('variantCount', { count })}</span>
    </Badge>
  );
}

/** How many listed variants still have no cost; the text names its count and noun. */
function MissingCostChip({
  count,
  id,
}: {
  count: number;
  id?: string | undefined;
}): React.ReactElement {
  const t = useTranslations('products.parentCostCell');
  return (
    <Badge
      id={id}
      tone="warning"
      size="sm"
      radius="full"
      className="text-2xs font-medium whitespace-nowrap tabular-nums"
    >
      {t('missingChip', { count })}
    </Badge>
  );
}

/** Whether a costed parent row shows the missing chip; the one place this is decided. */
function showsMissingCostChip(product: ProductWithVariants): boolean {
  return product.missingCostVariantCount > 0;
}

/**
 * The one chip before a costed amount. The missing count wins: a range with gaps would
 * otherwise read as fully costed. Without gaps, a range gets the variant count and one
 * shared amount gets no chip. The backend counts the missing variants, the web does not.
 */
function ParentCostChip({
  aggregate,
  product,
  missingChipId,
}: {
  aggregate: CostAggregate;
  product: ProductWithVariants;
  missingChipId?: string | undefined;
}): React.ReactElement | null {
  if (showsMissingCostChip(product)) {
    return <MissingCostChip id={missingChipId} count={product.missingCostVariantCount} />;
  }
  if (aggregate.isSame) return null;
  return <VariantCountChip count={product.variants.length} />;
}

function ReadOnlyParentCost({ product }: { product: ProductWithVariants }): React.ReactElement {
  const t = useTranslations('products.costCell');
  const variants = product.variants;
  const aggregate = React.useMemo(() => computeCostAggregate(variants), [variants]);
  if (aggregate === null) {
    return (
      <span className="text-muted-foreground text-xs whitespace-nowrap">
        {t('missingReadOnly')}
      </span>
    );
  }
  return (
    <>
      <ParentCostChip aggregate={aggregate} product={product} />
      <ParentCostAmount aggregate={aggregate} />
      {/* Stands in for the details button a viewer's variant rows keep, so the parent's digits
          end on the same line as theirs. */}
      <span aria-hidden className={cn('shrink-0', COST_CELL_ICON_BUTTON_SIZE)} />
    </>
  );
}

// --- Writable cell ---

/**
 * Why the in-cell field refuses the draft: the text itself, more listed variants than one
 * write accepts (refused before sending), or a field issue the server named.
 */
type EntryError =
  | { kind: 'AMOUNT_REFUSED'; reason: AmountRefusal }
  | { kind: 'TOO_MANY_VARIANTS' }
  | { kind: 'SERVER'; code: QuickCostFieldCode };

/** A parent-row write held until the seller confirms overwriting different quick amounts. */
interface PendingDifferConfirm {
  input: QuickCostSubmitInput;
  differingCount: number;
}

/**
 * What the parent popover's purchase form starts from when the cell opens it: the amount
 * typed in the row and why the form must ask for a VAT rate.
 */
interface ParentPurchaseDraft {
  amountGross: string;
  vatRequired: boolean;
  /** Non-null when the seller already chose "write to all": the next save sends detach true. */
  detachedProfileIds: string[] | null;
}

const AMOUNT_BUTTON_CLASS = {
  COSTED: 'h-7 px-xs text-sm font-normal tabular-nums pointer-coarse:h-11',
  MISSING:
    'h-7 px-xs text-xs font-normal text-muted-foreground hover:text-primary pointer-coarse:h-11',
} as const;

function WritableParentCost({
  orgId,
  storeId,
  product,
}: ParentRowCostCellProps): React.ReactElement {
  const t = useTranslations('products.costCell');
  const tPopover = useTranslations('products.costCell.popover');
  const tParent = useTranslations('products.parentCostCell');
  const tErrors = useTranslations('costs.quickCost.errors');
  const queryClient = useQueryClient();
  const errorId = React.useId();
  const missingChipId = React.useId();
  const popoverTitleId = React.useId();

  const variants = product.variants;
  // The listed variants: what the seller sees is exactly what is written.
  const { ids, overLimit } = React.useMemo(
    () => quickCostTargetIds(parentQuickCostVariantIds(product)),
    [product],
  );
  const originVariantId = ids[0];
  const entry = useQuickCostEntry({ orgId, storeId, mode: 'PRODUCT', variantIds: ids });

  const [editing, setEditing] = React.useState(false);
  // Set by the first change event of an edit session.
  const [dirty, setDirty] = React.useState(false);
  const [error, setError] = React.useState<EntryError | null>(null);
  const [differConfirm, setDifferConfirm] = React.useState<PendingDifferConfirm | null>(null);
  const [popoverOpen, setPopoverOpen] = React.useState(false);
  // Seed of the popover's purchase form; dropped when the popover closes and after any
  // settled save from the popover, so a later save asks the conflict question again.
  const [purchaseDraft, setPurchaseDraft] = React.useState<ParentPurchaseDraft | null>(null);
  // The variants a save started from; the cell is busy while the row still lists them.
  const [awaitingFrom, setAwaitingFrom] = React.useState<readonly VariantSummary[] | null>(null);
  // The variants a write from this cell changed; while the row still lists them, the
  // unchanged-amount skip is off. Unlike awaitingFrom, a new edit session keeps it.
  const [staleVariants, setStaleVariants] = React.useState<readonly VariantSummary[] | null>(null);
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const editRef = React.useRef<HTMLSpanElement | null>(null);
  // Written only in handlers: the next mounted amount button takes the focus.
  const focusAmountRef = React.useRef(false);
  // The mounted amount button, written by its ref callback; read in handlers only.
  const amountButtonNodeRef = React.useRef<HTMLButtonElement | null>(null);
  // Written only in the differ-confirm's handlers: the field takes the focus back.
  const focusFieldRef = React.useRef(false);
  // Whether the open conflict came from the in-cell field (true) or from the popover (false).
  // Written when a save answers with a conflict, read when the conflict resolves: only a
  // conflict from the field ends the field's edit. Read in handlers only.
  const conflictFromFieldRef = React.useRef(false);
  // The picker's search box: a retry takes the focus there, since the retry button leaves the
  // DOM with the error row and the non-modal popover would drop the focus on the body.
  const pickerInputRef = React.useRef<HTMLInputElement | null>(null);
  // The picker's search text, searched on the server once typing pauses.
  const [pickerSearch, setPickerSearch] = React.useState('');
  const debouncedPickerSearch = useDebouncedValue(pickerSearch, SEARCH_DEBOUNCE_MS);
  // Every opening starts with an empty search, whichever way the popover was closed.
  if (!popoverOpen && pickerSearch !== '') setPickerSearch('');

  // The differ-confirm has no trigger, so its close returns the focus nowhere: once it has
  // unmounted, the field it opened from takes the focus back (a DOM focus, nothing else).
  React.useEffect(() => {
    if (differConfirm !== null || !focusFieldRef.current) return;
    focusFieldRef.current = false;
    inputRef.current?.focus();
  }, [differConfirm]);

  // A refetched list hands the row new variants: that is the save's answer, and it ends
  // the busy state for good. A guarded setState during render, no effect.
  if (awaitingFrom !== null && awaitingFrom !== variants) {
    setAwaitingFrom(null);
  }
  if (staleVariants !== null && staleVariants !== variants) {
    setStaleVariants(null);
  }
  // No save from this cell is still waiting for the list to refetch (see rowMatchesServer).
  const rowFresh = staleVariants === null;
  const isAwaiting = awaitingFrom !== null && awaitingFrom === variants;

  const aggregate = React.useMemo(() => computeCostAggregate(variants), [variants]);
  const seedAmountGross = React.useMemo(() => parentQuickSeedAmount(variants), [variants]);

  const allProfilesQuery = useCostProfiles(
    popoverOpen
      ? { orgId, storeId, filters: { archived: 'false', q: debouncedPickerSearch } }
      : null,
  );
  // The listed rows do not answer the typed text yet: they stay on screen but cannot be
  // picked, since cmdk highlights the first row after every keystroke and a fast Enter would
  // attach a profile that does not match what was typed.
  const searchSettling =
    pickerSearch.trim() !== debouncedPickerSearch.trim() || allProfilesQuery.isPlaceholderData;
  const pickerState = searchSettling ? 'loading' : pickerStateOf(allProfilesQuery);
  const attachMutation = useAttachCostProfiles();
  const availableProfiles = allProfilesQuery.data?.data ?? [];
  // The highlighted option (its profile id). Controlled so the first row of a settled search
  // is highlighted: cmdk highlights the first row only when the search text changes or a row
  // mounts, and while the search settles every row is disabled, so a row that was already
  // listed would stay unhighlighted and Enter would pick nothing.
  const [activePickerOption, setActivePickerOption] = React.useState('');
  // A closed picker forgets it, so the next opening highlights its first row again.
  if (!popoverOpen && activePickerOption !== '') setActivePickerOption('');
  const [pickerWasSettling, setPickerWasSettling] = React.useState(false);
  if (pickerWasSettling !== searchSettling) {
    setPickerWasSettling(searchSettling);
    if (!searchSettling) setActivePickerOption(availableProfiles[0]?.id ?? '');
  }

  const amountButtonRef = React.useCallback((node: HTMLButtonElement | null): void => {
    amountButtonNodeRef.current = node;
    if (node === null || !focusAmountRef.current) return;
    focusAmountRef.current = false;
    node.focus();
  }, []);

  // The edit span's ref: it keeps editRef current and, when the field opens, scrolls the
  // cell's controls (the field, its confirm button and the details button) into view, since
  // on a phone they can open off-screen. Stable, so a re-render (a keystroke, the differ
  // confirm) never scrolls again; 'nearest' leaves controls that are already visible alone.
  const editSpanRef = React.useCallback((node: HTMLSpanElement | null): void => {
    editRef.current = node;
    node?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, []);

  // The popover saves through this entry: a save that changed something makes the cell
  // busy, and after any settled save the carried answer is dropped.
  const formEntry: QuickCostEntry = {
    ...entry,
    submit: async (input, options) => {
      const fromVariants = variants;
      try {
        const result = await entry.submit(input, options);
        if (result.status === 'SAVED' && result.changedVariantCount > 0) {
          setAwaitingFrom(fromVariants);
          setStaleVariants(fromVariants);
        }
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
      // The variants of the render that resolved, as in send().
      const fromVariants = variants;
      const result = await entry.resolveWithOnlyTheseProducts();
      if (result.status === 'SAVED') {
        // Like every other save, the cell stays busy until the row's variants change.
        if (result.changedVariantCount > 0) {
          setAwaitingFrom(fromVariants);
          setStaleVariants(fromVariants);
        }
        if (editing && conflictFromFieldRef.current) leaveEditingToAmount();
      }
      return result;
    },
    resolveWithProfileUpdate: async () => {
      const updated = await entry.resolveWithProfileUpdate();
      // No busy mark: the profile update is not a quick amount write.
      if (updated && editing && conflictFromFieldRef.current) leaveEditingToAmount();
      return updated;
    },
  };

  function startEditing(): void {
    setAwaitingFrom(null);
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

  /** True while the focus is still in this cell's field (or fell to the body). */
  function focusStayedInCell(): boolean {
    return isFocusLost() || (editRef.current?.contains(document.activeElement) ?? false);
  }

  /**
   * Whether the listed quick amounts are what the server holds: no save from this cell waits
   * for the list, and the products list is not refetching (any quick-cost write on the page,
   * such as a variant sub-row or the bulk dialog, refetches it). Read in handlers only.
   */
  function rowMatchesServer(): boolean {
    return (
      rowFresh && queryClient.isFetching({ queryKey: productKeys.lists(orgId, storeId) }) === 0
    );
  }

  /**
   * The conflict dialog closed; it has no trigger of its own, so Radix would leave the focus on
   * the body. After Cancel or Escape the cell is still editing and the field takes the focus
   * back, as it does after any close of a conflict the popover raised next to an open field.
   * After a resolution, or for a conflict raised from the popover, the amount button takes it.
   * A focus that already moved on (the popover a VAT answer opened) stays where it went.
   */
  function handleConflictCloseAutoFocus(event: Event): void {
    returnFocusOnClose(event, amountButtonNodeRef.current, inputRef.current);
  }

  function openPopoverWithDraft(draft: ParentPurchaseDraft): void {
    setPurchaseDraft(draft);
    setPopoverOpen(true);
  }

  async function commit(): Promise<void> {
    if (entry.isBusy || differConfirm !== null) return;
    if (!dirty) {
      leaveEditingToAmount();
      return;
    }
    const draft = readAmountDraft(inputRef.current?.value ?? '');
    if (!draft.ok) {
      setError({ kind: 'AMOUNT_REFUSED', reason: draft.reason });
      return;
    }
    if (overLimit) {
      setError({ kind: 'TOO_MANY_VARIANTS' });
      return;
    }
    // Every listed variant already holds the typed amount: nothing is sent. Not while the row
    // may still list quick amounts a save has changed (the list has not refetched). Other
    // attached profiles do not matter: a quick amount is the variant's only purchase source
    // (quickAmountUnchanged), so the skip never hides a purchase-profile conflict.
    if (parentQuickWriteUnchanged(variants, draft.amountGross) && rowMatchesServer()) {
      leaveEditingToAmount();
      return;
    }
    setError(null);
    // No VAT rate: every variant keeps its own default.
    const input: QuickCostSubmitInput = { amountGross: draft.amountGross };
    const plan = planParentQuickWrite(variants, draft.amountGross);
    if (plan.needsConfirm) {
      setDifferConfirm({ input, differingCount: plan.differingCount });
      return;
    }
    await send(input);
  }

  async function send(input: QuickCostSubmitInput): Promise<void> {
    // The variants of the render that saved: the list may already have refetched by the
    // time the write answers, and then the cell must not turn busy.
    const fromVariants = variants;
    const result = await entry.submit(input);
    switch (result.status) {
      case 'SAVED': {
        // Read before any state change, while the field is still mounted.
        const takeFocus = focusStayedInCell();
        if (result.changedVariantCount > 0) {
          setAwaitingFrom(fromVariants);
          setStaleVariants(fromVariants);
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
          amountGross: input.amountGross,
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

  function cancelDiffer(): void {
    focusFieldRef.current = true;
    setDifferConfirm(null);
  }

  function confirmDiffer(): void {
    if (differConfirm === null) return;
    const { input } = differConfirm;
    // The confirm closes first: the write's answer may open the conflict dialog.
    focusFieldRef.current = true;
    setDifferConfirm(null);
    void send(input);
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

  /**
   * Attaches the profile to the listed variants (deduped, as the quick write sends them).
   * Over the write cap it sends nothing: the popover closes and the cell shows the cap
   * message, the same one the quick amount write shows. The picked row is taken as it was
   * listed, never looked up again once the popover (and its search) is gone.
   */
  function handleAttachToAll(profile: CostProfile): void {
    if (overLimit) {
      handlePopoverOpenChange(false);
      setError({ kind: 'TOO_MANY_VARIANTS' });
      return;
    }
    attachMutation.mutate({
      orgId,
      profileIds: [profile.id],
      variantIds: ids,
      optimisticProfiles: [profile],
    });
    handlePopoverOpenChange(false);
  }

  function errorMessage(value: EntryError): string {
    switch (value.kind) {
      case 'AMOUNT_REFUSED':
        return quickAmountRefusalMessage(value.reason, tPopover, tErrors);
      case 'TOO_MANY_VARIANTS':
        return tParent('tooManyVariants', {
          count: ids.length,
          max: COST_WRITE_MAX_VARIANT_IDS,
        });
      case 'SERVER':
        return tErrors(value.code);
      default: {
        const _exhaustive: never = value;
        throw new Error(`Unhandled cost entry error: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  // Under the field while editing; under the amount button otherwise (a refused attach).
  const errorAlert =
    error === null ? null : (
      <span
        id={errorId}
        role="alert"
        className="text-destructive text-2xs max-w-input-price text-right whitespace-normal"
      >
        {errorMessage(error)}
      </span>
    );

  // A keyboard user on the amount hears the refusal and how many variants still lack a
  // cost. Only ids of mounted elements, so the reference never dangles.
  // `ParentCostChip` renders only for a costed row (`aggregate !== null`).
  const showsMissingChip = aggregate !== null && showsMissingCostChip(product);
  const amountDescribedBy =
    [error !== null ? errorId : null, showsMissingChip ? missingChipId : null]
      .filter(Boolean)
      .join(' ') || undefined;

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
              defaultValue={seedAmountGross === null ? null : new Decimal(seedAmountGross)}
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
          {errorAlert}
        </span>
      ) : (
        // Same column as the field: a refused profile attach shows its message here.
        <span className="gap-3xs flex flex-col items-end">
          <span className="gap-3xs flex items-center">
            {/* The column is end-aligned: the chip goes before the amount, so the digits meet
                the details button. */}
            {aggregate !== null ? (
              <ParentCostChip
                aggregate={aggregate}
                product={product}
                missingChipId={missingChipId}
              />
            ) : null}
            <Button
              // The field's save button sits at this place in the edit face; the key keeps
              // React from reusing this button as that one.
              key="amount"
              ref={amountButtonRef}
              type="button"
              variant="ghost"
              size="sm"
              // The add-cost face is named by its visible label first (WCAG 2.5.3, label in name).
              aria-label={
                aggregate === null
                  ? t('addCostAria', { product: product.title })
                  : t('editAria', { product: product.title })
              }
              aria-busy={isAwaiting || undefined}
              aria-describedby={amountDescribedBy}
              onClick={startEditing}
              className={cn(
                aggregate === null ? AMOUNT_BUTTON_CLASS.MISSING : AMOUNT_BUTTON_CLASS.COSTED,
                isAwaiting && 'text-muted-foreground',
              )}
            >
              {aggregate === null ? (
                <>
                  <PlusSignIcon />
                  {t('addCost')}
                </>
              ) : (
                <ParentCostAmount aggregate={aggregate} />
              )}
            </Button>
          </span>
          {errorAlert}
        </span>
      )}

      <Popover open={popoverOpen} onOpenChange={handlePopoverOpenChange}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={t('detailsAria', { product: product.title })}
            className={cn('text-muted-foreground', COST_CELL_ICON_BUTTON_SIZE)}
          >
            <MoreHorizontalIcon />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          align="start"
          sideOffset={6}
          aria-labelledby={popoverTitleId}
          className={COST_POPOVER_CONTENT_CLASS}
        >
          {/* Title bar with stats sub-line */}
          <div className="px-md pt-sm pb-2xs gap-3xs flex flex-col">
            <h3 id={popoverTitleId} className="text-foreground text-sm font-semibold">
              {tParent('popoverTitle')}
            </h3>
            <p className="text-muted-foreground text-xs">
              {tParent('coverage', {
                with: aggregate?.withProfiles ?? 0,
                total: variants.length,
              })}
            </p>
          </div>

          {/* One purchase cost for the listed variants */}
          <CostPopoverSection heading={tParent('purchaseTitle')} first>
            <ParentPurchaseForm
              entry={formEntry}
              variants={variants}
              targetCount={ids.length}
              overLimit={overLimit}
              seedAmountGross={seedAmountGross}
              rowMatchesServer={rowMatchesServer}
              draft={purchaseDraft}
              onConflict={() => handlePopoverOpenChange(false)}
            />
          </CostPopoverSection>

          {/* Inline cmdk: attach a profile to every listed variant. The server answers the
              search, so cmdk's own filter is off. */}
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
              placeholder={tParent('applyToAllSearch')}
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
            <CommandList className="max-h-56">
              <CostProfilePickerStatus
                state={pickerState}
                hasRows={availableProfiles.length > 0}
                emptyLabel={tParent('applyToAllEmpty')}
              />
              {availableProfiles.length > 0 ? (
                <CommandGroup className="p-xs">
                  {availableProfiles.map((profile) => (
                    <CommandItem
                      key={profile.id}
                      // cmdk does not filter here, so the value only identifies the row.
                      value={profile.id}
                      onSelect={() => handleAttachToAll(profile)}
                      className="gap-sm flex items-center"
                      disabled={attachMutation.isPending || searchSettling}
                    >
                      <CostProfileTypeIconSquare type={profile.type} />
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
            {allProfilesQuery.data?.meta.hasMore === true ? (
              <p className="text-muted-foreground px-md py-xs text-xs">
                {tPopover('pickerMoreHint')}
              </p>
            ) : null}
          </Command>
        </PopoverContent>
      </Popover>

      {differConfirm !== null ? (
        <DifferConfirmDialog
          pending={differConfirm}
          onCancel={cancelDiffer}
          onConfirm={confirmDiffer}
        />
      ) : null}

      {entry.conflictState !== null ? (
        <QuickCostConflictDialog
          orgId={orgId}
          storeId={storeId}
          entry={conflictEntry}
          mode="PRODUCT"
          {...(originVariantId === undefined ? {} : { originVariantId })}
          onVatRequired={handleConflictVatRequired}
          onCloseAutoFocus={handleConflictCloseAutoFocus}
        />
      ) : null}
    </>
  );
}

// --- Differ-confirm ---

interface DifferConfirmDialogProps {
  pending: PendingDifferConfirm;
  onCancel: () => void;
  onConfirm: () => void;
}

/**
 * Asks before one amount overwrites the listed variants' different quick amounts. Mounted
 * only while a write waits for the answer; Confirm closes it before the write is sent.
 * The owner moves the focus back once it has unmounted (it has no trigger to return to).
 */
function DifferConfirmDialog({
  pending,
  onCancel,
  onConfirm,
}: DifferConfirmDialogProps): React.ReactElement {
  const t = useTranslations('products.parentCostCell.differConfirm');
  // ConfirmDialog reports a close after its confirm handler too; that one is not a cancel.
  const confirmedRef = React.useRef(false);
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open && !confirmedRef.current) onCancel();
      }}
      tone="default"
      title={t('title')}
      description={t('description', {
        count: pending.differingCount,
        amount: formatCurrency(pending.input.amountGross),
      })}
      confirmLabel={t('confirm')}
      onConfirm={() => {
        confirmedRef.current = true;
        onConfirm();
      }}
    />
  );
}

// --- Popover purchase form ---

interface ParentPurchaseFormProps {
  entry: QuickCostEntry;
  variants: readonly VariantSummary[];
  /** The deduped count of the listed variants: what a save writes. */
  targetCount: number;
  /** The listed variants are more than one write accepts: the form refuses to send. */
  overLimit: boolean;
  /** The common quick amount of the listed variants; seeds the field when no draft is carried. */
  seedAmountGross: string | null;
  /**
   * Whether the listed quick amounts are what the server holds; called at submit time. False
   * while a save waits for the list to refetch: an amount equal to the listed one is then
   * sent anyway.
   */
  rowMatchesServer: () => boolean;
  /** Seed of this opening only; read once when the form mounts. */
  draft: ParentPurchaseDraft | null;
  /** The save answered with a purchase-profile conflict: the owner closes the popover. */
  onConflict: () => void;
}

/**
 * The parent popover's purchase cost form: one amount (VAT included) for every listed
 * variant, and a VAT choice whose first option keeps each variant's own rate.
 *
 * The amount is read from the field's own text (`readAmountDraft`). Enter submits; blur
 * never commits; nothing is sent while neither the amount nor the rate was touched, or when
 * every listed variant already holds the amount (and the rate, when one is picked). Over
 * different quick amounts the save asks the differ-confirm first, unless this opening
 * carries the amount the seller already confirmed in the row. A carried "write to all"
 * answer is sent with the first save only.
 *
 * Once the server could not find a rate for every variant (this opening's seed, or a save
 * of this form), "each variant's own rate" is no longer offered until the popover closes:
 * sending it again would be refused again and drop the carried answer.
 *
 * The seed is read once per mount; the popover content mounts the form once per opening.
 */
function ParentPurchaseForm({
  entry,
  variants,
  targetCount,
  overLimit,
  seedAmountGross,
  rowMatchesServer,
  draft,
  onConflict,
}: ParentPurchaseFormProps): React.ReactElement {
  const t = useTranslations('products.costCell');
  const tPopover = useTranslations('products.costCell.popover');
  const tVatRates = useTranslations('costs.vatRates');
  const tParent = useTranslations('products.parentCostCell');
  const tErrors = useTranslations('costs.quickCost.errors');
  const amountErrorId = React.useId();
  const vatErrorId = React.useId();
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const vatOptions = quickVatRateOptions(null);

  const [seedAmount] = React.useState<string | null>(() => draft?.amountGross ?? seedAmountGross);
  const [vatValue, setVatValue] = React.useState<string>(() =>
    draft?.vatRequired === true ? '' : EACH_OWN_VAT,
  );
  const [amountTouched, setAmountTouched] = React.useState(false);
  const [vatTouched, setVatTouched] = React.useState(false);
  const [amountRefusal, setAmountRefusal] = React.useState<AmountRefusal | null>(null);
  const [vatInvalid, setVatInvalid] = React.useState(() => draft?.vatRequired === true);
  // Never set back: only a closed popover (a new form) offers the choice again.
  const [eachOwnOffered, setEachOwnOffered] = React.useState(() => draft?.vatRequired !== true);
  const [tooManyVariants, setTooManyVariants] = React.useState(false);
  const [serverError, setServerError] = React.useState<QuickCostFieldCode | null>(null);
  const [carriedDetachIds, setCarriedDetachIds] = React.useState<string[] | null>(
    () => draft?.detachedProfileIds ?? null,
  );
  // The amount the seller already agreed to write over different quick amounts.
  const [confirmedAmount, setConfirmedAmount] = React.useState<string | null>(
    () => draft?.amountGross ?? null,
  );
  const [differConfirm, setDifferConfirm] = React.useState<PendingDifferConfirm | null>(null);
  // Written only in the differ-confirm's handlers: the amount field takes the focus back.
  const focusFieldRef = React.useRef(false);

  // The differ-confirm has no trigger, so its close returns the focus nowhere: once it has
  // unmounted, the amount field takes the focus back, inside the open popover.
  React.useEffect(() => {
    if (differConfirm !== null || !focusFieldRef.current) return;
    focusFieldRef.current = false;
    inputRef.current?.focus();
  }, [differConfirm]);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (entry.isBusy || differConfirm !== null) return;
    if (!amountTouched && !vatTouched) return;
    const amount = readAmountDraft(inputRef.current?.value ?? '');
    const vat = readVatChoice(vatValue, vatOptions);
    setAmountRefusal(amount.ok ? null : amount.reason);
    setVatInvalid(!vat.ok);
    if (!amount.ok || !vat.ok) return;
    if (overLimit) {
      setTooManyVariants(true);
      return;
    }
    // Every listed variant already holds the amount (and the picked rate): nothing is sent, as
    // in the row. Not while a save waits for the list, nor with a carried "write to all"
    // answer to send.
    if (
      carriedDetachIds === null &&
      parentQuickWriteUnchanged(variants, amount.amountGross, vat.vatRate) &&
      rowMatchesServer()
    ) {
      setAmountTouched(false);
      setVatTouched(false);
      return;
    }
    setServerError(null);
    const input: QuickCostSubmitInput =
      vat.vatRate === undefined
        ? { amountGross: amount.amountGross }
        : { amountGross: amount.amountGross, vatRate: vat.vatRate };
    const plan = planParentQuickWrite(variants, amount.amountGross);
    const confirmed = confirmedAmount !== null && sameAmount(confirmedAmount, amount.amountGross);
    if (plan.needsConfirm && !confirmed) {
      setDifferConfirm({ input, differingCount: plan.differingCount });
      return;
    }
    await send(input);
  }

  async function send(input: QuickCostSubmitInput): Promise<void> {
    const detachedProfileIds = carriedDetachIds;
    const result = await entry.submit(
      input,
      detachedProfileIds === null ? undefined : { detachedProfileIds },
    );
    // The carried answer covers one save, whatever it answered.
    setCarriedDetachIds(null);
    switch (result.status) {
      case 'SAVED':
        // Saved as shown: another Enter sends nothing until something changes.
        setAmountTouched(false);
        setVatTouched(false);
        return;
      case 'CONFLICT':
        onConflict();
        return;
      case 'VAT_REQUIRED':
        // "Each variant's own rate" did not find a rate for every variant: pick one.
        setVatValue('');
        setVatInvalid(true);
        setEachOwnOffered(false);
        return;
      case 'INVALID':
        setServerError(result.code);
        return;
      case 'FAILED':
        // The global toast has fired; the form keeps what was typed.
        return;
      default: {
        const _exhaustive: never = result;
        throw new Error(`Unhandled quick cost result: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  function confirmDiffer(): void {
    if (differConfirm === null) return;
    const { input } = differConfirm;
    setConfirmedAmount(input.amountGross);
    // The confirm closes first: the write's answer may close the popover for a conflict.
    focusFieldRef.current = true;
    setDifferConfirm(null);
    void send(input);
  }

  function cancelDiffer(): void {
    focusFieldRef.current = true;
    setDifferConfirm(null);
  }

  return (
    <>
      <form
        onSubmit={(event) => void handleSubmit(event)}
        noValidate
        className="gap-xs flex min-w-0 flex-col"
      >
        <div className="gap-xs grid grid-cols-2">
          <MoneyInput
            ref={inputRef}
            // The seed is selected, so typing replaces it instead of appending to it.
            onFocus={(event) => event.currentTarget.select()}
            aria-label={t('purchaseInput')}
            placeholder={t('purchaseInput')}
            defaultValue={seedAmount === null ? null : new Decimal(seedAmount)}
            fixedFraction
            onChange={() => {
              setAmountTouched(true);
              setAmountRefusal(null);
              setTooManyVariants(false);
              setServerError(null);
            }}
            readOnly={entry.isBusy}
            autoComplete="off"
            invalid={amountRefusal !== null}
            aria-describedby={amountRefusal !== null ? amountErrorId : undefined}
            className="min-w-0 pointer-coarse:h-11"
          />
          <Select
            value={vatValue}
            onValueChange={(next) => {
              setVatValue(next);
              setVatTouched(true);
              setVatInvalid(false);
              setTooManyVariants(false);
              setServerError(null);
            }}
            disabled={entry.isBusy}
          >
            <SelectTrigger
              aria-label={t('popover.vatLabel')}
              aria-required
              invalid={vatInvalid}
              aria-describedby={vatInvalid ? vatErrorId : undefined}
              className="min-w-0"
            >
              <SelectValue placeholder={t('popover.vatLabel')} />
            </SelectTrigger>
            <SelectContent>
              {eachOwnOffered ? (
                <SelectItem value={EACH_OWN_VAT}>{tParent('vatEachOwn')}</SelectItem>
              ) : null}
              {vatOptions.map((rate) => (
                <SelectItem key={rate} value={String(rate)}>
                  {quickVatRateLabel(rate, tVatRates, tPopover)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>

        {amountRefusal !== null ? (
          <p id={amountErrorId} role="alert" className="text-destructive text-xs">
            {quickAmountRefusalMessage(amountRefusal, tPopover, tErrors)}
          </p>
        ) : null}
        {vatInvalid ? (
          <p id={vatErrorId} role="alert" className="text-destructive text-xs">
            {tErrors('QUICK_COST_VAT_RATE_REQUIRED')}
          </p>
        ) : null}
        {tooManyVariants ? (
          <p role="alert" className="text-destructive text-xs">
            {tParent('tooManyVariants', {
              count: targetCount,
              max: COST_WRITE_MAX_VARIANT_IDS,
            })}
          </p>
        ) : null}
        {serverError !== null ? (
          <p role="alert" className="text-destructive text-xs">
            {tErrors(serverError)}
          </p>
        ) : null}

        <div className="gap-xs flex items-center justify-end">
          <Button type="submit" size="sm" loading={entry.isBusy}>
            {t('popover.saveAmount')}
          </Button>
        </div>
      </form>

      {/* Rendered inside the popover content, so the popover stays open behind it. */}
      {differConfirm !== null ? (
        <DifferConfirmDialog
          pending={differConfirm}
          onCancel={cancelDiffer}
          onConfirm={confirmDiffer}
        />
      ) : null}
    </>
  );
}
