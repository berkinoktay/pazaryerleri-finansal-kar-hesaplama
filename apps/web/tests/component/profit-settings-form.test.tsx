import { describe, expect, it, vi } from 'vitest';
import { waitFor } from '@testing-library/react';

import { ProfitSettingsForm } from '@/features/profit-settings/components/profit-settings-form';

import trMessages from '../../messages/tr.json';
import { TestScope, type TestScopeProps } from '../helpers/current-scope';
import { render, screen, createTestQueryClient } from '../helpers/render';
import { server, http, HttpResponse } from '../helpers/msw';

// The form gates its writes with `useCan`, so every render mounts `TestScope` (the real
// `CurrentScopeProvider`), which imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

const TEST_API_BASE = 'http://localhost:3001';
const ORG_ID = '00000000-0000-0000-0000-000000000099';
const STORE_ID = '00000000-0000-0000-0000-000000000088';
const ENDPOINT = `${TEST_API_BASE}/v1/organizations/${ORG_ID}/stores/${STORE_ID}/profit-settings`;

type Role = NonNullable<TestScopeProps['role']>;

interface SetupOptions {
  settings?: { includeStopaj: boolean; includeNegativeNetVat: boolean };
  onPatch?: (body: unknown) => void;
  role?: Role;
}

function setup({ settings, onPatch, role = 'OWNER' }: SetupOptions = {}) {
  const resolved = settings ?? { includeStopaj: true, includeNegativeNetVat: false };
  const queryClient = createTestQueryClient();

  server.use(http.get(ENDPOINT, () => HttpResponse.json(resolved, { status: 200 })));
  server.use(
    http.patch(ENDPOINT, async ({ request }) => {
      const body = await request.json();
      onPatch?.(body);
      return HttpResponse.json(body, { status: 200 });
    }),
  );

  const result = render(
    <TestScope role={role} orgId={ORG_ID} storeId={STORE_ID}>
      <ProfitSettingsForm orgId={ORG_ID} storeId={STORE_ID} />
    </TestScope>,
    { queryClient },
  );
  return { ...result, queryClient };
}

/** Settings that differ from the shared defaults, so a checked VAT switch proves the load. */
const NON_DEFAULT_SETTINGS = { includeStopaj: false, includeNegativeNetVat: true };

describe('<ProfitSettingsForm>', () => {
  it('renders both toggles', () => {
    setup();
    expect(screen.getByRole('switch', { name: /stopaj/i })).toBeInTheDocument();
    expect(screen.getByRole('switch', { name: /kdv/i })).toBeInTheDocument();
  });

  it('reflects the loaded settings (stopaj on, negative net VAT off by default)', async () => {
    setup();
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: /stopaj/i })).toBeChecked();
    });
    expect(screen.getByRole('switch', { name: /kdv/i })).not.toBeChecked();
  });

  it('loads a stored "include negative net VAT" preference as checked', async () => {
    setup({ settings: { includeStopaj: false, includeNegativeNetVat: true } });
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: /kdv/i })).toBeChecked();
    });
    expect(screen.getByRole('switch', { name: /stopaj/i })).not.toBeChecked();
  });

  it('toggles negative net VAT on and saves the full draft', async () => {
    let patchedBody: unknown;
    const { user } = setup({ onPatch: (b) => (patchedBody = b) });

    // Wait for the server snapshot to load (stopaj on, negative net VAT off).
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: /stopaj/i })).toBeChecked();
    });

    await user.click(screen.getByRole('switch', { name: /kdv/i }));
    expect(screen.getByRole('switch', { name: /kdv/i })).toBeChecked();

    await user.click(screen.getByRole('button', { name: /kaydet/i }));

    await waitFor(() => {
      expect(patchedBody).toEqual({ includeStopaj: true, includeNegativeNetVat: true });
    });
  });

  it.each<Role>(['MEMBER', 'VIEWER'])('a %s sees the settings read-only', async (role) => {
    setup({ settings: NON_DEFAULT_SETTINGS, role });

    // The switches are disabled while loading too, so assert only once the saved values show.
    await waitFor(() => {
      expect(screen.getByRole('switch', { name: /kdv/i })).toBeChecked();
    });

    const switches = screen.getAllByRole('switch');
    expect(switches).toHaveLength(2);
    for (const control of switches) {
      expect(control).toBeDisabled();
    }
    expect(screen.queryByRole('button', { name: trMessages.common.save })).not.toBeInTheDocument();
  });

  it('an admin gets an enabled save button', async () => {
    setup({ settings: NON_DEFAULT_SETTINGS, role: 'ADMIN' });

    await waitFor(() => {
      expect(screen.getByRole('switch', { name: /kdv/i })).toBeChecked();
    });

    expect(screen.getByRole('button', { name: trMessages.common.save })).toBeEnabled();
    for (const control of screen.getAllByRole('switch')) {
      expect(control).toBeEnabled();
    }
  });
});
