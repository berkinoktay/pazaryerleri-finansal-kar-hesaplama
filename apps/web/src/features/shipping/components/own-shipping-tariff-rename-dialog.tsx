'use client';

import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { toast } from 'sonner';

import { UPLOAD_NAME_MAX_LENGTH } from '@pazarsync/utils';

import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

import { useOwnTariffIssueMessage } from '../hooks/use-own-tariff-issue-message';
import { useRenameOwnShippingTariff } from '../hooks/use-rename-own-shipping-tariff';
import { ownTariffIssues } from '../lib/own-tariff-issues';

export interface OwnShippingTariffRenameDialogProps {
  orgId: string;
  storeId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The current version's title; prefills the input. */
  currentTitle: string | null;
}

const TITLE_INPUT_ID = 'own-tariff-rename-title';

/**
 * Rename dialog of the own shipping tariff. Saving an emptied title clears it (`null`). A
 * `422` title issue is shown under the input (the global pipeline leaves `VALIDATION_ERROR`
 * alone); any other refusal is toasted globally and the dialog stays open. A success toasts
 * and closes.
 */
export function OwnShippingTariffRenameDialog({
  orgId,
  storeId,
  open,
  onOpenChange,
  currentTitle,
}: OwnShippingTariffRenameDialogProps): React.ReactElement {
  const t = useTranslations('shipping.settings.ownTariff');
  const rename = useRenameOwnShippingTariff(orgId, storeId);

  const handleOpenChange = (next: boolean): void => {
    if (!next && rename.isPending) return;
    if (!next) rename.reset();
    onOpenChange(next);
  };

  const handleSubmit = (title: string | null): void => {
    rename.mutate(title, {
      onSuccess: () => {
        toast.success(t('toasts.renamed'));
        rename.reset();
        onOpenChange(false);
      },
    });
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      {/* No description: the title and the labelled input say it all. */}
      <DialogContent aria-describedby={undefined}>
        <DialogHeader>
          <DialogTitle>{t('renameDialog.title')}</DialogTitle>
        </DialogHeader>
        {/* Mounted with the content, so every opening starts from the current title. */}
        <RenameForm
          currentTitle={currentTitle}
          submitting={rename.isPending}
          error={rename.error}
          onResetError={rename.reset}
          onSubmit={handleSubmit}
        />
      </DialogContent>
    </Dialog>
  );
}

interface RenameFormProps {
  currentTitle: string | null;
  submitting: boolean;
  error: Error | null;
  onResetError: () => void;
  onSubmit: (title: string | null) => void;
}

function RenameForm({
  currentTitle,
  submitting,
  error,
  onResetError,
  onSubmit,
}: RenameFormProps): React.ReactElement {
  const t = useTranslations('shipping.settings.ownTariff');
  const issueMessage = useOwnTariffIssueMessage();
  // The title the form opened with, frozen at mount, so a refetch that lands while the dialog
  // is open never turns the untouched input into a change.
  const [initialTitle] = useState(currentTitle ?? '');
  const [title, setTitle] = useState(initialTitle);

  // The PATCH body has only `title`, so every field issue belongs under the input.
  const titleError = ownTariffIssues(error).map(issueMessage).join(' ');
  // Compared trimmed: a whitespace-only difference is no rename.
  const unchanged = title.trim() === initialTitle.trim();

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (unchanged) return;
    onSubmit(title.trim() === '' ? null : title);
  };

  return (
    <form noValidate onSubmit={handleSubmit} className="gap-md flex flex-col">
      <div className="gap-2xs flex flex-col">
        <Label htmlFor={TITLE_INPUT_ID}>{t('tariffName')}</Label>
        <Input
          id={TITLE_INPUT_ID}
          value={title}
          placeholder={t('uploadDialog.titlePlaceholder')}
          // Mirrors the API's name limit for UX only; the API validates.
          maxLength={UPLOAD_NAME_MAX_LENGTH}
          disabled={submitting}
          invalid={titleError !== ''}
          aria-describedby={titleError !== '' ? `${TITLE_INPUT_ID}-error` : undefined}
          onChange={(event) => {
            setTitle(event.target.value);
            // Only a shown title issue is cleared by typing; any other error stays as it is.
            if (titleError !== '') onResetError();
          }}
        />
        {titleError !== '' ? (
          <p id={`${TITLE_INPUT_ID}-error`} className="text-destructive text-xs">
            {titleError}
          </p>
        ) : null}
      </div>

      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="ghost" disabled={submitting}>
            {t('renameDialog.cancel')}
          </Button>
        </DialogClose>
        <Button type="submit" disabled={unchanged} loading={submitting}>
          {t('renameDialog.submit')}
        </Button>
      </DialogFooter>
    </form>
  );
}
