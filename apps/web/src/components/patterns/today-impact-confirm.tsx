'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { ImageCell } from '@/components/patterns/image-cell';
import { Skeleton } from '@/components/ui/skeleton';
import type {
  TodayOrderImpact,
  TodayOrderImpactChange,
} from '@/lib/today-order-impact/today-order-impact.api';
import type {
  TodayImpactGate,
  TodayImpactPending,
} from '@/lib/today-order-impact/use-today-impact-gate';

/**
 * Confirmation dialog for a cost or desi write that reaches today's orders.
 * Renders the pending preview of a `useTodayImpactGate`: how many of today's
 * orders are recalculated, how many become not calculable (with the 00:00
 * deadline), and which other products share the cost. Each order is told on one
 * line only: `recalculatedOrderCount` leaves out the orders of the warning, the
 * recalculated line is hidden when every reached order is in the warning, and its
 * zero sentence shows only when the change reaches no order. The action-specific
 * title, description and confirm label come from the caller's namespace; the
 * body reads the shared `todayImpact.*` namespace.
 *
 * Open while `gate.pending` is set. While the preview loads only the confirm
 * button is disabled (Cancel stays usable); a failed preview shows a load-error
 * line with an enabled confirm, so an unknown impact asks but never blocks.
 *
 * @useWhen confirming a cost or desi write that reaches today's orders, driven by useTodayImpactGate (use TodayImpactNote for the one-line note inside an edit form)
 */

export interface TodayImpactConfirmProps {
  gate: TodayImpactGate;
  /** Action-specific copy from the caller's namespace. */
  title: string;
  description?: string;
  confirmLabel: string;
  /** Defaults to `'destructive'`. */
  tone?: 'destructive' | 'default';
  /** Disables Confirm from outside (for example while offline); Cancel stays enabled. */
  confirmDisabled?: boolean;
  /** Passed to ConfirmDialog: where the focus goes when the dialog closes. */
  onCloseAutoFocus?: (event: Event) => void;
  /**
   * The caller renders the preview itself from `gate.pending`, for example inside a
   * choice; Confirm is still disabled while it loads. Defaults to `false`.
   */
  hidePreview?: boolean;
  /**
   * Rendered under the preview, e.g. the line of an action the API refused (a rejected
   * confirm keeps the dialog open).
   */
  children?: React.ReactNode;
}

type UncalculableMessageKey = 'uncalculableCost' | 'uncalculableDesi';

/** Which input the change leaves missing, per kind. */
const UNCALCULABLE_MESSAGE_KEY: Record<TodayOrderImpactChange['kind'], UncalculableMessageKey> = {
  COST_PROFILE_EDIT: 'uncalculableCost',
  COST_PROFILE_ARCHIVE: 'uncalculableCost',
  COST_PROFILE_RESTORE: 'uncalculableCost',
  COST_DETACH: 'uncalculableCost',
  DESI_CLEAR: 'uncalculableDesi',
  QUICK_COST_SET: 'uncalculableCost',
  QUICK_COST_CLEAR: 'uncalculableCost',
};

export function TodayImpactConfirm({
  gate,
  title,
  description,
  confirmLabel,
  tone = 'destructive',
  confirmDisabled = false,
  onCloseAutoFocus,
  hidePreview = false,
  children,
}: TodayImpactConfirmProps): React.ReactElement {
  const { pending } = gate;
  return (
    <ConfirmDialog
      open={pending !== null}
      onOpenChange={(open) => {
        if (!open) gate.cancel();
      }}
      title={title}
      description={description}
      confirmLabel={confirmLabel}
      tone={tone}
      onConfirm={gate.confirm}
      confirmDisabled={confirmDisabled || pending?.preview.status === 'loading'}
      onCloseAutoFocus={onCloseAutoFocus}
    >
      {pending !== null && !hidePreview ? <TodayImpactBody pending={pending} /> : null}
      {children}
    </ConfirmDialog>
  );
}

function TodayImpactBody({ pending }: { pending: TodayImpactPending }): React.ReactElement {
  const t = useTranslations('todayImpact');
  // min-w-0: the dialog content is a grid; without it a long product title
  // widens the track instead of truncating on a narrow screen.
  return (
    <div className="gap-sm flex min-w-0 flex-col text-sm">
      <TodayImpactPreviewLines pending={pending} />
      <p className="text-muted-foreground">{t('pastDaysUnchanged')}</p>
    </div>
  );
}

function TodayImpactPreviewLines({ pending }: { pending: TodayImpactPending }): React.ReactNode {
  const t = useTranslations('todayImpact');
  const { preview, change } = pending;
  switch (preview.status) {
    case 'loading':
      return <Skeleton label={t('loading')} className="h-4 w-2/3" />;
    case 'failed':
      return <p className="text-foreground">{t('loadError')}</p>;
    case 'ready':
      return <TodayImpactReadyLines impact={preview.impact} kind={change.kind} />;
    default: {
      const _exhaustive: never = preview;
      throw new Error(`Unhandled today impact preview: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

function TodayImpactReadyLines({
  impact,
  kind,
}: {
  impact: TodayOrderImpact;
  kind: TodayOrderImpactChange['kind'];
}): React.ReactElement {
  const t = useTranslations('todayImpact');
  const headingId = React.useId();
  const unlistedProductCount = impact.otherProductCount - impact.otherProducts.length;
  // Hidden when every reached order is in the warning; its zero sentence shows only
  // when the change reaches no order at all.
  const showRecalculatedLine =
    impact.recalculatedOrderCount > 0 || impact.uncalculableOrderCount === 0;

  return (
    <>
      {showRecalculatedLine ? (
        <p className="text-foreground">
          {t('changedOrders', { count: impact.recalculatedOrderCount })}
        </p>
      ) : null}
      {impact.uncalculableOrderCount > 0 ? (
        <p className="bg-warning-surface text-warning px-sm py-xs rounded-md">
          {t(UNCALCULABLE_MESSAGE_KEY[kind], { count: impact.uncalculableOrderCount })}
        </p>
      ) : null}
      {impact.otherProducts.length > 0 ? (
        <div className="gap-xs flex min-w-0 flex-col">
          <p id={headingId} className="text-muted-foreground text-xs font-medium">
            {t('productsHeading')}
          </p>
          <ul
            aria-labelledby={headingId}
            className="divide-border flex max-h-60 min-w-0 flex-col divide-y overflow-y-auto"
          >
            {impact.otherProducts.map((product) => (
              <li key={product.productId} className="gap-sm py-xs flex min-w-0 items-center">
                <ImageCell src={product.imageUrl} alt={product.title} size="sm" />
                <span className="text-foreground min-w-0 flex-1 truncate">{product.title}</span>
              </li>
            ))}
          </ul>
          {unlistedProductCount > 0 ? (
            <p className="text-muted-foreground text-xs">
              {t('moreProducts', { count: unlistedProductCount })}
            </p>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
