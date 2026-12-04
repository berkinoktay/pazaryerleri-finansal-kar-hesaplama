'use client';

import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { toast } from 'sonner';

import {
  OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS,
  UPLOAD_NAME_MAX_LENGTH,
  WORKBOOK_UPLOAD_MAX_BYTES,
  WORKBOOK_UPLOAD_MAX_MB,
} from '@pazarsync/utils';

import { FileUpload } from '@/components/patterns/file-upload';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ApiError, PAYLOAD_TOO_LARGE } from '@/lib/api-error';

import { useImportOwnShippingTariff } from '../hooks/use-import-own-shipping-tariff';
import { useOwnTariffIssueMessage } from '../hooks/use-own-tariff-issue-message';
import { groupOwnTariffIssues, ownTariffIssues } from '../lib/own-tariff-issues';
import type { ImportOwnShippingTariffInput } from '../types/shipping.types';

export interface OwnShippingTariffUploadDialogProps {
  orgId: string;
  storeId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The current version's title; prefills the title input. */
  currentTitle: string | null;
}

const TITLE_INPUT_ID = 'own-tariff-upload-title';

/**
 * Upload dialog of the own shipping tariff: the filled-in workbook plus an optional title.
 * A refused file stays in the dialog with its issues inline (the row issues listed with their
 * spreadsheet row numbers, a file issue at the file input, a title issue under the title);
 * any other refusal is toasted by the global pipeline and the dialog stays open. A success
 * toasts and closes.
 */
export function OwnShippingTariffUploadDialog({
  orgId,
  storeId,
  open,
  onOpenChange,
  currentTitle,
}: OwnShippingTariffUploadDialogProps): React.ReactElement {
  const t = useTranslations('shipping.settings.ownTariff');
  const importTariff = useImportOwnShippingTariff(orgId, storeId);

  const handleOpenChange = (next: boolean): void => {
    // A close request waits for the upload: closing resets the mutation and drops its result.
    if (!next && importTariff.isPending) return;
    if (!next) importTariff.reset();
    onOpenChange(next);
  };

  const handleSubmit = (input: ImportOwnShippingTariffInput): void => {
    importTariff.mutate(input, {
      onSuccess: () => {
        toast.success(t('toasts.saved'));
        importTariff.reset();
        onOpenChange(false);
      },
    });
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('uploadDialog.title')}</DialogTitle>
          <DialogDescription>{t('uploadDialog.description')}</DialogDescription>
        </DialogHeader>
        {/* Mounted with the content, so every opening starts from a clean form. */}
        <UploadForm
          currentTitle={currentTitle}
          submitting={importTariff.isPending}
          error={importTariff.error}
          onResetError={importTariff.reset}
          onSubmit={handleSubmit}
        />
      </DialogContent>
    </Dialog>
  );
}

interface UploadFormProps {
  currentTitle: string | null;
  submitting: boolean;
  error: Error | null;
  onResetError: () => void;
  onSubmit: (input: ImportOwnShippingTariffInput) => void;
}

function UploadForm({
  currentTitle,
  submitting,
  error,
  onResetError,
  onSubmit,
}: UploadFormProps): React.ReactElement {
  const t = useTranslations('shipping.settings.ownTariff');
  const tUpload = useTranslations('campaignUpload');
  const issueMessage = useOwnTariffIssueMessage();
  // The title the form opened with, frozen at mount: the dialog can open before the tariff
  // query resolves, and a title that lands later must not read as the seller's change (an
  // untouched empty input would then be sent as '' and wipe the stored title).
  const [initialTitle] = useState(currentTitle ?? '');
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState(initialTitle);
  // The refusal whose title issue the seller answered by editing the title. Only that issue is
  // hidden (resetting the mutation would drop the file and row issues too); keyed to the error
  // instance, so the next refusal's title issue shows again.
  const [titleIssueEditedFor, setTitleIssueEditedFor] = useState<Error | null>(null);

  const issues = groupOwnTariffIssues(ownTariffIssues(error));
  const tooLarge = error instanceof ApiError && error.code === PAYLOAD_TOO_LARGE;
  const fileIssueText = tooLarge
    ? tUpload('fileErrors.tooLarge', { maxMb: WORKBOOK_UPLOAD_MAX_MB })
    : issues.file.map(issueMessage).join(' ');
  const titleError =
    error !== null && error === titleIssueEditedFor ? '' : issues.title.map(issueMessage).join(' ');
  // The API stops at this many issues, so a list that reaches it may be cut short.
  const issuesTruncated = issues.rows.length >= OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS;

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>): void => {
    event.preventDefault();
    if (file === null) return;
    // Title rule of the import route: WITHOUT a `title` field the new version keeps the current
    // title, while a sent `title` replaces it and an empty one ('') clears it. So the field is
    // sent only when the seller changed the prefilled title (an emptied title included).
    onSubmit({ file, title: title === initialTitle ? undefined : title });
  };

  return (
    <form noValidate onSubmit={handleSubmit} className="gap-md flex flex-col">
      <FileUpload
        value={file}
        accept=".xlsx"
        maxSize={WORKBOOK_UPLOAD_MAX_BYTES}
        // The prompt and the wrong-type error speak in the page's own (informal) register; the
        // rest of the dropzone copy is shared with the campaign uploads.
        prompt={t('uploadDialog.dropPrompt')}
        hint={tUpload('hint', { maxMb: WORKBOOK_UPLOAD_MAX_MB })}
        ctaLabel={tUpload('cta')}
        errorWrongType={t('uploadDialog.fileWrongType')}
        errorTooLarge={tUpload('fileErrors.tooLarge', { maxMb: WORKBOOK_UPLOAD_MAX_MB })}
        removeLabel={tUpload('removeFile')}
        error={fileIssueText === '' ? null : fileIssueText}
        // Locked while the upload is in flight: a new or removed file resets the mutation.
        disabled={submitting}
        onChange={(next) => {
          setFile(next);
          onResetError();
        }}
      />

      <div className="gap-2xs flex flex-col">
        <Label htmlFor={TITLE_INPUT_ID}>{t('uploadDialog.titleLabel')}</Label>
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
            if (titleError !== '') setTitleIssueEditedFor(error);
          }}
        />
        {titleError !== '' ? (
          <p id={`${TITLE_INPUT_ID}-error`} className="text-destructive text-xs">
            {titleError}
          </p>
        ) : null}
      </div>

      {issues.rows.length > 0 ? (
        <Alert tone="destructive">
          <AlertTitle>{t('uploadDialog.errorsTitle')}</AlertTitle>
          <AlertDescription>
            <ul className="gap-3xs mt-2xs pl-md flex list-disc flex-col">
              {issues.rows.map((issue) => (
                <li key={`${issue.field}:${issue.code}`}>{issueMessage(issue)}</li>
              ))}
            </ul>
            {issuesTruncated ? (
              <p className="mt-2xs">
                {t('uploadDialog.errorsTruncated', {
                  count: OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS,
                })}
              </p>
            ) : null}
          </AlertDescription>
        </Alert>
      ) : null}

      <DialogFooter>
        <DialogClose asChild>
          <Button type="button" variant="ghost" disabled={submitting}>
            {t('uploadDialog.cancel')}
          </Button>
        </DialogClose>
        <Button type="submit" disabled={file === null} loading={submitting}>
          {t('uploadDialog.submit')}
        </Button>
      </DialogFooter>
    </form>
  );
}
