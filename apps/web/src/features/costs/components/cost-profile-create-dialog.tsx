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
import { returnFocusOnClose } from '@/lib/is-focus-lost';
import { useTodayImpactGate } from '@/lib/today-order-impact/use-today-impact-gate';

import {
  isPurchaseProfile,
  type CostProfile,
  type CostProfileType,
  type UpdateCostProfileInput,
} from '../types/cost-profile.types';
import { useCreateCostProfile } from '../hooks/use-create-cost-profile';
import { useUpdateCostProfile } from '../hooks/use-update-cost-profile';
import { chargeBasisToSend } from '../lib/charge-basis';
import { isFinalCostWriteRefusal } from '../lib/cost-write-refusal';
import { pricedFieldsChanged } from '../lib/priced-fields-changed';
import { editedNote } from '../lib/edited-note';
import type { CostProfileFormValues } from '../validation/cost-profile.schema';

import {
  CostProfileEditImpactNote,
  CostProfileForm,
  profileToFormValues,
  type CostProfileFormSubmitHelpers,
} from './cost-profile-form';

/** The create dialog's title and description keys (under `costs`), one pair per origin. */
const CREATE_DIALOG_COPY = {
  // The cost profiles panel: any type.
  any: { title: 'createDialog.title', description: 'createDialog.description' },
  // A cost popover's purchase section: a product cost profile.
  purchase: {
    title: 'createDialog.purchaseTitle',
    description: 'createDialog.purchaseDescription',
  },
  // A cost popover's extra expenses section.
  extra: { title: 'createDialog.extraTitle', description: 'createDialog.extraDescription' },
} as const;

type CreateDialogCopy = (typeof CREATE_DIALOG_COPY)[keyof typeof CREATE_DIALOG_COPY];

/** The create dialog's copy for the type it was opened with, if any. */
function createDialogCopy(presetType: CostProfileType | undefined): CreateDialogCopy {
  if (presetType === undefined) return CREATE_DIALOG_COPY.any;
  return isPurchaseProfile({ type: presetType })
    ? CREATE_DIALOG_COPY.purchase
    : CREATE_DIALOG_COPY.extra;
}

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
   * Creates a profile of this role with the role field hidden (a cost popover
   * section: name, amount and VAT, and how an extra expense is charged). Ignored when
   * editing.
   */
  presetType?: CostProfileType;
  /**
   * How many units of the new purchase cost profile the caller links the product with. Only
   * named in the description, since the amount entered here is the amount of one unit.
   */
  linkQuantity?: number;
  /**
   * Rendered inside the form, above its Cancel and Save buttons (the price history of the
   * edited profile). It may grow: the form scrolls inside the dialog.
   */
  extraSection?: React.ReactNode;
  /**
   * Passed to the dialog content: where the focus goes when the dialog closes. A dialog
   * opened without a trigger of its own (a row action, a cost popover footer) would leave
   * it on the body: call `event.preventDefault()` and focus the control the flow started
   * from. A confirmed priced edit, which closes this dialog, hands its close to it as well.
   */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Dialog wrapping `CostProfileForm` for both create and edit flows.
 *
 * - Create: opened from the cost profiles panel or a cost popover's footer
 * - Edit: opened from a row of the cost profiles panel
 *
 * On success, closes itself and calls `onSuccess(profile)` if provided.
 * No custom toast: the global QueryProvider error pipeline toasts a failed save.
 * A save the API refused field by field (a 422, which the pipeline does not toast)
 * shows each message under its field and keeps the dialog open.
 *
 * Edit mode shows the profile's role read-only (it is fixed at creation) and,
 * while the amount, the VAT or how the expense is charged differs from the saved
 * profile, how many of today's orders the save recalculates. Such a change of a
 * profile that another product also uses asks first (the impact dialog opens over
 * this one, which stays open on cancel); a name-only or note-only save never asks.
 * An unchanged save is still sent: the cached profile may be stale, so only the API
 * judges it, and it answers an unchanged patch without a version or a recompute.
 *
 * The dialog is never taller than the screen: the header and its close button stay, and the
 * form scrolls under them, so an open `extraSection` or a short phone screen never pushes the
 * fields or the buttons out of reach.
 */
export function CostProfileCreateDialog({
  orgId,
  storeId,
  open,
  onOpenChange,
  editProfile,
  onSuccess,
  presetType,
  linkQuantity,
  extraSection,
  onCloseAutoFocus,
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

  // The form's save button: a cancelled priced-edit confirm hands the focus back to it.
  const submitRef = React.useRef<HTMLButtonElement | null>(null);
  // Set once the confirmed priced edit has saved (which closes this dialog too); reset when
  // a priced edit starts. Read only in the confirm's close handler.
  const editSavedRef = React.useRef(false);

  function handleOpenChange(next: boolean) {
    // A save already sent keeps the dialog open until it answers: its success closes the
    // dialog, which could be another profile's by then.
    if (!next && (createMutation.isPending || updateMutation.isPending)) return;
    // Closing while a priced edit is still being checked drops that save.
    if (!next && editGate.isChecking && editGate.pending === null) editGate.cancel();
    onOpenChange(next);
  }

  // A priced change asks first when another product uses the profile. Once
  // the dialog is up the save runs from its confirm. A refusal that a retry cannot
  // change (a 4xx other than 429) closes the confirm, shows any field message in the
  // form and keeps this dialog open with the typed values; any other failure keeps the
  // confirm open for a retry.
  async function savePricedEdit(
    profile: CostProfile,
    body: UpdateCostProfileInput,
    helpers: CostProfileFormSubmitHelpers,
  ) {
    editSavedRef.current = false;
    try {
      await editGate.run({
        change: { kind: 'COST_PROFILE_EDIT', profileId: profile.id },
        policy: 'WHEN_SHARED',
        action: async () => {
          let updated: CostProfile;
          try {
            updated = await updateMutation.mutateAsync({
              orgId,
              profileId: profile.id,
              body,
            });
          } catch (error) {
            if (!isFinalCostWriteRefusal(error)) throw error;
            helpers.showServerFieldErrors(error);
            return;
          }
          editSavedRef.current = true;
          onOpenChange(false);
          onSuccess?.(updated);
        },
      });
    } catch {
      // A save run at once failed in a way a retry may change: the global
      // MutationCache onError has already toasted it; the form stays open with
      // the typed values.
    }
  }

  /**
   * The priced-edit confirm closed. It is a sibling of this dialog, not a child, and has no
   * trigger of its own. Saved: this dialog closes as well, so the focus goes where the
   * dialog's own close sends it. Cancelled: this dialog stays open and its save button
   * takes the focus back. Both run only while the focus is lost, so whichever close runs
   * first wins and the other leaves it alone.
   */
  function handleEditConfirmCloseAutoFocus(event: Event): void {
    if (!editSavedRef.current) {
      returnFocusOnClose(event, submitRef.current);
      return;
    }
    if (onCloseAutoFocus === undefined) {
      event.preventDefault();
      return;
    }
    onCloseAutoFocus(event);
  }

  function handleSubmit(values: CostProfileFormValues, helpers: CostProfileFormSubmitHelpers) {
    // A field the API refused shows its message under that field; the dialog stays open
    // with the typed values.
    const showFieldErrors = (error: unknown): void => {
      helpers.showServerFieldErrors(error);
    };

    if (isEditing && editProfile !== null && editProfile !== undefined) {
      if (editGateBusy) return;
      // Written field by field: the role is fixed at creation and is never sent. A cleared
      // note is sent as null, which clears the saved one. The basis is sent only when it was
      // changed here: the PATCH keeps an omitted field, and the loaded one may be out of date,
      // so sending it could undo a change made elsewhere without asking.
      const editBody: UpdateCostProfileInput = {
        name: values.name,
        chargeBasis:
          values.chargeBasis === editProfile.chargeBasis
            ? undefined
            : chargeBasisToSend(editProfile.type, values.chargeBasis),
        amountGross: values.amountGross,
        vatRate: values.vatRate,
        note: editedNote(values.note),
      };
      if (pricedFieldsChanged(editProfile, values)) {
        void savePricedEdit(editProfile, editBody, helpers);
        return;
      }
      updateMutation.mutate(
        { orgId, profileId: editProfile.id, body: editBody },
        {
          onSuccess: (updated) => {
            onOpenChange(false);
            onSuccess?.(updated);
          },
          onError: showFieldErrors,
        },
      );
    } else {
      // A new profile without a note (an empty or whitespace one included) leaves the field
      // out, and so does a product cost for the basis.
      const createBody = {
        ...values,
        chargeBasis: chargeBasisToSend(values.type, values.chargeBasis),
        note: editedNote(values.note) ?? undefined,
        storeId,
      };
      createMutation.mutate(
        { orgId, body: createBody },
        {
          onSuccess: (created) => {
            onOpenChange(false);
            onSuccess?.(created);
          },
          onError: showFieldErrors,
        },
      );
    }
  }

  // A new profile's title and description follow where the dialog was opened from.
  const createCopy = createDialogCopy(presetType);
  const createDescription =
    linkQuantity === undefined
      ? t(createCopy.description)
      : t('createDialog.purchaseQuantityDescription', { count: linkQuantity });

  return (
    <>
      <Dialog open={open} onOpenChange={handleOpenChange}>
        <DialogContent
          className="max-w-modal max-h-modal-tall flex flex-col"
          onCloseAutoFocus={onCloseAutoFocus}
        >
          <DialogHeader className="shrink-0">
            <DialogTitle>{isEditing ? editProfile?.name : t(createCopy.title)}</DialogTitle>
            <DialogDescription>
              {isEditing ? t('createDialog.editDescription') : createDescription}
            </DialogDescription>
          </DialogHeader>

          {/* The scroll box clips at its edge: the padding (taken back by the margin) keeps the
              focus ring of a full-width field whole. */}
          <div className="-m-2xs p-2xs min-h-0 flex-1 overflow-y-auto">
            <CostProfileForm
              initialValues={
                isEditing && editProfile !== null ? profileToFormValues(editProfile) : undefined
              }
              onSubmit={handleSubmit}
              onCancel={() => handleOpenChange(false)}
              isSubmitting={isSubmitting}
              submitRef={submitRef}
              {...(!isEditing && presetType !== undefined ? { lockedType: presetType } : {})}
              {...(editProfile !== null && editProfile !== undefined
                ? { savedType: editProfile.type }
                : {})}
              footerNote={
                editProfile !== null && editProfile !== undefined ? (
                  <CostProfileEditImpactNote orgId={orgId} profile={editProfile} />
                ) : undefined
              }
              beforeActions={extraSection}
            />
          </div>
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
        onCloseAutoFocus={handleEditConfirmCloseAutoFocus}
      />
    </>
  );
}
