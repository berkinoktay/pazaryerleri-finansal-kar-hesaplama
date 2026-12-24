'use client';

import { formatCurrency } from '@pazarsync/utils';
import type { UseQueryResult } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { OfflineSendNote } from '@/components/patterns/offline-send-note';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Skeleton } from '@/components/ui/skeleton';
import { useCostProfile } from '@/features/costs/hooks/use-cost-profile';
import type {
  QuickCostEntry,
  QuickCostEntryMode,
  QuickCostSubmitInput,
} from '@/features/costs/hooks/use-quick-cost-entry';
import type { QuickCostFieldCode } from '@/features/costs/lib/quick-cost-error';
import type {
  TodayOrderImpact,
  TodayOrderImpactChange,
} from '@/lib/today-order-impact/today-order-impact.api';
import { useTodayOrderImpact } from '@/lib/today-order-impact/use-today-order-impact';
import { useIsOnline } from '@/lib/use-is-online';

export interface QuickCostConflictDialogProps {
  orgId: string;
  storeId: string;
  entry: QuickCostEntry;
  mode: QuickCostEntryMode;
  /** SINGLE: the variant. PRODUCT: any one of the row's variant ids. BULK: omitted. */
  originVariantId?: string;
  /** Called after "only these products" answered VAT_REQUIRED; the owner opens its VAT form with detach carried. */
  onVatRequired: (input: QuickCostSubmitInput, detachedProfileIds: string[]) => void;
  /**
   * Called when the dialog closes, also when the owner unmounts it (Radix runs it after the
   * unmount). An owner whose opening control is gone moves the focus here.
   */
  onCloseAutoFocus?: (event: Event) => void;
}

type PendingAction = 'DETACH' | 'UPDATE';

/**
 * Asks what a typed purchase cost should change when the product's purchase
 * cost comes from a cost profile: only these products (they are detached from
 * the profile), or the profile itself (offered only when every target is on
 * that one profile with quantity 1 and the profile could be read; the dialog is
 * its confirmation, no second impact dialog follows), or nothing.
 *
 * The owner mounts it only while `entry.conflictState` is set, outside any
 * popover content. Cancel takes the first focus: the dialog often opens right
 * after an Enter in an amount field, and a second Enter must not write.
 */
export function QuickCostConflictDialog({
  orgId,
  storeId,
  entry,
  mode,
  originVariantId,
  onVatRequired,
  onCloseAutoFocus,
}: QuickCostConflictDialogProps): React.ReactElement {
  const t = useTranslations('costs.quickConflict');
  const tErrors = useTranslations('costs.quickCost.errors');
  const tCommon = useTranslations('common');
  const cancelRef = React.useRef<HTMLButtonElement>(null);
  const [pendingAction, setPendingAction] = React.useState<PendingAction | null>(null);
  const [invalidCode, setInvalidCode] = React.useState<QuickCostFieldCode | null>(null);

  const state = entry.conflictState;
  // The profile to update; null when the option is not offered, so neither the
  // profile nor the preview is fetched.
  const profileId =
    state?.canUpdateProfile === true ? (state.conflict.profileIds[0] ?? null) : null;
  const profileQuery = useCostProfile(profileId === null ? null : orgId, profileId);
  const change: TodayOrderImpactChange | null =
    profileId === null
      ? null
      : {
          kind: 'COST_PROFILE_EDIT',
          profileId,
          ...(originVariantId === undefined ? {} : { originVariantId }),
        };
  const impactQuery = useTodayOrderImpact(change === null ? null : { orgId, storeId, change });

  const busy = entry.isBusy;
  // Offline both write buttons are disabled (the note says why); Cancel stays enabled.
  const isOnline = useIsOnline();
  // A profile that could not be read is not offered for an update: the dialog could not
  // name it or show its amount. A failed background refetch keeps the profile already read.
  const profileReadFailed = profileQuery.isError && profileQuery.data === undefined;
  const canUpdateProfile = profileId !== null && !profileReadFailed;
  const profileName = profileQuery.data?.name ?? null;

  /**
   * The description under the title. SINGLE names the profile when the update
   * is offered (null until the profile has loaded), else uses the no-update text;
   * PRODUCT and BULK count the conflicting targets when the API sent the count,
   * else use the count-free text.
   */
  function describeConflict(): string | null {
    if (state === null) return null;
    const count = state.conflict.conflictingVariantCount;
    switch (mode) {
      case 'SINGLE':
        if (!canUpdateProfile) {
          return t('single.descriptionNoUpdate', { count: state.conflict.profileIds.length });
        }
        return profileName === null ? null : t('single.description', { name: profileName });
      case 'PRODUCT':
        return count === null ? t('descriptionNoCount') : t('product.description', { count });
      case 'BULK':
        return count === null ? t('descriptionNoCount') : t('bulk.description', { count });
      default: {
        const _exhaustive: never = mode;
        throw new Error(`Unhandled quick cost entry mode: ${_exhaustive}`);
      }
    }
  }

  const description = describeConflict();
  const showDescriptionSkeleton =
    description === null && canUpdateProfile && profileQuery.isPending;

  async function handleOnlyThese(): Promise<void> {
    if (state === null) return;
    // Read before the write: on VAT_REQUIRED the entry has already dropped the
    // conflict and the owner unmounts this dialog.
    const { input } = state;
    const profileIds = [...state.conflict.profileIds];
    setInvalidCode(null);
    setPendingAction('DETACH');
    const result = await entry.resolveWithOnlyTheseProducts();
    setPendingAction(null);
    switch (result.status) {
      case 'VAT_REQUIRED':
        onVatRequired(input, result.detachedProfileIds ?? profileIds);
        return;
      case 'INVALID':
        setInvalidCode(result.code);
        return;
      case 'SAVED':
      case 'CONFLICT':
      case 'FAILED':
        // SAVED and CONFLICT: the entry updated the conflict. FAILED: the global
        // toast has fired and the dialog stays for another try.
        return;
      default: {
        const _exhaustive: never = result;
        throw new Error(`Unhandled quick cost result: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  async function handleUpdateProfile(): Promise<void> {
    setInvalidCode(null);
    setPendingAction('UPDATE');
    await entry.resolveWithProfileUpdate();
    setPendingAction(null);
  }

  return (
    <Dialog
      open={state !== null}
      onOpenChange={(open) => {
        // Escape and the close button ask for a close too; a write in flight
        // settles first, as the disabled buttons say.
        if (!open && !busy) entry.dismissConflict();
      }}
    >
      <DialogContent
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelRef.current?.focus();
        }}
        onCloseAutoFocus={onCloseAutoFocus}
        // Without a description (the profile still loading) the dialog is
        // described by nothing rather than a missing id.
        {...(description === null ? { 'aria-describedby': undefined } : {})}
      >
        <DialogHeader>
          {/* The single title counts the variant's purchase profiles; the other titles ignore
              the count. The closing frame has no state left, so it keeps the singular. */}
          <DialogTitle>
            {t(TITLE_KEY[mode], { count: state?.conflict.profileIds.length ?? 1 })}
          </DialogTitle>
          {description !== null ? <DialogDescription>{description}</DialogDescription> : null}
          {showDescriptionSkeleton ? <Skeleton className="h-4 w-4/5" /> : null}
        </DialogHeader>

        {canUpdateProfile ? (
          <div className="border-border gap-2xs p-sm flex min-w-0 flex-col rounded-md border text-sm">
            {profileQuery.isPending ? <Skeleton className="h-4 w-1/2" /> : null}
            {profileQuery.data !== undefined ? (
              <p className="text-foreground font-medium break-words">
                {t('profileCurrent', {
                  name: profileQuery.data.name,
                  amount: formatCurrency(profileQuery.data.amountGross),
                })}
              </p>
            ) : null}
            <UpdateProfileImpactLines query={impactQuery} />
            {profileQuery.data !== undefined ? (
              <p className="text-muted-foreground">
                {t('profileVatUnchanged', { rate: profileQuery.data.vatRate })}
              </p>
            ) : null}
          </div>
        ) : null}

        {invalidCode !== null ? (
          <p role="alert" className="text-destructive text-sm">
            {tErrors(invalidCode)}
          </p>
        ) : null}

        <OfflineSendNote />

        <DialogFooter>
          <Button
            ref={cancelRef}
            type="button"
            variant="ghost"
            disabled={busy}
            onClick={entry.dismissConflict}
          >
            {tCommon('cancel')}
          </Button>
          {canUpdateProfile ? (
            <Button
              type="button"
              variant="outline"
              // The dialog is this update's only confirmation: it waits until the profile's
              // name and amount, and the preview's answer (lines or unknown text), are on screen.
              disabled={
                busy || !isOnline || profileQuery.data === undefined || impactQuery.isPending
              }
              loading={pendingAction === 'UPDATE'}
              onClick={() => void handleUpdateProfile()}
            >
              {t('updateProfile')}
            </Button>
          ) : null}
          <Button
            type="button"
            disabled={busy || !isOnline}
            loading={pendingAction === 'DETACH'}
            onClick={() => void handleOnlyThese()}
          >
            {mode === 'SINGLE' ? t('onlyThis') : t('writeToAll')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// --- Parts ---

const TITLE_KEY: Record<QuickCostEntryMode, 'single.title' | 'product.title' | 'bulk.title'> = {
  SINGLE: 'single.title',
  PRODUCT: 'product.title',
  BULK: 'bulk.title',
};

/**
 * What updating the profile reaches: the variants on the profile (this product
 * included: `linkedVariantCount`, sizes counted one by one, with the ones not on sale
 * stated from `linkedNotOnSaleVariantCount`) and today's orders.
 * A failed preview says the reach is unknown; the option stays available.
 */
function UpdateProfileImpactLines({
  query,
}: {
  query: UseQueryResult<TodayOrderImpact>;
}): React.ReactNode {
  const t = useTranslations('costs.quickConflict');
  const tImpact = useTranslations('todayImpact');
  const tEditConfirm = useTranslations('costs.editConfirm');
  if (query.isPending) return <Skeleton label={tImpact('loading')} className="h-4 w-2/3" />;
  if (query.isError) {
    return <p className="text-muted-foreground">{tEditConfirm('unknownDescription')}</p>;
  }
  return (
    <>
      <p className="text-foreground">
        {t('updateProfileImpact', {
          count: query.data.linkedVariantCount,
          notOnSale: query.data.linkedNotOnSaleVariantCount,
        })}
      </p>
      <p className="text-muted-foreground">
        {tImpact('note', { count: query.data.recalculatedOrderCount })}
      </p>
    </>
  );
}
