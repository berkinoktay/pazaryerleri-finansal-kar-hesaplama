'use client';

import { ArrowRight02Icon, LinkSquare02Icon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { EmptyState } from '@/components/patterns/empty-state';
import { ImageCell } from '@/components/patterns/image-cell';
import { TimeAgo } from '@/components/patterns/time-ago';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Link } from '@/i18n/navigation';
import { focusFirst, isFocusLost } from '@/lib/is-focus-lost';
import { pickNeighbourId } from '@/lib/pick-neighbour-id';
import { useTodayImpactGate } from '@/lib/today-order-impact/use-today-impact-gate';

import type { AttachedVariant } from '../types/cost-profile.types';
import { useDetachCostProfiles } from '../hooks/use-detach-cost-profiles';

// ─── Skeleton ────────────────────────────────────────────────────────────────

// The trailing placeholder stands in for the detach button, which only a writer gets.
function AttachedVariantsSkeleton({ canWrite }: { canWrite: boolean }): React.ReactElement {
  const tCommon = useTranslations('common');
  return (
    <div className="gap-xs flex flex-col" role="status" aria-busy aria-label={tCommon('loading')}>
      {[0, 1, 2].map((i) => (
        <div key={i} className="gap-sm flex items-center py-3">
          <Skeleton className="size-thumb-lg shrink-0 rounded-md" />
          <div className="gap-xs flex flex-1 flex-col">
            <Skeleton className="h-4 w-64" />
            <Skeleton className="h-3 w-40" />
          </div>
          {canWrite ? <Skeleton className="h-8 w-16" /> : null}
        </div>
      ))}
    </div>
  );
}

// ─── Types ───────────────────────────────────────────────────────────────────

export interface CostProfileAttachedVariantsProps {
  orgId: string;
  /** The profile's store: a detach previews today's orders of this store first. */
  storeId: string;
  profileId: string;
  variants: AttachedVariant[];
  isLoading: boolean;
  /** DATA_WRITE: each row's detach button. A viewer sees no write control. UX only. */
  canWrite: boolean;
  /**
   * Takes the focus when the last variant is detached: the list gives way to the empty
   * state, so no row is left to hand it to.
   */
  emptyFocusTargetRef?: React.RefObject<HTMLElement | null>;
}

/** A detach in flight: the row it started from, the row after it, and whether it went through. */
interface DetachPlan {
  own: string;
  neighbour: string | null;
  done: boolean;
}

// ─── Detach button ────────────────────────────────────────────────────────────

interface DetachButtonProps {
  label: string;
  disabled: boolean;
  onClick: (event: React.MouseEvent<HTMLButtonElement>) => void;
  /** The button takes the focus once it is enabled, if `canTakeFocus` still allows it. */
  focusRequested: boolean;
  /** Runs when the hand-over is settled, whether the button took the focus or not. */
  onFocusHandled: () => void;
  canTakeFocus: () => boolean;
  children: React.ReactNode;
}

function DetachButton({
  label,
  disabled,
  onClick,
  focusRequested,
  onFocusHandled,
  canTakeFocus,
  children,
}: DetachButtonProps): React.ReactElement {
  // A disabled button cannot take the focus: while a detach still runs the hand-over waits,
  // and the ref runs again once the button is enabled.
  const buttonRef = React.useCallback(
    (node: HTMLButtonElement | null): void => {
      if (node === null || !focusRequested || disabled) return;
      if (canTakeFocus()) node.focus();
      onFocusHandled();
    },
    [focusRequested, disabled, canTakeFocus, onFocusHandled],
  );
  return (
    <Button
      ref={buttonRef}
      variant="ghost"
      size="sm"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

// ─── Main component ───────────────────────────────────────────────────────────

/**
 * List of product variants attached to a cost profile.
 *
 * Each row reads horizontally: thumbnail · product title + identifiers · detach.
 * The image + text area is a `<Link>` to the products page filtered by
 * `productId` so the seller can jump to the product context with one click.
 * The detach action sits outside the link to keep both behaviors independent; a reader without
 * `canWrite` gets the link only.
 * A detach that would leave today's orders without any cost asks first.
 *
 * A detach that goes through hands the focus to the next row's detach button (the previous
 * row's when it was last, `emptyFocusTargetRef` when none is left); a cancelled or failed one
 * hands it back to the row's own button. The list is not optimistic: the row leaves when the
 * attached variants are read again.
 *
 * @useWhen displaying attached product variants in the "Bağlı varyantlar" tab
 */
export function CostProfileAttachedVariants({
  orgId,
  storeId,
  profileId,
  variants,
  isLoading,
  canWrite,
  emptyFocusTargetRef,
}: CostProfileAttachedVariantsProps): React.ReactElement {
  const t = useTranslations('costs.detail.attachedVariants');
  const tDetachConfirm = useTranslations('costs.detachConfirm');
  const detach = useDetachCostProfiles();
  const detachGate = useTodayImpactGate({ orgId, storeId });
  const detachBusy = detach.isPending || detachGate.isChecking || detachGate.pending !== null;
  // The row whose detach button takes the focus once it is enabled. Cleared once handed over.
  const [focusDetachOf, setFocusDetachOf] = React.useState<string | null>(null);
  // The latest detach; its confirm reads it when it closes.
  const detachPlanRef = React.useRef<DetachPlan | null>(null);
  // The detach button the seller pressed. It is disabled while the detach runs and may keep
  // the focus meanwhile, so the focus on it still counts as one the seller did not move.
  const detachOriginRef = React.useRef<HTMLElement | null>(null);

  // Stable, so a row's button ref runs again only when its hand-over or its busy state
  // changes, not on every render of the list.
  const canTakeFocus = React.useCallback(
    (): boolean => isFocusLost() || document.activeElement === detachOriginRef.current,
    [],
  );
  const clearFocusDetach = React.useCallback((): void => setFocusDetachOf(null), []);

  // A hand-over to a row that has left the list is dropped.
  if (focusDetachOf !== null && !variants.some((variant) => variant.linkId === focusDetachOf)) {
    setFocusDetachOf(null);
  }

  if (isLoading) {
    return <AttachedVariantsSkeleton canWrite={canWrite} />;
  }

  if (variants.length === 0) {
    return (
      <EmptyState
        icon={LinkSquare02Icon}
        title={t('empty.title')}
        description={t('empty.description')}
      />
    );
  }

  /**
   * Hands the focus to a row's detach button once it is enabled, or with no row left to the
   * empty-list target. A focus the seller moved elsewhere meanwhile stays where it went.
   */
  function requestDetachFocus(linkId: string | null): void {
    if (linkId !== null) {
      setFocusDetachOf(linkId);
      return;
    }
    if (canTakeFocus()) focusFirst(emptyFocusTargetRef?.current);
  }

  async function handleDetach(variant: AttachedVariant, origin: HTMLElement): Promise<void> {
    const variantIds = [variant.productVariantId];
    const plan: DetachPlan = {
      own: variant.linkId,
      neighbour: pickNeighbourId(
        variants.map((v) => v.linkId),
        variant.linkId,
      ),
      done: false,
    };
    detachPlanRef.current = plan;
    detachOriginRef.current = origin;
    try {
      await detachGate.run({
        change: { kind: 'COST_DETACH', profileIds: [profileId], variantIds },
        policy: 'WHEN_UNCALCULABLE',
        action: async () => {
          await detach.mutateAsync({ orgId, profileIds: [profileId], variantIds });
          plan.done = true;
        },
      });
    } catch {
      // A detach run at once failed: the global MutationCache onError has
      // already toasted it. The row stays, and its button takes the focus back.
      requestDetachFocus(plan.own);
      return;
    }
    // Ran at once: the row leaves with the next read. Not done means the confirm opened
    // instead (its close hands the focus over) or the check was dropped.
    if (plan.done) requestDetachFocus(plan.neighbour);
  }

  // The confirm has no trigger of its own, so Radix would leave the focus on the body: a
  // detach that went through hands it to the next row, a cancel to the row's own button.
  // It may close after the list emptied and unmounted it, so it reads only refs.
  function handleDetachConfirmCloseAutoFocus(event: Event): void {
    event.preventDefault();
    const plan = detachPlanRef.current;
    if (plan === null) return;
    requestDetachFocus(plan.done ? plan.neighbour : plan.own);
  }

  return (
    <>
      <ul className="divide-border divide-y">
        {variants.map((variant) => (
          <li key={variant.linkId} className="gap-sm group flex items-center py-3">
            <Link
              href={{ pathname: '/products', query: { productId: variant.productId } }}
              className="gap-sm focus-visible:ring-ring/40 flex min-w-0 flex-1 items-center rounded-md outline-none focus-visible:ring-2"
              aria-label={t('viewProductLabel', { title: variant.productTitle })}
            >
              <ImageCell
                src={variant.productImageUrl}
                alt={variant.productTitle}
                size="lg"
                fallback="icon"
              />
              <div className="gap-3xs flex min-w-0 flex-1 flex-col">
                <span className="text-foreground group-hover:text-primary truncate text-sm font-medium transition-colors">
                  {variant.productTitle}
                </span>
                <div className="gap-sm text-muted-foreground flex items-center text-xs">
                  <span className="tabular-nums">{variant.stockCode}</span>
                  <span aria-hidden="true">·</span>
                  <TimeAgo value={variant.attachedAt} />
                </div>
              </div>
              <ArrowRight02Icon className="text-muted-foreground/40 size-icon-sm group-hover:text-foreground/60 shrink-0 transition-colors" />
            </Link>

            {canWrite ? (
              <DetachButton
                label={t('detachLabel', { stockCode: variant.stockCode })}
                disabled={detachBusy}
                onClick={(event) => void handleDetach(variant, event.currentTarget)}
                focusRequested={focusDetachOf === variant.linkId}
                onFocusHandled={clearFocusDetach}
                canTakeFocus={canTakeFocus}
              >
                {t('detach')}
              </DetachButton>
            ) : null}
          </li>
        ))}
      </ul>
      <TodayImpactConfirm
        gate={detachGate}
        title={tDetachConfirm('title')}
        confirmLabel={tDetachConfirm('confirm')}
        onCloseAutoFocus={handleDetachConfirmCloseAutoFocus}
      />
    </>
  );
}
