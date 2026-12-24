'use client';

import * as React from 'react';

import { CostProfileCreateDialog } from '@/features/costs/components/cost-profile-create-dialog';
import { useAttachCostProfiles } from '@/features/costs/hooks/use-attach-cost-profiles';
import type { CostProfile, CostProfileType } from '@/features/costs/types/cost-profile.types';

export interface CostCellCreateBridgeProps {
  orgId: string;
  /** Store the new profile is created under — the variant's store (store-scoped). */
  storeId: string;
  variantId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Called after the new profile is attached to the variant; never on error.
   * Lets an outside caller (e.g. live performance) refresh its own queries.
   * Fires even if the popover unmounts before the request settles.
   */
  onChanged?: () => void;
  /**
   * The type of the new profile, chosen by the popover section that opened the
   * dialog (purchase cost or extra expense). The dialog then hides its role choice.
   */
  presetType?: CostProfileType;
  /**
   * How many units of the new profile the variant contains; the server links it with 1 when
   * omitted. Only for a purchase cost profile: the server refuses it for an extra expense.
   */
  quantity?: number;
  /**
   * Passed to the dialog: where the focus goes when it closes. The popover that opened it
   * is already shut, so the popover's trigger takes it.
   */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Thin wrapper that opens `CostProfileCreateDialog` and on success
 * auto-attaches the newly created profile to the current variant.
 *
 * Flow:
 *   1. User clicks a "new profile" footer button in the cost-cell popover.
 *   2. Popover closes, this bridge opens the dialog.
 *   3. On dialog submit success → `useAttachCostProfiles` fires with the
 *      new profile id + current variant id (and the quantity, when one was typed
 *      in the popover), and grafts the created profile into the variant's cached
 *      attachments at once.
 *   4. Dialog closes. Cache for `costsKeys.variantAttachments(variantId)`
 *      is invalidated by the attach hook, refreshing the popover on next open.
 *
 * Lives in the `costs` feature — cost-profile attach/create is a costs-domain
 * primitive consumed cross-feature (products cost cell, live-performance
 * missing-cost). See scripts/audit-feature-boundaries.config.ts (`costs` allow).
 */
export function CostCellCreateBridge({
  orgId,
  storeId,
  variantId,
  open,
  onOpenChange,
  onChanged,
  presetType,
  quantity,
  onCloseAutoFocus,
}: CostCellCreateBridgeProps): React.ReactElement {
  const attachMutation = useAttachCostProfiles({ onSuccess: onChanged });

  function handleSuccess(profile: CostProfile) {
    attachMutation.mutate({
      orgId,
      profileIds: [profile.id],
      variantIds: [variantId],
      ...(quantity === undefined ? {} : { quantity }),
      optimisticProfiles: [profile],
    });
  }

  return (
    <CostProfileCreateDialog
      orgId={orgId}
      storeId={storeId}
      open={open}
      onOpenChange={onOpenChange}
      onSuccess={handleSuccess}
      onCloseAutoFocus={onCloseAutoFocus}
      {...(presetType === undefined ? {} : { presetType })}
      {...(quantity === undefined ? {} : { linkQuantity: quantity })}
    />
  );
}
