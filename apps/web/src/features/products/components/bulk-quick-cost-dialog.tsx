'use client';

import { COST_WRITE_MAX_VARIANT_IDS } from '@pazarsync/utils';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { MoneyInput } from '@/components/patterns/money-input';
import { OfflineSendNote } from '@/components/patterns/offline-send-note';
import { TodayImpactNote } from '@/components/patterns/today-impact-note';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { QuickCostConflictDialog } from '@/features/costs/components/quick-cost-conflict-dialog';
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
  type AmountRefusal,
} from '@/features/costs/lib/quick-amount-draft';
import type { QuickCostFieldCode } from '@/features/costs/lib/quick-cost-error';
import { useIsOnline } from '@/lib/use-is-online';

import { announceBulkWrite } from '../lib/bulk-write-toast';

export interface BulkQuickCostDialogProps {
  orgId: string;
  storeId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * The selected rows' variant ids (parent rows already expanded); deduped here. Read when
   * the dialog opens: a later change reaches only the next opening.
   */
  variantIds: readonly string[];
  /** Runs after a successful write: the host closes the dialog and clears the selection. */
  onDone: () => void;
  /**
   * Passed to DialogContent. The dialog has no trigger, so its close would drop the focus on
   * the body: the host calls `event.preventDefault()` and focuses the control it opened from.
   */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Dialog launched from the bulk action bar's "write purchase cost" action: one
 * purchase cost (VAT included) for every selected product.
 *
 * The write controller lives here, in the always-mounted host, and the dialog
 * refuses to close while a write is in flight: a profile conflict or a VAT
 * refusal (both silent in the global toast) always finds its form. The form's
 * draft, the carried "write to all" answer and the today's-impact note live
 * inside DialogContent, which unmounts on close, so every opening starts empty
 * and asks the conflict question again.
 *
 * The title and the cap count the deduped targets; the toast counts what the
 * server changed. Above the write cap it says so and sends nothing (the 422
 * would be silent): no write, no preview.
 *
 * It counts, previews and writes the ids it opened with: a success clears the
 * host's selection while the dialog still plays its close animation, and the
 * closing dialog must not count zero products or preview an empty list.
 */
export function BulkQuickCostDialog({
  orgId,
  storeId,
  open,
  onOpenChange,
  variantIds,
  onDone,
  onCloseAutoFocus,
}: BulkQuickCostDialogProps): React.ReactElement {
  const t = useTranslations('products.bulkCost.quick');
  // Taken again at every opening only. A guarded setState during render, no effect.
  const [openedIds, setOpenedIds] = React.useState<readonly string[]>(variantIds);
  const [wasOpen, setWasOpen] = React.useState(open);
  if (open !== wasOpen) {
    setWasOpen(open);
    if (open) setOpenedIds(variantIds);
  }
  const { ids, overLimit } = quickCostTargetIds(openedIds);

  /**
   * Any successful write: the form's own submit, or "write to all" in the
   * conflict dialog. The toast counts what the server changed
   * (`changedVariantCount`), not the targets: targets that already had this
   * amount and VAT rate are not counted, and 0 has its own message. The dialog
   * closes either way.
   */
  function handleWritten(changedVariantCount: number): void {
    announceBulkWrite(changedVariantCount, {
      changed: t('success', { count: changedVariantCount }),
      unchanged: t('unchanged'),
    });
    onDone();
  }

  // BULK only sets: the dialog has no clear, and BULK never offers the profile
  // update, so `onSet` sees every write this controller makes.
  const entry = useQuickCostEntry({
    orgId,
    storeId,
    mode: 'BULK',
    variantIds: ids,
    onSet: handleWritten,
  });

  function handleOpenChange(next: boolean): void {
    if (!next && entry.isBusy) return;
    if (!next) entry.dismissConflict();
    onOpenChange(next);
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{t('title', { count: ids.length })}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>
        <BulkQuickCostForm
          orgId={orgId}
          storeId={storeId}
          entry={entry}
          ids={ids}
          overLimit={overLimit}
        />
      </DialogContent>
    </Dialog>
  );
}

// --- Form ---

interface BulkQuickCostFormProps {
  orgId: string;
  storeId: string;
  entry: QuickCostEntry;
  /** The deduped target ids: what is written, previewed and counted. */
  ids: string[];
  /** The targets are more than one write accepts: the form refuses to send. */
  overLimit: boolean;
}

/**
 * The amount is read from the field's own text (`readAmountDraft`): a dot
 * followed by one or two digits is the decimal ("12.50"), three digits after a
 * dot stay a thousands group ("1.250"), and a sign, a misplaced dot or an amount
 * above the column ceiling is refused with an inline message (a too-large amount
 * has its own), never reinterpreted. The VAT select starts on "each
 * product's own rate" (no rate is sent); when the server cannot find a rate for
 * every product, the select is emptied and marked, and the next submit sends the
 * picked rate. From then on "each product's own rate" is not offered until the
 * dialog closes: sending it again would be refused again and drop a carried
 * answer. A carried "write to all" answer is sent with the next submit only. After a
 * successful write the closing form sends nothing more.
 */
function BulkQuickCostForm({
  orgId,
  storeId,
  entry,
  ids,
  overLimit,
}: BulkQuickCostFormProps): React.ReactElement {
  const t = useTranslations('products.bulkCost.quick');
  const tCostCell = useTranslations('products.costCell');
  const tPopover = useTranslations('products.costCell.popover');
  const tVatRates = useTranslations('costs.vatRates');
  const tErrors = useTranslations('costs.quickCost.errors');
  const amountId = React.useId();
  const amountErrorId = React.useId();
  const vatId = React.useId();
  const vatErrorId = React.useId();
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const vatTriggerRef = React.useRef<HTMLButtonElement | null>(null);
  // Written only in the conflict dialog's VAT handler: its close hands the focus to the select.
  const focusVatRef = React.useRef(false);
  // Set by a successful write (this form's submit or "write to all"): the dialog is closing
  // while this form stays mounted, and must not send the same write again. Never set back:
  // the next opening mounts a new form. Written and read in handlers only.
  const doneRef = React.useRef(false);
  const vatOptions = quickVatRateOptions(null);
  // Offline the submit is disabled (the note says why); closing stays allowed.
  const isOnline = useIsOnline();

  const [vatValue, setVatValue] = React.useState<string>(EACH_OWN_VAT);
  const [amountRefusal, setAmountRefusal] = React.useState<AmountRefusal | null>(null);
  const [vatInvalid, setVatInvalid] = React.useState(false);
  // Never set back: only a closed dialog (a new form) offers the choice again.
  const [eachOwnOffered, setEachOwnOffered] = React.useState(true);
  const [serverError, setServerError] = React.useState<QuickCostFieldCode | null>(null);
  // The "write to all" answer the conflict dialog handed back with a VAT refusal.
  const [carriedDetachIds, setCarriedDetachIds] = React.useState<string[] | null>(null);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (doneRef.current || entry.isBusy || overLimit || !isOnline) return;
    const amount = readAmountDraft(inputRef.current?.value ?? '');
    const vat = readVatChoice(vatValue, vatOptions);
    setAmountRefusal(amount.ok ? null : amount.reason);
    setVatInvalid(!vat.ok);
    if (!amount.ok || !vat.ok) return;

    setServerError(null);
    const input: QuickCostSubmitInput =
      vat.vatRate === undefined
        ? { amountGross: amount.amountGross }
        : { amountGross: amount.amountGross, vatRate: vat.vatRate };
    const detachedProfileIds = carriedDetachIds;
    const result = await entry.submit(
      input,
      detachedProfileIds === null ? undefined : { detachedProfileIds },
    );
    // The carried answer covers one submit, whatever it answered.
    setCarriedDetachIds(null);
    switch (result.status) {
      case 'SAVED':
        // The host's write callback has toasted and started closing the dialog.
        doneRef.current = true;
        return;
      case 'CONFLICT':
        // The entry holds the conflict; its dialog opens over this one.
        return;
      case 'VAT_REQUIRED':
        markVatRequired();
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

  /** "Each product's own rate" did not find a rate for every product: pick one. */
  function markVatRequired(): void {
    setVatValue('');
    setVatInvalid(true);
    setEachOwnOffered(false);
  }

  function handleConflictVatRequired(
    _input: QuickCostSubmitInput,
    detachedProfileIds: string[],
  ): void {
    setCarriedDetachIds(detachedProfileIds);
    markVatRequired();
    focusVatRef.current = true;
  }

  // The conflict dialog writes "write to all" through this entry: its success ends the form too.
  const conflictEntry: QuickCostEntry = {
    ...entry,
    resolveWithOnlyTheseProducts: async () => {
      const result = await entry.resolveWithOnlyTheseProducts();
      if (result.status === 'SAVED') doneRef.current = true;
      return result;
    },
  };

  /**
   * The conflict dialog closed. It has no trigger, so its own close would drop the focus on
   * the body: a VAT answer hands it to the VAT select, any other close (Cancel, Escape) to
   * the amount field. After a successful write the dialog is closing, and nothing moves.
   */
  function handleConflictCloseAutoFocus(event: Event): void {
    event.preventDefault();
    if (focusVatRef.current) {
      focusVatRef.current = false;
      vatTriggerRef.current?.focus();
      return;
    }
    if (doneRef.current) return;
    inputRef.current?.focus();
  }

  return (
    <>
      <form
        onSubmit={(event) => void handleSubmit(event)}
        noValidate
        className="gap-md flex min-w-0 flex-col"
      >
        <div className="gap-sm grid min-w-0 sm:grid-cols-2">
          <div className="gap-2xs flex min-w-0 flex-col">
            <Label htmlFor={amountId}>{tCostCell('purchaseInput')}</Label>
            <MoneyInput
              ref={inputRef}
              id={amountId}
              autoFocus
              placeholder={tCostCell('purchaseInput')}
              onChange={() => {
                setAmountRefusal(null);
                setServerError(null);
              }}
              readOnly={entry.isBusy}
              autoComplete="off"
              invalid={amountRefusal !== null}
              aria-describedby={amountRefusal !== null ? amountErrorId : undefined}
              className="min-w-0 pointer-coarse:h-11"
            />
            {amountRefusal !== null ? (
              <p id={amountErrorId} role="alert" className="text-destructive text-xs">
                {quickAmountRefusalMessage(amountRefusal, tPopover, tErrors)}
              </p>
            ) : null}
          </div>
          <div className="gap-2xs flex min-w-0 flex-col">
            <Label htmlFor={vatId}>{tCostCell('popover.vatLabel')}</Label>
            <Select
              value={vatValue}
              onValueChange={(next) => {
                setVatValue(next);
                setVatInvalid(false);
                setServerError(null);
              }}
              disabled={entry.isBusy}
            >
              <SelectTrigger
                ref={vatTriggerRef}
                id={vatId}
                aria-required
                invalid={vatInvalid}
                aria-describedby={vatInvalid ? vatErrorId : undefined}
                className="min-w-0"
              >
                <SelectValue placeholder={tCostCell('popover.vatLabel')} />
              </SelectTrigger>
              <SelectContent>
                {eachOwnOffered ? (
                  <SelectItem value={EACH_OWN_VAT}>{t('vatEachOwn')}</SelectItem>
                ) : null}
                {vatOptions.map((rate) => (
                  <SelectItem key={rate} value={String(rate)}>
                    {quickVatRateLabel(rate, tVatRates, tPopover)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {vatInvalid ? (
              <p id={vatErrorId} role="alert" className="text-destructive text-xs">
                {tErrors('QUICK_COST_VAT_RATE_REQUIRED')}
              </p>
            ) : null}
          </div>
        </div>

        {serverError !== null ? (
          <p role="alert" className="text-destructive text-xs">
            {tErrors(serverError)}
          </p>
        ) : null}

        {overLimit ? (
          <Alert tone="warning" size="sm">
            <AlertDescription>
              {t('tooMany', { count: ids.length, max: COST_WRITE_MAX_VARIANT_IDS })}
            </AlertDescription>
          </Alert>
        ) : ids.length > 0 ? (
          // The preview caps its ids too, so over the cap it is not asked at all;
          // an empty list would be refused, so it is not asked either.
          <TodayImpactNote
            orgId={orgId}
            storeId={storeId}
            change={{ kind: 'QUICK_COST_SET', variantIds: ids }}
          />
        ) : null}

        <OfflineSendNote />

        <DialogFooter>
          <Button type="submit" disabled={overLimit || !isOnline} loading={entry.isBusy}>
            {t('submit')}
          </Button>
        </DialogFooter>
      </form>

      {entry.conflictState !== null ? (
        <QuickCostConflictDialog
          orgId={orgId}
          storeId={storeId}
          entry={conflictEntry}
          mode="BULK"
          onVatRequired={handleConflictVatRequired}
          onCloseAutoFocus={handleConflictCloseAutoFocus}
        />
      ) : null}
    </>
  );
}
