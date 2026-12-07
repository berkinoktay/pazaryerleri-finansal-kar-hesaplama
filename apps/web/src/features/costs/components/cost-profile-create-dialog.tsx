'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { useTodayImpactGate } from '@/lib/today-order-impact/use-today-impact-gate';

import type {
  CostProfile,
  CostProfileType,
  UpdateCostProfileInput,
} from '../types/cost-profile.types';
import { useCreateCostProfile } from '../hooks/use-create-cost-profile';
import { useUpdateCostProfile } from '../hooks/use-update-cost-profile';
import { pricedFieldsChanged } from '../lib/priced-fields-changed';
import type { CostProfileFormValues } from '../validation/cost-profile.schema';

import {
  CostProfileEditImpactNote,
  CostProfileForm,
  profileToFormValues,
} from './cost-profile-form';

interface CostProfileCreateDialogProps {
  orgId: string;
  /**
   * The store a NEW profile is created under (cost profiles are store-scoped).
   * Required for the create path; unused when editing (storeId is immutable).
   */
  storeId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * When set, the dialog acts as an edit dialog, pre-filling the form with the
   * profile's current values and calling PATCH instead of POST on submit.
   */
  editProfile?: CostProfile | null;
  /**
   * Called with the created or updated profile after a successful submit.
   * Useful for auto-attaching the new profile (PR 9 inline-create flow).
   */
  onSuccess?: (profile: CostProfile) => void;
  /**
   * Creates a profile of this type with the type select hidden (a cost popover
   * section: name, amount and VAT only). Ignored when editing.
   */
  presetType?: CostProfileType;
}

/**
 * Dialog wrapping `CostProfileForm` for both create and edit flows.
 *
 * - Create: opened from the Costs page CTA or the cost-cell popover "+ Yeni"
 * - Edit: opened from the table row actions "Düzenle"
 *
 * On success, closes itself and calls `onSuccess(profile)` if provided.
 * No custom onError — the global QueryProvider error pipeline handles toasting.
 *
 * Edit mode shows, while the amount, VAT or type differs from the saved
 * profile, how many of today's orders the save recalculates. An
 * amount, VAT or type change of a profile that another product also uses asks
 * first (the impact dialog opens over this one, which stays open on cancel); a
 * name-only or note-only save never asks.
 */
export function CostProfileCreateDialog({
  orgId,
  storeId,
  open,
  onOpenChange,
  editProfile,
  onSuccess,
  presetType,
}: CostProfileCreateDialogProps): React.ReactElement {
  const t = useTranslations('costs');
  const isEditing = editProfile !== null && editProfile !== undefined;

  const createMutation = useCreateCostProfile();
  const updateMutation = useUpdateCostProfile();
  // Profiles are store-scoped: an edit previews the profile's own store. The
  // fallback is never sent (the gate runs only for an edit).
  const editGate = useTodayImpactGate({ orgId, storeId: editProfile?.storeId ?? storeId });
  const editGateBusy = editGate.isChecking || editGate.pending !== null;
  // The preview failed, so whether another product shares the cost is unknown.
  const editImpactUnknown = editGate.pending?.preview.status === 'failed';

  const isSubmitting = createMutation.isPending || updateMutation.isPending || editGateBusy;

  function handleOpenChange(next: boolean) {
    // Closing while a priced edit is still being checked drops that save.
    if (!next && editGate.isChecking && editGate.pending === null) editGate.cancel();
    onOpenChange(next);
  }

  // A priced change asks first when another product uses the profile. Once
  // the dialog is up the save runs from its confirm, and a rejection there
  // keeps the dialog open.
  async function savePricedEdit(profile: CostProfile, body: UpdateCostProfileInput) {
    try {
      await editGate.run({
        change: { kind: 'COST_PROFILE_EDIT', profileId: profile.id },
        policy: 'WHEN_SHARED',
        action: async () => {
          const updated = await updateMutation.mutateAsync({
            orgId,
            profileId: profile.id,
            body,
          });
          onOpenChange(false);
          onSuccess?.(updated);
        },
      });
    } catch {
      // A save run at once failed: the global MutationCache onError has
      // already toasted it; the form stays open with the typed values.
    }
  }

  function handleSubmit(values: CostProfileFormValues) {
    // The form uses `note: string | null` to distinguish "cleared" from
    // "untouched"; the API omits the field entirely for null.
    const apiBody = {
      ...values,
      note: values.note !== null ? values.note : undefined,
    };

    if (isEditing && editProfile !== null && editProfile !== undefined) {
      if (editGateBusy) return;
      if (pricedFieldsChanged(editProfile, values)) {
        void savePricedEdit(editProfile, apiBody);
        return;
      }
      updateMutation.mutate(
        { orgId, profileId: editProfile.id, body: apiBody },
        {
          onSuccess: (updated) => {
            onOpenChange(false);
            onSuccess?.(updated);
          },
        },
      );
    } else {
      createMutation.mutate(
        { orgId, body: { ...apiBody, storeId } },
        {
          onSuccess: (created) => {
            onOpenChange(false);
            onSuccess?.(created);
          },
        },
      );
    }
  }

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent className="max-w-modal">
          <DialogHeader>
            <DialogTitle>{isEditing ? editProfile?.name : t('createDialog.title')}</DialogTitle>
            <DialogDescription>
              {isEditing ? t('form.fields.note') : t('createDialog.description')}
            </DialogDescription>
          </DialogHeader>

          <CostProfileForm
            initialValues={
              isEditing && editProfile !== null ? profileToFormValues(editProfile) : undefined
            }
            onSubmit={handleSubmit}
            onCancel={() => handleOpenChange(false)}
            isSubmitting={isSubmitting}
            {...(!isEditing && presetType !== undefined ? { lockedType: presetType } : {})}
            footerNote={
              editProfile !== null && editProfile !== undefined ? (
                <CostProfileEditImpactNote orgId={orgId} profile={editProfile} />
              ) : undefined
            }
          />
        </DialogContent>
      </Dialog>

      <TodayImpactConfirm
        gate={editGate}
        title={editImpactUnknown ? t('editConfirm.unknownTitle') : t('editConfirm.title')}
        description={
          editImpactUnknown ? t('editConfirm.unknownDescription') : t('editConfirm.description')
        }
        confirmLabel={t('editConfirm.confirm')}
        tone="default"
      />
    </>
  );
}
