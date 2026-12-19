'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

import type { BulkDesiMutation } from '../hooks/use-bulk-update-variant-dimensional-weight';

import { BulkDesiForm } from './bulk-desi-form';

export interface BulkDesiDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orgId: string;
  storeId: string;
  variantIds: string[];
  /** The bulk desi save, owned by the host bar (see the component doc). */
  mutation: BulkDesiMutation;
  /** Closes the host bulk-action selection (table.rowSelection) on success. */
  onClearSelection: () => void;
  /**
   * Passed to DialogContent. The dialog has no trigger, so its close would drop the focus on
   * the body: the host calls `event.preventDefault()` and focuses the control it opened from.
   */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Dialog launched from the bulk action bar's "Desi" action.
 *
 * Two operations in one surface (both in BulkDesiForm):
 *   - Primary: apply a single desi value to all selected variants.
 *   - Secondary: clear the override on all selected variants and fall back to
 *     each variant's marketplace-synced value.
 *
 * The parent opens this dialog through `open` (there is no DialogTrigger).
 * The form's draft lives inside DialogContent, which unmounts on close, so a
 * typed value or an inline error never survives into the next opening. The
 * mutation is owned by the bulk bar, which stays mounted for the whole save
 * and counts it as busy: dismissing the dialog mid-save still ends with the
 * toast and the cleared selection, and no bar action can reopen a dialog or
 * clear the selection until the save settles.
 */
export function BulkDesiDialog({
  open,
  onOpenChange,
  orgId,
  storeId,
  variantIds,
  mutation,
  onClearSelection,
  onCloseAutoFocus,
}: BulkDesiDialogProps): React.ReactElement {
  const t = useTranslations('products.bulkDesi');

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Default modal width: the footer's three nowrap buttons ("reset all",
          cancel, apply) do not fit the narrow single-field width and pushed
          the content out of the card. */}
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description', { count: variantIds.length })}</DialogDescription>
        </DialogHeader>
        <BulkDesiForm
          orgId={orgId}
          storeId={storeId}
          variantIds={variantIds}
          mutation={mutation}
          inputId="bulk-desi-input"
          allowClearAll
          showHelp
          tooManyMessage={(limit) => t('tooMany', limit)}
          onDone={() => {
            onOpenChange(false);
            onClearSelection();
          }}
          onCancel={() => onOpenChange(false)}
        />
      </DialogContent>
    </Dialog>
  );
}
