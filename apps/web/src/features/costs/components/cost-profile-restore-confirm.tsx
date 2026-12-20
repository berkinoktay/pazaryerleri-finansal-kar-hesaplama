'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import { OfflineSendNote } from '@/components/patterns/offline-send-note';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import { Skeleton } from '@/components/ui/skeleton';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';
import type {
  TodayImpactGate,
  TodayImpactPreview,
} from '@/lib/today-order-impact/use-today-impact-gate';
import { useIsOnline } from '@/lib/use-is-online';

import {
  isRestoreLinksMode,
  RESTORE_CONFIRM_LABEL_KEY,
  RESTORE_CONFIRM_TONE,
} from '../lib/restore-links';
import type { RestoreLinksMode } from '../types/cost-profile.types';

export interface CostProfileRestoreConfirmProps {
  /** The gate the restore runs through (`COST_PROFILE_RESTORE`, policy `ALWAYS`). */
  gate: TodayImpactGate;
  /** The selected mode (`useRestoreLinksChoice().links`); reset before every run. */
  links: RestoreLinksMode;
  onLinksChange: (next: RestoreLinksMode) => void;
  /** The restore write in flight: the choice is frozen while it runs. */
  isPending: boolean;
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Restore confirm of an archived cost profile: restore it with its linked variants (they
 * are priced again from today) or restore only the profile and remove its links.
 *
 * The default preview body is hidden: its "orders recalculated" line is true only when the
 * links are kept, so each option states its own consequence instead. The keep option tells
 * each order once: the repriced orders (`recalculatedOrderCount`) on one line and the orders
 * that get their cost back on another, with the zero sentence only when both are 0. The
 * linked line sits above the choice and the earlier-days line once under it.
 *
 * The radios render only once the preview has landed with linked variants, or failed: never
 * while it loads (a removal cannot be picked before the seller sees what it removes) and not
 * without links (nothing to remove; the plain confirm keeps them). The confirm label, its
 * tone and the mode the action reads all come from the one selected mode, which the caller
 * resets to keeping the links before every run, so a mode that is not offered is never sent.
 *
 * Offline the confirm is disabled and the note explains why; Cancel stays enabled.
 */
export function CostProfileRestoreConfirm({
  gate,
  links,
  onLinksChange,
  isPending,
  onCloseAutoFocus,
}: CostProfileRestoreConfirmProps): React.ReactElement {
  const t = useTranslations('costs.restore');
  const isOnline = useIsOnline();
  return (
    <TodayImpactConfirm
      gate={gate}
      hidePreview
      title={t('confirmTitle')}
      description={t('confirmDescription')}
      tone={RESTORE_CONFIRM_TONE[links]}
      confirmLabel={t(RESTORE_CONFIRM_LABEL_KEY[links])}
      confirmDisabled={!isOnline}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {gate.pending !== null ? (
        <RestorePreview
          preview={gate.pending.preview}
          links={links}
          onLinksChange={onLinksChange}
          isPending={isPending}
        />
      ) : null}
      <OfflineSendNote />
    </TodayImpactConfirm>
  );
}

interface RestoreChoiceProps {
  links: RestoreLinksMode;
  onLinksChange: (next: RestoreLinksMode) => void;
  isPending: boolean;
}

interface RestorePreviewProps extends RestoreChoiceProps {
  preview: TodayImpactPreview;
}

function RestorePreview({ preview, ...choice }: RestorePreviewProps): React.ReactElement {
  const tImpact = useTranslations('todayImpact');
  // min-w-0: the dialog content is a grid; without it a long line widens the track.
  return (
    <div className="gap-md flex min-w-0 flex-col text-sm">
      <RestorePreviewLines preview={preview} {...choice} />
      <p className="text-muted-foreground">{tImpact('pastDaysUnchanged')}</p>
    </div>
  );
}

function RestorePreviewLines({ preview, ...choice }: RestorePreviewProps): React.ReactNode {
  const t = useTranslations('costs.restore');
  const tImpact = useTranslations('todayImpact');
  switch (preview.status) {
    case 'loading':
      return <Skeleton label={tImpact('loading')} className="h-4 w-2/3" />;
    case 'failed':
      // An unknown impact still lets the seller choose; the keep option says so.
      return <RestoreLinksChoiceGroup impact={null} {...choice} />;
    case 'ready': {
      const { impact } = preview;
      return (
        <>
          <p className="text-foreground">
            {t('linkedLine', {
              count: impact.linkedVariantCount,
              notOnSale: impact.linkedNotOnSaleVariantCount,
            })}
          </p>
          {impact.linkedVariantCount > 0 ? (
            <RestoreLinksChoiceGroup impact={impact} {...choice} />
          ) : null}
        </>
      );
    }
    default: {
      const _exhaustive: never = preview;
      throw new Error(`Unhandled restore preview: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

interface RestoreLinksChoiceGroupProps extends RestoreChoiceProps {
  /** The landed preview, or null when it failed (the counts are unknown). */
  impact: TodayOrderImpact | null;
}

function RestoreLinksChoiceGroup({
  impact,
  links,
  onLinksChange,
  isPending,
}: RestoreLinksChoiceGroupProps): React.ReactElement {
  const t = useTranslations('costs.restore');
  return (
    <RadioGroup
      value={links}
      onValueChange={(value) => {
        if (isRestoreLinksMode(value)) onLinksChange(value);
      }}
      disabled={isPending}
      aria-label={t('choiceLabel')}
      className="gap-md"
    >
      <RestoreLinksOption mode="KEEP" label={t('options.keep.label')}>
        <KeepImpactLines impact={impact} />
      </RestoreLinksOption>
      <RestoreLinksOption mode="REMOVE" label={t('options.remove.label')}>
        <RemoveImpactLines impact={impact} />
      </RestoreLinksOption>
    </RadioGroup>
  );
}

interface RestoreLinksOptionProps {
  mode: RestoreLinksMode;
  label: string;
  /** The option's consequence, read out as the radio's description. */
  children: React.ReactNode;
}

function RestoreLinksOption({
  mode,
  label,
  children,
}: RestoreLinksOptionProps): React.ReactElement {
  const itemId = React.useId();
  const descriptionId = React.useId();
  // A grid: the label follows its radio as a sibling (`peer-disabled:` dims it while the
  // write runs) and the description lines up under the label text.
  return (
    <div className="gap-x-sm gap-y-2xs grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center">
      <RadioGroupItem value={mode} id={itemId} aria-describedby={descriptionId} />
      <Label
        htmlFor={itemId}
        className="cursor-pointer leading-snug pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center"
      >
        {label}
      </Label>
      <div
        id={descriptionId}
        className="text-muted-foreground gap-2xs col-start-2 flex min-w-0 flex-col text-xs"
      >
        {children}
      </div>
    </div>
  );
}

function KeepImpactLines({ impact }: { impact: TodayOrderImpact | null }): React.ReactElement {
  const t = useTranslations('costs.restore');
  const tImpact = useTranslations('todayImpact');
  if (impact === null) return <p>{tImpact('loadError')}</p>;
  // Hidden when every reached order gets its cost back; its zero sentence shows only
  // when the restore reaches no order at all.
  const showRecalculatedLine =
    impact.recalculatedOrderCount > 0 || impact.uncalculableOrderCount === 0;
  return (
    <>
      {showRecalculatedLine ? (
        <p>{tImpact('changedOrders', { count: impact.recalculatedOrderCount })}</p>
      ) : null}
      {impact.uncalculableOrderCount > 0 ? (
        <p>{t('options.keep.recovers', { count: impact.uncalculableOrderCount })}</p>
      ) : null}
    </>
  );
}

function RemoveImpactLines({ impact }: { impact: TodayOrderImpact | null }): React.ReactElement {
  const t = useTranslations('costs.restore');
  return (
    <>
      <p>{t('options.remove.description')}</p>
      {impact !== null ? <RemoveTodayLine impact={impact} /> : null}
    </>
  );
}

/** What removing the links does to today's orders, once the preview has landed. */
function RemoveTodayLine({ impact }: { impact: TodayOrderImpact }): React.ReactElement {
  const t = useTranslations('costs.restore');
  const tImpact = useTranslations('todayImpact');
  if (impact.uncalculableOrderCount > 0) {
    return (
      <p className="bg-warning-surface text-warning px-sm py-xs rounded-md">
        {tImpact('uncalculableCost', { count: impact.uncalculableOrderCount })}
      </p>
    );
  }
  return <p>{t('options.remove.unchanged')}</p>;
}
