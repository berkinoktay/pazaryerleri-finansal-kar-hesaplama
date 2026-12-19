'use client';

import { Refresh01Icon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { toast } from 'sonner';

import { DESI_WRITE_MAX_VARIANT_IDS } from '@pazarsync/utils';

import { OfflineSendNote } from '@/components/patterns/offline-send-note';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { focusIfLost } from '@/lib/is-focus-lost';
import { formatTrDecimal } from '@/lib/parse-tr-decimal';
import { useTodayImpactGate } from '@/lib/today-order-impact/use-today-impact-gate';
import { useIsOnline } from '@/lib/use-is-online';
import { cn } from '@/lib/utils';

import type { BulkDesiMutation } from '../hooks/use-bulk-update-variant-dimensional-weight';
import {
  BULK_DESI_TOO_MANY_CODE,
  pickBulkDesiErrorCode,
  type BulkDesiErrorCode,
} from '../lib/dimensional-weight-errors';
import { parseDesiInput } from '../lib/dimensional-weight-input';

export interface BulkDesiFormProps {
  orgId: string;
  storeId: string;
  /** Every variant the value is applied to. */
  variantIds: string[];
  /**
   * Owned by the host, which stays mounted for the whole save: a dialog
   * dismissed mid-save, or a parent-row cell whose optimistic update swaps
   * its content, must not lose the pending state or the save's outcome.
   */
  mutation: BulkDesiMutation;
  /** Unique per mounted form: ties the visible label to the input. */
  inputId: string;
  /**
   * Shows the secondary "reset all to the Trendyol value" action. The bulk
   * dialog offers it; the parent-row popover does not (it only opens when no
   * variant has a desi, so there is no entered value to remove).
   */
  allowClearAll: boolean;
  /** Shows the "overwrites the Trendyol value" note under the field. */
  showHelp: boolean;
  /**
   * Words the refusal shown when there are more variants than one bulk desi
   * write accepts. The host words it, because "the selection" and "this
   * product" read differently.
   */
  tooManyMessage: (limit: { count: number; max: number }) => string;
  /**
   * Runs after a successful save, once the toast is shown, even when the
   * form has unmounted meanwhile.
   */
  onDone: () => void;
  onCancel: () => void;
}

/**
 * One desi value for many variants, shared by the bulk desi dialog (selected
 * rows) and the parent-row popover (every variant of one product).
 *
 * The input is parsed the Turkish way ("2,5" and "2.5" both mean 2.5) and
 * validated inline with the same rules as the single-variant popover; only a
 * valid value is sent, as the dot string "2.5". An empty input is a format
 * error here: clearing goes through the explicit reset action, which asks
 * first when today's orders would be left without a desi.
 *
 * More variants than one bulk desi write accepts (DESI_WRITE_MAX_VARIANT_IDS)
 * are refused before sending: the host's message replaces the help line,
 * apply and reset are disabled, and neither the write nor the reset's impact
 * preview is sent.
 *
 * The form keeps its own draft state. Its hosts render it inside
 * DialogContent / PopoverContent, which unmount on close, so every opening
 * starts empty.
 */
export function BulkDesiForm({
  orgId,
  storeId,
  variantIds,
  mutation,
  inputId,
  allowClearAll,
  showHelp,
  tooManyMessage,
  onDone,
  onCancel,
}: BulkDesiFormProps): React.ReactElement {
  const t = useTranslations('products.bulkDesi');
  const tClearConfirm = useTranslations('products.desiCell.clearConfirm');
  const count = variantIds.length;
  const overLimit = count > DESI_WRITE_MAX_VARIANT_IDS;
  const [value, setValue] = React.useState('');
  const [errorCode, setErrorCode] = React.useState<BulkDesiErrorCode | null>(null);
  const clearGate = useTodayImpactGate({ orgId, storeId });
  const busy = mutation.isPending || clearGate.isChecking || clearGate.pending !== null;
  const clearAllRef = React.useRef<HTMLButtonElement>(null);
  // Offline apply and reset are disabled (the note says why); Cancel stays as it is.
  const isOnline = useIsOnline();
  // Set by a successful save: the host is closing the form, and places the focus itself.
  // Written and read in handlers only.
  const doneRef = React.useRef(false);

  // `next` is null to clear every override, or the value to apply: `payload`
  // goes on the wire ("2.5"), `display` into the toast ("2,5").
  //
  // mutateAsync, not mutate(..., { onSuccess }): TanStack drops per-call
  // callbacks once the calling component unmounts, and this form can unmount
  // mid-save (a dialog dismissed with Escape). The promise settles anyway, so
  // the toast and onDone always run.
  async function submit(next: { payload: string; display: string } | null): Promise<void> {
    if (overLimit) return;
    setErrorCode(null);
    try {
      const data = await mutation.mutateAsync({
        orgId,
        storeId,
        variantIds,
        dimensionalWeight: next?.payload ?? null,
      });
      toast.success(
        next === null
          ? t('toast.cleared', { count: data.updated })
          : t('toast.applied', { count: data.updated, value: next.display }),
      );
      doneRef.current = true;
      onDone();
    } catch (err) {
      // Not swallowed: the global MutationCache onError already toasts every
      // code it does not silence; this only adds the inline message for the
      // desi validation codes and the too-many refusal (VALIDATION_ERROR is
      // silenced globally).
      const code = pickBulkDesiErrorCode(err);
      if (code !== null) setErrorCode(code);
    }
  }

  // `submit` settles every outcome itself (toast, inline code), so `run` never
  // rejects here; on a failed clear the dialog closes and the form shows it.
  function requestClearAll(): void {
    // Before the gate runs: over the limit no DESI_CLEAR preview is sent either.
    if (overLimit) return;
    // Offline no DESI_CLEAR preview is sent either.
    if (!isOnline) return;
    if (busy) return;
    void clearGate.run({
      change: { kind: 'DESI_CLEAR', variantIds },
      policy: 'WHEN_UNCALCULABLE',
      action: () => submit(null),
    });
  }

  // The reset's confirm has no trigger, so its own close would drop the focus on the body. A
  // Cancel, an Escape or a failed reset (submit never rejects: the confirm closes and the
  // inline error shows) hands it back to the reset button. After a successful save the host
  // is closing the form and places the focus.
  function handleClearConfirmCloseAutoFocus(event: Event): void {
    event.preventDefault();
    if (doneRef.current) return;
    focusIfLost(clearAllRef.current);
  }

  function handleApply(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (overLimit) return;
    if (!isOnline) return;
    const parsed = parseDesiInput(value);
    switch (parsed.kind) {
      case 'empty':
        setErrorCode('INVALID_DIMENSIONAL_WEIGHT_FORMAT');
        return;
      case 'invalid':
        setErrorCode(parsed.code);
        return;
      case 'valid':
        void submit({ payload: parsed.payload, display: formatTrDecimal(parsed.value) });
        return;
      default: {
        const _exhaustive: never = parsed;
        throw new Error(`Unhandled desi input result: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  // The limit outranks an error code and the help text: nothing else can be done
  // until the selection is narrowed.
  const message = overLimit
    ? tooManyMessage({ count, max: DESI_WRITE_MAX_VARIANT_IDS })
    : errorCode !== null
      ? t(`errors.${errorCode}`)
      : showHelp
        ? t('help')
        : null;
  const messageIsError = overLimit || errorCode !== null;
  // The server's too-many refusal is about the variant list, not the typed
  // value: it leaves the field valid, and editing the value does not hide it.
  const valueInvalid = errorCode !== null && errorCode !== BULK_DESI_TOO_MANY_CODE;

  return (
    <>
      <form onSubmit={handleApply} noValidate className="gap-sm flex flex-col">
        <div className="gap-2xs flex flex-col">
          <label htmlFor={inputId} className="text-foreground text-xs font-medium">
            {t('fieldLabel')}
          </label>
          <Input
            id={inputId}
            type="text"
            inputMode="decimal"
            autoComplete="off"
            autoFocus
            placeholder={t('placeholder')}
            value={value}
            onChange={(e) => {
              setValue(e.target.value);
              setErrorCode((current) => (current === BULK_DESI_TOO_MANY_CODE ? current : null));
            }}
            aria-invalid={valueInvalid}
            className={cn(
              'tabular-nums',
              valueInvalid && 'border-destructive focus-visible:ring-destructive',
            )}
            disabled={mutation.isPending}
          />
          {message !== null ? (
            <p
              className={cn(
                'text-xs',
                messageIsError ? 'text-destructive' : 'text-muted-foreground',
              )}
            >
              {message}
            </p>
          ) : null}
        </div>

        <OfflineSendNote />

        {/* flex-wrap: a longer label (another locale, a bigger count) wraps the
          actions to a second row instead of overflowing the dialog. */}
        <div className="gap-xs flex flex-wrap items-center justify-end">
          {allowClearAll ? (
            <Button
              ref={clearAllRef}
              type="button"
              variant="ghost"
              size="sm"
              onClick={requestClearAll}
              disabled={busy || overLimit || !isOnline}
              className="gap-2xs text-muted-foreground hover:text-foreground mr-auto"
            >
              <Refresh01Icon className="size-icon-xs" />
              {t('clearAll')}
            </Button>
          ) : null}
          <div className="gap-xs flex items-center">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={onCancel}
              disabled={mutation.isPending}
            >
              {t('cancel')}
            </Button>
            <Button type="submit" size="sm" disabled={busy || overLimit || !isOnline}>
              {t('apply', { count })}
            </Button>
          </div>
        </div>
      </form>
      <TodayImpactConfirm
        gate={clearGate}
        title={tClearConfirm('title')}
        confirmLabel={tClearConfirm('confirm')}
        confirmDisabled={!isOnline}
        onCloseAutoFocus={handleClearConfirmCloseAutoFocus}
      >
        <OfflineSendNote />
      </TodayImpactConfirm>
    </>
  );
}
