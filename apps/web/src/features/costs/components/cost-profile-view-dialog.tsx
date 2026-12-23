'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

import type { CostProfile } from '../types/cost-profile.types';

import { CostProfileHistoryDisclosure } from './cost-profile-history-disclosure';
import { CostProfileReadOnlyFields } from './cost-profile-read-only-fields';

export interface CostProfileViewDialogProps {
  orgId: string;
  profile: CostProfile;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Passed to the dialog content: where the focus goes when the dialog closes. The dialog has
   * no trigger of its own, so without it the focus would fall to the body.
   */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * A cost profile's saved values and price history as text, with nothing to edit or save.
 *
 * Never taller than the screen, like the edit dialog: the header and the close button stay, and
 * the values scroll under them once the history is open.
 *
 * @useWhen showing a whole cost profile to a reader who cannot edit it (use CostProfileCreateDialog with editProfile for a writer)
 */
export function CostProfileViewDialog({
  orgId,
  profile,
  open,
  onOpenChange,
  onCloseAutoFocus,
}: CostProfileViewDialogProps): React.ReactElement {
  const t = useTranslations('costs.panel');
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-w-modal max-h-modal-tall flex flex-col"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        <DialogHeader className="shrink-0">
          {/* The end padding keeps the badge clear of the close button. */}
          <div className="gap-xs pr-xl flex flex-wrap items-center">
            <DialogTitle>{t('viewTitle')}</DialogTitle>
            {profile.archivedAt !== null ? (
              <Badge tone="warning" size="sm">
                {t('archivedBadge')}
              </Badge>
            ) : null}
          </div>
          <DialogDescription>{t('viewDescription')}</DialogDescription>
        </DialogHeader>

        {/* The scroll box clips at its edge: the padding (taken back by the margin) keeps the
            focus ring of the history section whole. A long name or note without spaces breaks
            instead of widening the box. */}
        <div className="-m-2xs p-2xs gap-md flex min-h-0 flex-1 flex-col overflow-y-auto break-words">
          <CostProfileReadOnlyFields profile={profile} />
          <CostProfileHistoryDisclosure orgId={orgId} profileId={profile.id} />
        </div>
      </DialogContent>
    </Dialog>
  );
}
