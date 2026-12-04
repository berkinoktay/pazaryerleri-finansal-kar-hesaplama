import Decimal from 'decimal.js';
import { delay } from 'msw';
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { formatCurrency } from '@pazarsync/utils';

import { OwnShippingTariffSection } from '@/features/shipping/components/own-shipping-tariff-section';
import { shippingKeys } from '@/features/shipping/hooks/use-shipping-carriers';
import type { OwnShippingTariff } from '@/features/shipping/types/shipping.types';
import { EM_DASH } from '@/lib/format-percent';
import { QueryProvider } from '@/providers/query-provider';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import {
  act,
  createTestQueryClient,
  render,
  screen,
  waitFor,
  within,
} from '../../../helpers/render';

const { toastSuccess, toastError, downloadBlobSpy } = vi.hoisted(() => ({
  toastSuccess: vi.fn(),
  toastError: vi.fn(),
  downloadBlobSpy: vi.fn(),
}));

// The global error pipeline (mounted by the clear refusal test) toasts through sonner too.
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: toastError } }));
vi.mock('@/lib/download-blob', () => ({ downloadBlob: downloadBlobSpy }));
// The section gates its writes with `useCan`, so every render mounts `TestScope` (the real
// `CurrentScopeProvider`), which imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

const T = trMessages.shipping.settings.ownTariff;

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '11111111-1111-1111-1111-111111111111';
const TARIFF_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/own-shipping-tariff`;

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const XLSX_BYTES = new Uint8Array([0x50, 0x4b, 0x03, 0x04]);
const TEMPLATE_NAME = 'kargo-tarifesi-11111111.xlsx';

const VERSION = {
  id: '3b8f6a2e-1c4d-4e5f-8a9b-0c1d2e3f4a5b',
  version: 2,
  title: 'XYZ Logistics',
  effectiveFrom: '2026-11-30T09:15:00.000Z',
  createdAt: '2026-11-30T09:15:00.000Z',
};

const TARIFF_WITH_VAT: OwnShippingTariff = {
  version: VERSION,
  vatRate: '20',
  rows: [
    { desi: 1, priceNet: '45.5', priceGross: '54.6' },
    { desi: 3, priceNet: '60', priceGross: '72' },
  ],
};

const TARIFF_WITHOUT_VAT: OwnShippingTariff = {
  version: VERSION,
  vatRate: null,
  rows: [{ desi: 2, priceNet: '50', priceGross: null }],
};

const NO_TARIFF: OwnShippingTariff = { version: null, vatRate: '20', rows: [] };

/** A tariff whose table was cleared: the version stays, the rows are gone. */
const CLEARED_TARIFF: OwnShippingTariff = { version: VERSION, vatRate: '20', rows: [] };

function serveTariff(body: OwnShippingTariff): void {
  server.use(http.get(TARIFF_URL, () => HttpResponse.json(body)));
}

const PROBLEM_HEADERS = { 'content-type': 'application/problem+json' };

type Role = NonNullable<TestScopeProps['role']>;

/** The section inside the real scope provider of one org (with `role`) and its store. */
function scopedSection(role: Role = 'OWNER'): React.ReactElement {
  return (
    <TestScope role={role} orgId={ORG_ID} storeId={STORE_ID}>
      <OwnShippingTariffSection orgId={ORG_ID} storeId={STORE_ID} />
    </TestScope>
  );
}

function renderSection(role: Role = 'OWNER') {
  return render(scopedSection(role));
}

function money(value: string): string {
  return formatCurrency(new Decimal(value));
}

beforeEach(() => {
  toastSuccess.mockReset();
  toastError.mockReset();
  downloadBlobSpy.mockReset();
});

describe('OwnShippingTariffSection', () => {
  it('renders each row with its VAT-excluded and VAT-included price, the title, the last update and the VAT note', async () => {
    serveTariff(TARIFF_WITH_VAT);

    renderSection();

    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: T.columns.desi })).toBeInTheDocument();
    expect(
      within(table).getByRole('columnheader', { name: T.columns.priceNet }),
    ).toBeInTheDocument();
    expect(
      within(table).getByRole('columnheader', { name: T.columns.priceGross }),
    ).toBeInTheDocument();

    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByText('1')).toBeInTheDocument();
    expect(within(rows[0]!).getByText(money('45.5'))).toBeInTheDocument();
    expect(within(rows[0]!).getByText(money('54.6'))).toBeInTheDocument();
    expect(within(rows[1]!).getByText('3')).toBeInTheDocument();
    expect(within(rows[1]!).getByText(money('60'))).toBeInTheDocument();
    expect(within(rows[1]!).getByText(money('72'))).toBeInTheDocument();

    expect(screen.getByText(VERSION.title)).toBeInTheDocument();
    const lastUpdatedPrefix = T.lastUpdated.split('{date}')[0] ?? '';
    expect(
      screen.getByText(
        (content) => content.startsWith(lastUpdatedPrefix) && content.includes('30.11.2026'),
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(T.vatNote.replace('{rate}', '20'))).toBeInTheDocument();
  });

  it('shows the empty-value dash for a null VAT-included price and hides the VAT note without a VAT rate', async () => {
    serveTariff(TARIFF_WITHOUT_VAT);

    renderSection();

    const table = await screen.findByRole('table');
    const row = within(table).getAllByRole('row')[1];
    expect(within(row!).getByText(money('50'))).toBeInTheDocument();
    expect(within(row!).getByText(EM_DASH)).toBeInTheDocument();
    const vatNotePrefix = T.vatNote.split('{rate}')[0] ?? '';
    expect(screen.queryByText((content) => content.startsWith(vatNotePrefix))).toBeNull();
  });

  it('shows the empty state and disabled rename and clear buttons when the store has no tariff', async () => {
    serveTariff(NO_TARIFF);

    renderSection();

    expect(await screen.findByText(T.empty)).toBeInTheDocument();
    expect(screen.queryByText(T.emptyCleared)).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByRole('button', { name: T.actions.rename })).toBeDisabled();
    expect(screen.getByRole('button', { name: T.actions.clear })).toBeDisabled();
    expect(screen.getByRole('button', { name: T.actions.upload })).toBeEnabled();
    expect(screen.getByRole('button', { name: T.actions.download })).toBeEnabled();
  });

  it('shows the cleared empty state and disabled rename and clear buttons when the table was cleared', async () => {
    serveTariff(CLEARED_TARIFF);

    renderSection();

    expect(await screen.findByText(T.emptyCleared)).toBeInTheDocument();
    expect(screen.queryByText(T.empty)).toBeNull();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.getByRole('button', { name: T.actions.rename })).toBeDisabled();
    expect(screen.getByRole('button', { name: T.actions.clear })).toBeDisabled();
    expect(screen.getByRole('button', { name: T.actions.upload })).toBeEnabled();
    expect(screen.getByRole('button', { name: T.actions.download })).toBeEnabled();
  });

  it('shows the loading state while the tariff loads', async () => {
    server.use(
      http.get(TARIFF_URL, async () => {
        await delay('infinite');
        return HttpResponse.json(NO_TARIFF);
      }),
    );

    renderSection();

    expect(await screen.findByRole('status', { name: T.loading })).toBeInTheDocument();
    // No title to prefill yet and no table on screen: upload and rename wait for the tariff.
    expect(screen.getByRole('button', { name: T.actions.upload })).toBeDisabled();
    expect(screen.getByRole('button', { name: T.actions.rename })).toBeDisabled();
    expect(screen.getByRole('button', { name: T.actions.download })).toBeEnabled();
  });

  it('shows the load error when the tariff cannot be read', async () => {
    server.use(
      http.get(TARIFF_URL, () =>
        HttpResponse.json(
          { type: 'about:blank', title: 'Error', status: 500, code: 'INTERNAL_ERROR', detail: 'x' },
          { status: 500, headers: PROBLEM_HEADERS },
        ),
      ),
    );

    renderSection();

    expect(await screen.findByText(T.loadError)).toBeInTheDocument();
    expect(screen.queryByRole('table')).toBeNull();
    // No table on screen, so nothing to clear.
    expect(screen.getByRole('button', { name: T.actions.clear })).toBeDisabled();
    // The query settled without any data (not pending any more), so there is no current title
    // to prefill and no table to rename: upload and rename stay disabled; the download does not
    // depend on it.
    expect(screen.getByRole('button', { name: T.actions.upload })).toBeDisabled();
    expect(screen.getByRole('button', { name: T.actions.rename })).toBeDisabled();
    expect(screen.getByRole('button', { name: T.actions.download })).toBeEnabled();
  });

  it.each<Role>(['MEMBER', 'VIEWER'])(
    'shows a %s only the download: upload, rename and clear need STORES_CONFIGURE',
    async (role) => {
      serveTariff(TARIFF_WITH_VAT);

      renderSection(role);

      await screen.findByRole('table');
      expect(screen.getByRole('button', { name: T.actions.download })).toBeEnabled();
      expect(screen.queryByRole('button', { name: T.actions.upload })).toBeNull();
      expect(screen.queryByRole('button', { name: T.actions.rename })).toBeNull();
      expect(screen.queryByRole('button', { name: T.actions.clear })).toBeNull();
    },
  );

  it('shows an ADMIN every action', async () => {
    serveTariff(TARIFF_WITH_VAT);

    renderSection('ADMIN');

    await screen.findByRole('table');
    expect(screen.getByRole('button', { name: T.actions.download })).toBeEnabled();
    expect(screen.getByRole('button', { name: T.actions.upload })).toBeEnabled();
    expect(screen.getByRole('button', { name: T.actions.rename })).toBeEnabled();
    expect(screen.getByRole('button', { name: T.actions.clear })).toBeEnabled();
  });

  it('keeps the cached table and its clear action when a background refetch fails', async () => {
    serveTariff(TARIFF_WITH_VAT);
    const queryClient = createTestQueryClient();
    render(scopedSection(), { queryClient });
    await screen.findByRole('table');

    const failure = problemApiError(500, 'INTERNAL_ERROR');
    server.use(
      http.get(TARIFF_URL, () =>
        HttpResponse.json(failure.problem, { status: failure.status, headers: PROBLEM_HEADERS }),
      ),
    );
    await act(() => queryClient.refetchQueries({ queryKey: shippingKeys.ownTariff(STORE_ID) }));
    await waitFor(() =>
      expect(queryClient.getQueryState(shippingKeys.ownTariff(STORE_ID))?.status).toBe('error'),
    );
    // The query notifies its observers on a 0 ms timer; let that re-render land first.
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

    const table = screen.getByRole('table');
    expect(within(table).getAllByRole('row').slice(1)).toHaveLength(TARIFF_WITH_VAT.rows.length);
    expect(screen.queryByText(T.loadError)).toBeNull();
    expect(screen.getByRole('button', { name: T.actions.clear })).toBeEnabled();
  });

  it('clears the table after the confirm and toasts the cleared message', async () => {
    serveTariff(TARIFF_WITH_VAT);
    let deletes = 0;
    server.use(
      http.delete(TARIFF_URL, () => {
        deletes += 1;
        return HttpResponse.json({ ...TARIFF_WITH_VAT, rows: [] });
      }),
    );

    const { user } = renderSection();
    await screen.findByRole('table');

    await user.click(screen.getByRole('button', { name: T.actions.clear }));
    const confirm = await screen.findByRole('alertdialog');
    expect(within(confirm).getByText(T.clearDialog.title)).toBeInTheDocument();
    expect(within(confirm).getByText(T.clearDialog.description)).toBeInTheDocument();
    expect(deletes).toBe(0);
    await user.click(within(confirm).getByRole('button', { name: T.clearDialog.confirm }));

    await waitFor(() => expect(toastSuccess).toHaveBeenCalledWith(T.toasts.cleared));
    expect(deletes).toBe(1);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('keeps the confirm open when the clear is refused, leaving the error to the global toast', async () => {
    serveTariff(TARIFF_WITH_VAT);
    const refusal = problemApiError(403, 'FORBIDDEN');
    server.use(
      http.delete(TARIFF_URL, () =>
        HttpResponse.json(refusal.problem, { status: refusal.status, headers: PROBLEM_HEADERS }),
      ),
    );

    // The real global error pipeline, so the refusal's toast is a real check.
    const { user } = render(<QueryProvider>{scopedSection()}</QueryProvider>);
    await screen.findByRole('table');

    await user.click(screen.getByRole('button', { name: T.actions.clear }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: T.clearDialog.confirm }));

    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith(trMessages.common.errors.FORBIDDEN),
    );
    // The confirm leaves its busy state only after the refusal settled (open or closed).
    await waitFor(() =>
      expect(within(confirm).getByRole('button', { name: T.clearDialog.confirm })).toBeEnabled(),
    );
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('downloads the workbook under the server-chosen name', async () => {
    serveTariff(TARIFF_WITH_VAT);
    server.use(
      http.get(
        `${TARIFF_URL}/template`,
        () =>
          new HttpResponse(XLSX_BYTES, {
            status: 200,
            headers: {
              'content-type': XLSX_TYPE,
              'content-disposition': `attachment; filename="${TEMPLATE_NAME}"`,
            },
          }),
      ),
    );

    const { user } = renderSection();
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: T.actions.download }));

    await waitFor(() => expect(downloadBlobSpy).toHaveBeenCalledTimes(1));
    expect(downloadBlobSpy.mock.calls[0]?.[0]).toBeInstanceOf(Blob);
    expect(downloadBlobSpy.mock.calls[0]?.[1]).toBe(TEMPLATE_NAME);
  });

  it('opens the upload dialog from the upload button', async () => {
    serveTariff(TARIFF_WITH_VAT);

    const { user } = renderSection();
    await screen.findByRole('table');
    await user.click(screen.getByRole('button', { name: T.actions.upload }));

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(T.uploadDialog.title)).toBeInTheDocument();
  });
});
