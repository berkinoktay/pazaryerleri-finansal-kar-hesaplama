'use client';

import Decimal from 'decimal.js';
import { Delete02Icon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { MoneyInput } from '@/components/patterns/money-input';
import { Button } from '@/components/ui/button';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import type { QuickCostEntry } from '@/features/costs/hooks/use-quick-cost-entry';
import {
  quickAmountRefusalMessage,
  quickAmountUnchanged,
  quickVatRateLabel,
  quickVatRateOptions,
  readAmountDraft,
  type AmountRefusal,
} from '@/features/costs/lib/quick-amount-draft';
import type { QuickCostFieldCode } from '@/features/costs/lib/quick-cost-error';
import type { QuickAmount } from '@/features/costs/types/cost-profile.types';

/**
 * What an owner carries into the next opening of the purchase form: the amount
 * the seller typed elsewhere (the row cell or the conflict dialog) and why the
 * form must ask for a VAT rate.
 */
export interface QuickPurchaseDraft {
  amountGross: string;
  vatRequired: boolean;
  /** Non-null when the seller already chose "only this product": the next save sends detach true. */
  detachedProfileIds: string[] | null;
}

export interface QuickPurchaseFormProps {
  entry: QuickCostEntry;
  /** The variant's quick amount; seeds the field and decides whether Clear is offered. */
  quickAmount: QuickAmount | null;
  /** The rate a quick set without a rate would apply; seeds the VAT select when there is no quick amount. */
  defaultQuickVatRate: number | null;
  /**
   * How many purchase cost profiles are attached. Above 0 a typed amount goes through the
   * conflict dialog, and the hint names the profile (or the profiles) listed below.
   */
  purchaseProfileCount: number;
  /** Seed of this opening only; read once when the form mounts. */
  draft: QuickPurchaseDraft | null;
  /**
   * The seller just attached a purchase cost profile from the picker, which
   * removes the quick amount: the field starts empty, the select starts on the
   * default rate, and neither the quick amount nor the draft is read.
   */
  startEmpty: boolean;
  /** The save answered with a purchase-profile conflict: the owner closes the popover. */
  onConflict: () => void;
  /** Clear was clicked: the owner closes the popover and runs the gated clear. */
  onClear: () => void;
  /**
   * The seller asked to turn the saved quick amount into a named profile: the owner closes the
   * popover and asks for the name. Null offers no such button.
   */
  onConvert: (() => void) | null;
}

/** The select value of a rate; an empty string shows the placeholder. */
function vatSelectValue(rate: number | null): string {
  return rate === null ? '' : String(rate);
}

/**
 * The purchase cost section's form: the quick amount (VAT included) and its VAT
 * rate, Save, and, when the variant has a quick amount, Clear and the button that turns
 * that amount into a named profile. That button works on the saved amount, so while the
 * amount or the rate is edited it is disabled and a line under it says to save first.
 *
 * Every save sends the selected rate, so the rate shown is the rate saved. The
 * amount is read from the field's own text (`readAmountDraft`): a dot followed
 * by one or two digits is the decimal ("12.50"), three digits after a dot stay a
 * thousands group ("1.250"), and a sign, a misplaced dot or an amount above the
 * column ceiling is refused with an inline message (a too-large amount has its
 * own), never reinterpreted. Enter submits; blur never commits.
 * When neither the amount nor the rate was touched, Save sends nothing, and an amount and
 * rate equal to the saved quick amount send nothing either.
 *
 * The seed is read once per mount, so the owner mounts the form once per
 * opening, and once more (with `startEmpty`) after the picker attaches a
 * purchase cost profile. A carried "only this product" answer is sent with the first save
 * only: whatever that save answers, a later save asks again.
 */
export function QuickPurchaseForm({
  entry,
  quickAmount,
  defaultQuickVatRate,
  purchaseProfileCount,
  draft: draftProp,
  startEmpty,
  onConflict,
  onClear,
  onConvert,
}: QuickPurchaseFormProps): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  const tCostCell = useTranslations('products.costCell');
  const tVatRates = useTranslations('costs.vatRates');
  const tErrors = useTranslations('costs.quickCost.errors');
  const amountErrorId = React.useId();
  const vatErrorId = React.useId();
  const convertHintId = React.useId();
  const inputRef = React.useRef<HTMLInputElement | null>(null);

  const draft = startEmpty ? null : draftProp;
  const storedRate = quickAmount?.vatRate ?? defaultQuickVatRate;
  const vatOptions = quickVatRateOptions(storedRate);
  const [seedAmount] = React.useState<string | null>(() =>
    startEmpty ? null : (draft?.amountGross ?? quickAmount?.amountGross ?? null),
  );
  const [vatValue, setVatValue] = React.useState<string>(() => {
    if (startEmpty) return vatSelectValue(defaultQuickVatRate);
    return draft?.vatRequired === true ? '' : vatSelectValue(storedRate);
  });
  const [amountTouched, setAmountTouched] = React.useState(false);
  const [vatTouched, setVatTouched] = React.useState(false);
  const [amountRefusal, setAmountRefusal] = React.useState<AmountRefusal | null>(null);
  const [vatInvalid, setVatInvalid] = React.useState(() => draft?.vatRequired === true);
  const [serverError, setServerError] = React.useState<QuickCostFieldCode | null>(null);
  const [carriedDetachIds, setCarriedDetachIds] = React.useState<string[] | null>(
    () => draft?.detachedProfileIds ?? null,
  );

  const convertOffered = quickAmount !== null && onConvert !== null;
  const convertNeedsSave = convertOffered && (amountTouched || vatTouched);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (entry.isBusy) return;
    if (!amountTouched && !vatTouched) return;
    const amount = readAmountDraft(inputRef.current?.value ?? '');
    const vatRate = vatOptions.find((rate) => String(rate) === vatValue);
    setAmountRefusal(amount.ok ? null : amount.reason);
    setVatInvalid(vatRate === undefined);
    if (!amount.ok || vatRate === undefined) return;
    // The saved quick amount and rate retyped ('150' or '150,00' for 150.00) change
    // nothing: nothing is sent. Not after a purchase profile attach, whose cached quick
    // amount may be stale, nor with a carried "only this product" answer to send.
    // `quickAmount` comes from the variant's own cost-profiles read, which every quick
    // write updates at once and invalidates, and which the popover waits on before it
    // seeds this form; so the products-list stale-row guard of the parent popover does
    // not apply here.
    if (
      !startEmpty &&
      carriedDetachIds === null &&
      quickAmountUnchanged(quickAmount, amount.amountGross, vatRate)
    ) {
      setAmountTouched(false);
      setVatTouched(false);
      return;
    }

    setServerError(null);
    const detachedProfileIds = carriedDetachIds;
    const result = await entry.submit(
      { amountGross: amount.amountGross, vatRate },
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
        setVatInvalid(true);
        return;
      case 'INVALID':
        setServerError(result.code);
        return;
      case 'FAILED':
        // The global toast has fired; the field keeps what was typed.
        return;
      default: {
        const _exhaustive: never = result;
        throw new Error(`Unhandled quick cost result: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  return (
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
          aria-label={tCostCell('purchaseInput')}
          placeholder={tCostCell('purchaseInput')}
          defaultValue={seedAmount === null ? null : new Decimal(seedAmount)}
          fixedFraction
          onChange={() => {
            setAmountTouched(true);
            setAmountRefusal(null);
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
            setServerError(null);
          }}
          disabled={entry.isBusy}
        >
          <SelectTrigger
            aria-label={t('vatLabel')}
            aria-required
            invalid={vatInvalid}
            aria-describedby={vatInvalid ? vatErrorId : undefined}
            className="min-w-0"
          >
            <SelectValue placeholder={t('vatLabel')} />
          </SelectTrigger>
          <SelectContent>
            {vatOptions.map((rate) => (
              <SelectItem key={rate} value={String(rate)}>
                {quickVatRateLabel(rate, tVatRates, t)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>

      {amountRefusal !== null ? (
        <p id={amountErrorId} role="alert" className="text-destructive text-xs">
          {quickAmountRefusalMessage(amountRefusal, t, tErrors)}
        </p>
      ) : null}
      {vatInvalid ? (
        <p id={vatErrorId} role="alert" className="text-destructive text-xs">
          {t('vatRequired')}
        </p>
      ) : null}
      {serverError !== null ? (
        <p role="alert" className="text-destructive text-xs">
          {tErrors(serverError)}
        </p>
      ) : null}
      {purchaseProfileCount > 0 ? (
        <p className="text-muted-foreground text-xs">
          {t('purchaseFromProfileHint', { count: purchaseProfileCount })}
        </p>
      ) : null}

      <div className="gap-xs flex items-center justify-end">
        {convertOffered ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={entry.isBusy || convertNeedsSave}
            // The reason as text, not a title: a disabled button never shows its title, and
            // touch has none.
            aria-describedby={convertNeedsSave ? convertHintId : undefined}
            onClick={onConvert}
          >
            {t('convertToProfile')}
          </Button>
        ) : null}
        {quickAmount !== null ? (
          <Button
            type="button"
            variant="destructive-ghost"
            size="icon-sm"
            aria-label={t('clearQuick')}
            disabled={entry.isBusy}
            onClick={onClear}
          >
            <Delete02Icon />
          </Button>
        ) : null}
        <Button type="submit" size="sm" loading={entry.isBusy}>
          {t('saveAmount')}
        </Button>
      </div>
      {convertNeedsSave ? (
        <p id={convertHintId} className="text-muted-foreground text-xs">
          {t('convertSaveFirst')}
        </p>
      ) : null}
    </form>
  );
}
