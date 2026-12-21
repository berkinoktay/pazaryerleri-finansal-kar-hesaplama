import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider } from 'next-intl';
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS } from '@pazarsync/utils';

import { OwnShippingTariffUploadDialog } from '@/features/shipping/components/own-shipping-tariff-upload-dialog';
import { FORMATS } from '@/i18n/formats';
import { QueryProvider } from '@/providers/query-provider';

import trMessages from '../../../../messages/tr.json';
import { problemApiError, validationApiError } from '../../../helpers/api-error';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { render, screen, waitFor, within } from '../../../helpers/render';

const { toastSuccess, toastError } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
}));

// The global error pipeline (mounted by the non-validation refusal test) toasts through sonner too.
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: toastError } }));

const T = trMessages.shipping.settings.ownTariff;

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '11111111-1111-1111-1111-111111111111';
const IMPORT_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/own-shipping-tariff/import`;
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const CURRENT_TITLE = 'XYZ Logistics';

const SAVED = {
  version: {
    id: '3b8f6a2e-1c4d-4e5f-8a9b-0c1d2e3f4a5b',
    version: 3,
    title: CURRENT_TITLE,
    effectiveFrom: '2026-11-30T09:15:00.000Z',
    createdAt: '2026-11-30T09:15:00.000Z',
  },
  vatRate: '20',
  rows: [{ desi: 1, priceNet: '45.5', priceGross: '54.6' }],
};

function respondWith(error: ReturnType<typeof validationApiError>): void {
  server.use(
    http.post(IMPORT_URL, () =>
      HttpResponse.json(error.problem, {
        status: error.status,
        headers: { 'content-type': 'application/problem+json' },
      }),
    ),
  );
}

/** `count` invalid-desi issues on consecutive spreadsheet rows, starting below the header. */
function desiIssues(count: number): Parameters<typeof validationApiError>[0] {
  return Array.from({ length: count }, (_, index) => ({
    field: `rows.${index + 2}.desi`,
    code: 'OWN_TARIFF_DESI_INVALID',
    meta: { row: index + 2, max: 1000 },
  }));
}

function renderDialog(currentTitle: string | null = CURRENT_TITLE) {
  const onOpenChange = vi.fn();
  const view = render(
    <OwnShippingTariffUploadDialog
      orgId={ORG_ID}
      storeId={STORE_ID}
      open
      onOpenChange={onOpenChange}
      currentTitle={currentTitle}
    />,
  );
  return { ...view, onOpenChange };
}

// The campaign upload's generic copy, replaced by markers so a test can tell it apart from
// the page's own copy even when the two catalogs happen to say the same thing.
const CAMPAIGN_PROMPT_MARKER = 'campaign-upload-generic-prompt';
const CAMPAIGN_WRONG_TYPE_MARKER = 'campaign-upload-generic-wrong-type';
const MESSAGES_WITH_MARKED_CAMPAIGN_COPY = {
  ...trMessages,
  campaignUpload: {
    ...trMessages.campaignUpload,
    prompt: CAMPAIGN_PROMPT_MARKER,
    fileErrors: {
      ...trMessages.campaignUpload.fileErrors,
      wrongType: CAMPAIGN_WRONG_TYPE_MARKER,
    },
  },
};

function renderDialogWithMarkedCampaignCopy(): void {
  render(
    <NextIntlClientProvider
      locale="tr"
      messages={MESSAGES_WITH_MARKED_CAMPAIGN_COPY}
      timeZone="Europe/Istanbul"
      formats={FORMATS}
    >
      <OwnShippingTariffUploadDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open
        onOpenChange={vi.fn()}
        currentTitle={CURRENT_TITLE}
      />
    </NextIntlClientProvider>,
  );
}

async function chooseFileAndSubmit(user: ReturnType<typeof render>['user']): Promise<HTMLElement> {
  const dialog = await screen.findByRole('dialog');
  const input = dialog.querySelector('input[type="file"]');
  if (!(input instanceof HTMLInputElement)) throw new Error('file input not found');
  await user.upload(input, new File(['pk'], 'kargo-tarifesi.xlsx', { type: XLSX_TYPE }));
  await user.click(within(dialog).getByRole('button', { name: T.uploadDialog.submit }));
  return dialog;
}

beforeEach(() => {
  toastSuccess.mockReset();
  toastError.mockReset();
});

describe('OwnShippingTariffUploadDialog', () => {
  it("shows the page's own drop prompt in the dropzone", async () => {
    renderDialogWithMarkedCampaignCopy();

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(T.uploadDialog.dropPrompt)).toBeInTheDocument();
    expect(within(dialog).queryByText(CAMPAIGN_PROMPT_MARKER)).toBeNull();
  });

  it("refuses a file of the wrong type with the page's own message", async () => {
    renderDialogWithMarkedCampaignCopy();

    const dialog = await screen.findByRole('dialog');
    const input = dialog.querySelector('input[type="file"]');
    if (!(input instanceof HTMLInputElement)) throw new Error('file input not found');
    // By default user.upload filters out a file the `accept` list rejects; let it through so
    // the dropzone's own type check runs.
    const user = userEvent.setup({ applyAccept: false });
    await user.upload(input, new File(['text'], 'notes.txt', { type: 'text/plain' }));

    expect(await within(dialog).findByText(T.uploadDialog.fileWrongType)).toBeInTheDocument();
    expect(within(dialog).queryByText(CAMPAIGN_WRONG_TYPE_MARKER)).toBeNull();
  });

  it('lists every row issue with its spreadsheet row number under the errors title', async () => {
    respondWith(
      validationApiError([
        { field: 'rows.3.desi', code: 'OWN_TARIFF_DESI_INVALID', meta: { row: 3, max: 1000 } },
        { field: 'rows.7.desi', code: 'OWN_TARIFF_DESI_DUPLICATE', meta: { row: 7 } },
        { field: 'rows.9.price', code: 'OWN_TARIFF_PRICE_INVALID', meta: { row: 9 } },
      ]),
    );
    const { user, onOpenChange } = renderDialog();

    const dialog = await chooseFileAndSubmit(user);

    const alert = await within(dialog).findByRole('alert');
    expect(within(alert).getByText(T.uploadDialog.errorsTitle)).toBeInTheDocument();
    const items = within(alert)
      .getAllByRole('listitem')
      .map((item) => item.textContent);
    expect(items).toEqual([
      // A plain ICU argument is written as is (no grouping separator).
      T.errors.OWN_TARIFF_DESI_INVALID.replace('{row}', '3').replace('{max}', '1000'),
      T.errors.OWN_TARIFF_DESI_DUPLICATE.replace('{row}', '7'),
      T.errors.OWN_TARIFF_PRICE_INVALID.replace('{row}', '9'),
    ]);
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('notes under the list that more issues may follow when the API sent its cap of issues', async () => {
    respondWith(validationApiError(desiIssues(OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS)));
    const { user } = renderDialog();

    const dialog = await chooseFileAndSubmit(user);

    const alert = await within(dialog).findByRole('alert');
    expect(within(alert).getAllByRole('listitem')).toHaveLength(
      OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS,
    );
    expect(
      within(alert).getByText(
        T.uploadDialog.errorsTruncated.replace(
          '{count}',
          String(OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS),
        ),
      ),
    ).toBeInTheDocument();
  });

  it('adds no truncation note below the cap of issues', async () => {
    respondWith(validationApiError(desiIssues(OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS - 1)));
    const { user } = renderDialog();

    const dialog = await chooseFileAndSubmit(user);

    const alert = await within(dialog).findByRole('alert');
    expect(within(alert).getAllByRole('listitem')).toHaveLength(
      OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS - 1,
    );
    const truncatedPrefix = T.uploadDialog.errorsTruncated.split('{count}')[0] ?? '';
    expect(within(alert).queryByText((content) => content.startsWith(truncatedPrefix))).toBeNull();
  });

  it('shows a file issue at the file input', async () => {
    respondWith(validationApiError([{ field: 'file', code: 'OWN_TARIFF_FILE_INVALID' }]));
    const { user } = renderDialog();

    const dialog = await chooseFileAndSubmit(user);

    expect(await within(dialog).findByText(T.errors.OWN_TARIFF_FILE_INVALID)).toBeInTheDocument();
    expect(within(dialog).queryByText(T.uploadDialog.errorsTitle)).toBeNull();
  });

  it('shows the size limit inline on a 413 (the global toast leaves it alone)', async () => {
    respondWith(problemApiError(413, 'PAYLOAD_TOO_LARGE'));
    const { user } = renderDialog();

    const dialog = await chooseFileAndSubmit(user);

    const tooLarge = trMessages.campaignUpload.fileErrors.tooLarge.split('{maxMb}')[0] ?? '';
    expect(
      await within(dialog).findByText((content) => content.startsWith(tooLarge)),
    ).toBeInTheDocument();
  });

  it('on success toasts the saved message and closes', async () => {
    server.use(http.post(IMPORT_URL, () => HttpResponse.json(SAVED, { status: 201 })));
    const { user, onOpenChange } = renderDialog();

    await chooseFileAndSubmit(user);

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(T.toasts.saved));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('prefills the current title and leaves the title field out when it is unchanged', async () => {
    let rawBody = '';
    server.use(
      http.post(IMPORT_URL, async ({ request }) => {
        rawBody = await request.text();
        return HttpResponse.json(SAVED, { status: 201 });
      }),
    );
    const { user } = renderDialog();

    expect(await screen.findByLabelText(T.uploadDialog.titleLabel)).toHaveValue(CURRENT_TITLE);
    await chooseFileAndSubmit(user);

    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    expect(rawBody).toContain('name="file"');
    expect(rawBody).not.toContain('name="title"');
  });

  it('keeps the title baseline of the opening: a title that loads later is not sent as a change', async () => {
    let rawBody = '';
    server.use(
      http.post(IMPORT_URL, async ({ request }) => {
        rawBody = await request.text();
        return HttpResponse.json(SAVED, { status: 201 });
      }),
    );
    // Opened before the tariff query resolved (no title yet), then the title arrives.
    const { user, rerender, onOpenChange } = renderDialog(null);
    rerender(
      <OwnShippingTariffUploadDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open
        onOpenChange={onOpenChange}
        currentTitle={CURRENT_TITLE}
      />,
    );

    await chooseFileAndSubmit(user);

    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    // The seller never touched the input: sending '' here would wipe the stored title.
    expect(rawBody).not.toContain('name="title"');
  });

  it('sends the title when the seller changed it', async () => {
    const rawBodies: string[] = [];
    server.use(
      http.post(IMPORT_URL, async ({ request }) => {
        rawBodies.push(await request.text());
        return HttpResponse.json(SAVED, { status: 201 });
      }),
    );
    const { user } = renderDialog();

    const titleInput = await screen.findByLabelText(T.uploadDialog.titleLabel);
    await user.clear(titleInput);
    await user.type(titleInput, 'New Rates');
    await chooseFileAndSubmit(user);
    await waitFor(() => expect(rawBodies).toHaveLength(1));
    expect(rawBodies[0]).toContain('name="title"');
    expect(rawBodies[0]).toContain('New Rates');
  });

  it('sends an empty title part when the seller emptied the prefilled title', async () => {
    const rawBodies: string[] = [];
    server.use(
      http.post(IMPORT_URL, async ({ request }) => {
        rawBodies.push(await request.text());
        return HttpResponse.json(SAVED, { status: 201 });
      }),
    );
    const { user } = renderDialog();

    await user.clear(await screen.findByLabelText(T.uploadDialog.titleLabel));
    await chooseFileAndSubmit(user);

    await waitFor(() => expect(rawBodies).toHaveLength(1));
    expect(rawBodies[0]).toContain('name="title"');
  });

  it('shows a title issue under the title input', async () => {
    respondWith(validationApiError([{ field: 'title', code: 'NAME_TOO_LONG' }]));
    const { user } = renderDialog();

    const dialog = await chooseFileAndSubmit(user);

    expect(await within(dialog).findByText(T.errors.NAME_TOO_LONG)).toBeInTheDocument();
  });

  it('clears only the title issue when the seller edits the title, keeping the file and row issues', async () => {
    respondWith(
      validationApiError([
        { field: 'title', code: 'NAME_TOO_LONG' },
        { field: 'file', code: 'OWN_TARIFF_FILE_INVALID' },
        { field: 'rows.3.desi', code: 'OWN_TARIFF_DESI_INVALID', meta: { row: 3, max: 1000 } },
      ]),
    );
    const { user } = renderDialog();
    const rowIssue = T.errors.OWN_TARIFF_DESI_INVALID.replace('{row}', '3').replace(
      '{max}',
      '1000',
    );

    const dialog = await chooseFileAndSubmit(user);
    expect(await within(dialog).findByText(T.errors.NAME_TOO_LONG)).toBeInTheDocument();
    const titleInput = within(dialog).getByLabelText(T.uploadDialog.titleLabel);
    expect(titleInput).toHaveAttribute('aria-describedby');

    await user.type(titleInput, 'x');

    expect(within(dialog).queryByText(T.errors.NAME_TOO_LONG)).toBeNull();
    expect(titleInput).not.toHaveAttribute('aria-describedby');
    expect(within(dialog).getByText(T.errors.OWN_TARIFF_FILE_INVALID)).toBeInTheDocument();
    expect(within(dialog).getByText(rowIssue)).toBeInTheDocument();

    // The next refusal's title issue shows again.
    await user.click(within(dialog).getByRole('button', { name: T.uploadDialog.submit }));
    expect(await within(dialog).findByText(T.errors.NAME_TOO_LONG)).toBeInTheDocument();
  });

  it.each([
    [503, 'IMPORT_BUSY'],
    [403, 'FORBIDDEN'],
  ] as const)(
    'stays open with no inline issue on a %i %s, leaving it to the global toast',
    async (status, code) => {
      respondWith(problemApiError(status, code));
      const onOpenChange = vi.fn();
      // The real global error pipeline, so the refusal's toast is a real check.
      const { user } = render(
        <QueryProvider>
          <OwnShippingTariffUploadDialog
            orgId={ORG_ID}
            storeId={STORE_ID}
            open
            onOpenChange={onOpenChange}
            currentTitle={CURRENT_TITLE}
          />
        </QueryProvider>,
      );

      const dialog = await chooseFileAndSubmit(user);

      await waitFor(() => expect(toastError).toHaveBeenCalledWith(trMessages.common.errors[code]));
      // The submit leaves its busy state only after the refusal settled (open or closed).
      await waitFor(() =>
        expect(within(dialog).getByRole('button', { name: T.uploadDialog.submit })).toBeEnabled(),
      );
      expect(screen.getByRole('dialog')).toBeInTheDocument();
      expect(onOpenChange).not.toHaveBeenCalledWith(false);
      expect(within(dialog).queryByRole('alert')).toBeNull();
      expect(within(dialog).queryByText(T.uploadDialog.errorsTitle)).toBeNull();
      expect(toastSuccess).not.toHaveBeenCalled();
    },
  );

  it('keeps the submit button disabled until a file is chosen', async () => {
    renderDialog(null);

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: T.uploadDialog.submit })).toBeDisabled();
    expect(within(dialog).getByLabelText(T.uploadDialog.titleLabel)).toHaveValue('');
  });
});
