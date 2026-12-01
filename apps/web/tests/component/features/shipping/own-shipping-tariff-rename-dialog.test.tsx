import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { OwnShippingTariffRenameDialog } from '@/features/shipping/components/own-shipping-tariff-rename-dialog';

import trMessages from '../../../../messages/tr.json';
import { validationApiError } from '../../../helpers/api-error';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { render, screen, waitFor, within } from '../../../helpers/render';

const { toastSuccess } = vi.hoisted(() => ({ toastSuccess: vi.fn() }));

vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));

const T = trMessages.shipping.settings.ownTariff;

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '11111111-1111-1111-1111-111111111111';
const TARIFF_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/own-shipping-tariff`;
const CURRENT_TITLE = 'XYZ Logistics';

const RENAMED = {
  version: {
    id: '3b8f6a2e-1c4d-4e5f-8a9b-0c1d2e3f4a5b',
    version: 4,
    title: 'New Rates',
    effectiveFrom: '2026-11-30T09:15:00.000Z',
    createdAt: '2026-11-30T09:15:00.000Z',
  },
  vatRate: '20',
  rows: [],
};

function renderDialog(currentTitle: string | null = CURRENT_TITLE) {
  const onOpenChange = vi.fn();
  const view = render(
    <OwnShippingTariffRenameDialog
      orgId={ORG_ID}
      storeId={STORE_ID}
      open
      onOpenChange={onOpenChange}
      currentTitle={currentTitle}
    />,
  );
  return { ...view, onOpenChange };
}

beforeEach(() => {
  toastSuccess.mockReset();
});

describe('OwnShippingTariffRenameDialog', () => {
  it('PATCHes the new title, toasts the renamed message and closes', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.patch(TARIFF_URL, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(RENAMED);
      }),
    );
    const { user, onOpenChange } = renderDialog();

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(T.renameDialog.title)).toBeInTheDocument();
    const input = within(dialog).getByLabelText(T.tariffName);
    expect(input).toHaveValue(CURRENT_TITLE);
    await user.clear(input);
    await user.type(input, 'New Rates');
    await user.click(within(dialog).getByRole('button', { name: T.renameDialog.submit }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(T.toasts.renamed));
    expect(bodies).toEqual([{ title: 'New Rates' }]);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('sends a null title when the seller empties it', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.patch(TARIFF_URL, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(RENAMED);
      }),
    );
    const { user } = renderDialog();

    const dialog = await screen.findByRole('dialog');
    await user.clear(within(dialog).getByLabelText(T.tariffName));
    await user.click(within(dialog).getByRole('button', { name: T.renameDialog.submit }));

    await waitFor(() => expect(bodies).toEqual([{ title: null }]));
  });

  it('keeps the save button disabled while the title is unchanged', async () => {
    renderDialog();

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByRole('button', { name: T.renameDialog.submit })).toBeDisabled();
  });

  it('treats a whitespace-only change as unchanged: no request and no renamed toast', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.patch(TARIFF_URL, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(RENAMED);
      }),
    );
    const { user } = renderDialog();

    const dialog = await screen.findByRole('dialog');
    const input = within(dialog).getByLabelText(T.tariffName);
    const submit = within(dialog).getByRole('button', { name: T.renameDialog.submit });
    await user.type(input, '  ');
    expect(input).toHaveValue(`${CURRENT_TITLE}  `);
    expect(submit).toBeDisabled();
    // Enter submits the form even with the button disabled; the form must refuse it too.
    await user.type(input, '{Enter}');

    // A real change afterwards is then the one and only request.
    await user.clear(input);
    await user.type(input, 'New Rates');
    await user.click(submit);

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(T.toasts.renamed));
    expect(bodies).toEqual([{ title: 'New Rates' }]);
    expect(toastSuccess).toHaveBeenCalledTimes(1);
  });

  it('points to no missing description (the dialog has none)', async () => {
    renderDialog();

    const dialog = await screen.findByRole('dialog');
    expect(dialog).not.toHaveAttribute('aria-describedby');
  });

  it('shows a title issue inline and stays open', async () => {
    const refusal = validationApiError([{ field: 'title', code: 'NAME_INVALID_CHARACTERS' }]);
    server.use(
      http.patch(TARIFF_URL, () =>
        HttpResponse.json(refusal.problem, {
          status: 422,
          headers: { 'content-type': 'application/problem+json' },
        }),
      ),
    );
    const { user, onOpenChange } = renderDialog();

    const dialog = await screen.findByRole('dialog');
    await user.type(within(dialog).getByLabelText(T.tariffName), 'x');
    await user.click(within(dialog).getByRole('button', { name: T.renameDialog.submit }));

    expect(await within(dialog).findByText(T.errors.NAME_INVALID_CHARACTERS)).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(toastSuccess).not.toHaveBeenCalled();
  });
});
