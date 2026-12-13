import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ShippingConfigForm } from '@/features/shipping/components/shipping-config-form';

import trMessages from '../../../../messages/tr.json';

import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { render, screen, waitFor } from '../../../helpers/render';

// The form gates its writes with `useCan`, so every render mounts `TestScope` (the real
// `CurrentScopeProvider`), which imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

// ─── Constants ────────────────────────────────────────────────────────────────

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '11111111-1111-1111-1111-111111111111';
// Valid v4 UUIDs — the form's zod schema strictly validates UUID format
// (Zod 4 enforces version + variant digits). Placeholder strings like
// "aaaa-aaaa-..." silently fail the safeParse and short-circuit the save.
const CARRIER_ID_A = '7f4e8c4a-bc23-4d3e-9b1a-0a1f2c3d4e5f';
const CARRIER_ID_B = '8a5d9e6b-cd34-4e4f-a2c0-1b2d3e4f5060';
const CARRIER_A_NAME = 'Kolay Gelsin';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const CARRIERS_RESPONSE = {
  data: [
    {
      id: CARRIER_ID_A,
      platform: 'TRENDYOL',
      externalId: 38,
      code: 'SENDEOMP',
      displayName: CARRIER_A_NAME,
      supportsBaremDestek: true,
      maxBaremDesi: 10,
      sortOrder: 7,
    },
    {
      id: CARRIER_ID_B,
      platform: 'TRENDYOL',
      externalId: 19,
      code: 'CEVAMP',
      displayName: 'CEVA Lojistik',
      supportsBaremDestek: false,
      maxBaremDesi: 0,
      sortOrder: 9,
    },
  ],
};

const CONFIG_TRENDYOL_NO_CARRIER = {
  shippingTariffSource: 'TRENDYOL_CONTRACT',
  defaultShippingCarrier: null,
};

const CONFIG_TRENDYOL_WITH_CARRIER = {
  shippingTariffSource: 'TRENDYOL_CONTRACT',
  defaultShippingCarrier: CARRIERS_RESPONSE.data[0],
};

function setupHandlers(
  initialConfig: typeof CONFIG_TRENDYOL_WITH_CARRIER | typeof CONFIG_TRENDYOL_NO_CARRIER,
) {
  server.use(
    http.get(`http://localhost:3001/v1/organizations/${ORG_ID}/shipping-carriers`, () =>
      HttpResponse.json(CARRIERS_RESPONSE),
    ),
    http.get(
      `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/shipping-config`,
      () => HttpResponse.json(initialConfig),
    ),
    // The form mounts CarrierTariffTable whenever a carrier is selected, so
    // any *WITH_CARRIER* run also kicks off a /tariffs GET. Stub it with a
    // minimal payload for both carrier ids the test fixtures use; routes
    // that aren't hit are ignored, so this stays cheap.
    http.get(
      `http://localhost:3001/v1/organizations/${ORG_ID}/shipping-carriers/${CARRIER_ID_A}/tariffs`,
      () =>
        HttpResponse.json({
          carrier: CARRIERS_RESPONSE.data[0],
          desiTariffs: [{ desi: 1, priceNet: '29.99' }],
          baremTariffs: [{ minOrderAmount: '0', maxOrderAmount: '200', priceNet: '24.99' }],
        }),
    ),
    http.get(
      `http://localhost:3001/v1/organizations/${ORG_ID}/shipping-carriers/${CARRIER_ID_B}/tariffs`,
      () =>
        HttpResponse.json({
          carrier: CARRIERS_RESPONSE.data[1],
          desiTariffs: [{ desi: 1, priceNet: '29.99' }],
          baremTariffs: [],
        }),
    ),
  );
}

type Role = NonNullable<TestScopeProps['role']>;

/** Renders the form inside the real scope provider of one org (with `role`) and its store. */
function renderForm(role: Role = 'OWNER') {
  return render(
    <TestScope role={role} orgId={ORG_ID} storeId={STORE_ID}>
      <ShippingConfigForm orgId={ORG_ID} storeId={STORE_ID} platform="TRENDYOL" />
    </TestScope>,
  );
}

const T = trMessages.shipping.settings;

/**
 * Waits until the saved config, the carrier list and the carrier tariff table have all
 * loaded: the combobox names the saved carrier and the tariff table shows its desi section.
 */
async function waitForLoadedCarrier(): Promise<void> {
  await waitFor(() => {
    expect(screen.getByRole('combobox', { name: T.carrierLabel })).toHaveTextContent(
      CARRIER_A_NAME,
    );
  });
  expect(await screen.findByText(T.tariffTable.desiSection)).toBeInTheDocument();
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('ShippingConfigForm', () => {
  it('renders the carrier dropdown for the default TRENDYOL_CONTRACT segment', async () => {
    setupHandlers(CONFIG_TRENDYOL_WITH_CARRIER);

    renderForm();

    await waitFor(() => {
      expect(screen.getByText('Varsayılan Kargo Firması')).toBeInTheDocument();
    });
    // The form renders no upload control: the own tariff is its own page section.
    expect(screen.queryByRole('button', { name: /Excel/ })).not.toBeInTheDocument();
  });

  it('switches to OWN_CONTRACT: the dropdown goes away and no (disabled) upload button is left', async () => {
    setupHandlers(CONFIG_TRENDYOL_WITH_CARRIER);

    const { user } = renderForm();

    // Wait for first render
    await waitFor(() => {
      expect(screen.getByText('Varsayılan Kargo Firması')).toBeInTheDocument();
    });

    // Click "Kendi Anlaşmam" tab
    const ownContractTab = screen.getByRole('tab', { name: 'Kendi Anlaşmam' });
    await user.click(ownContractTab);

    await waitFor(() => {
      expect(screen.queryByText(trMessages.shipping.settings.carrierLabel)).not.toBeInTheDocument();
    });
    expect(screen.queryByRole('button', { name: /Excel/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: trMessages.common.save })).toBeEnabled();
  });

  it('submits the carrier choice to the PATCH endpoint when Kaydet is clicked', async () => {
    setupHandlers(CONFIG_TRENDYOL_WITH_CARRIER);

    let receivedBody: unknown = null;
    server.use(
      http.patch(
        `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/shipping-config`,
        async ({ request }) => {
          receivedBody = await request.json();
          return HttpResponse.json(CONFIG_TRENDYOL_WITH_CARRIER);
        },
      ),
    );

    const { user } = renderForm();

    // Wait for the GET to seed state with CARRIER_ID_A
    await waitFor(() => {
      expect(screen.getByText('Varsayılan Kargo Firması')).toBeInTheDocument();
    });

    const saveButton = screen.getByRole('button', { name: 'Kaydet' });
    await user.click(saveButton);

    await waitFor(() => {
      expect(receivedBody).toEqual({
        shippingTariffSource: 'TRENDYOL_CONTRACT',
        defaultShippingCarrierId: CARRIER_ID_A,
      });
    });
  });

  it('shows the inline carrier-required error when saving on TRENDYOL_CONTRACT with no carrier', async () => {
    setupHandlers(CONFIG_TRENDYOL_NO_CARRIER);

    const { user } = renderForm();

    // Wait for the initial config to load (carrier = null)
    await waitFor(() => {
      expect(screen.getByText('Varsayılan Kargo Firması')).toBeInTheDocument();
    });

    const saveButton = screen.getByRole('button', { name: 'Kaydet' });
    await user.click(saveButton);

    // The client-side schema catches the missing carrier and surfaces the
    // backend's domain error code as a localized inline message under the
    // dropdown.
    expect(
      await screen.findByText('Trendyol Anlaşmalı seçildiyse kargo firması zorunludur.'),
    ).toBeInTheDocument();
  });

  it.each<Role>(['MEMBER', 'VIEWER'])(
    'a %s sees the saved shipping source read-only',
    async (role) => {
      setupHandlers(CONFIG_TRENDYOL_WITH_CARRIER);
      renderForm(role);

      // Asserting only after the config, the carriers and the tariff table have loaded: a
      // control that is merely disabled while loading must not satisfy the checks below. The
      // helper's tariff table check also proves the table stays visible to a reader.
      await waitForLoadedCarrier();

      expect(
        screen.queryByRole('button', { name: trMessages.common.save }),
      ).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: T.carrierClear })).not.toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: T.carrierLabel })).toBeDisabled();
      const tabs = screen.getAllByRole('tab');
      expect(tabs).toHaveLength(2);
      for (const tab of tabs) {
        expect(tab).toBeDisabled();
      }
    },
  );

  it('an admin gets an enabled save button', async () => {
    setupHandlers(CONFIG_TRENDYOL_WITH_CARRIER);
    renderForm('ADMIN');

    await waitForLoadedCarrier();

    expect(screen.getByRole('button', { name: trMessages.common.save })).toBeEnabled();
    expect(screen.getByRole('button', { name: T.carrierClear })).toBeEnabled();
    expect(screen.getByRole('combobox', { name: T.carrierLabel })).toBeEnabled();
    for (const tab of screen.getAllByRole('tab')) {
      expect(tab).toBeEnabled();
    }
  });
});
