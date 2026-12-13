import type { ReactElement, ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { MemberRole } from '@pazarsync/db/enums';

import type { PageSyncKey } from '@/features/sync/config/page-sync-sources';
import { useStartPageSync } from '@/features/sync/hooks/use-start-page-sync';

import { TestScope } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { act, AllProviders, renderHook, waitFor } from '../../../helpers/render';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));
vi.mock('@/features/sync/providers/org-syncs-provider', () => ({
  useOrgSyncs: () => ({ activeSyncs: [], recentSyncs: [] }),
}));

const SYNC_TRIGGER_URL = 'http://localhost:3001/v1/organizations/:orgId/stores/:storeId/syncs';
const TRIGGER_PAGES = ['products', 'orders', 'returns'] as const satisfies readonly PageSyncKey[];
const WRITER_ROLES = [MemberRole.MEMBER, MemberRole.ADMIN, MemberRole.OWNER] as const;

// Every sync type the hook POSTed, in order. Reset before each test.
let postedSyncTypes: unknown[] = [];

function renderPageSync(role: MemberRole, pageKey: PageSyncKey) {
  function Wrapper({ children }: { children: ReactNode }): ReactElement {
    return (
      <AllProviders>
        <TestScope role={role}>{children}</TestScope>
      </AllProviders>
    );
  }
  return renderHook(() => useStartPageSync(pageKey), { wrapper: Wrapper });
}

describe('useStartPageSync', () => {
  beforeEach(() => {
    postedSyncTypes = [];
    server.use(
      http.post(SYNC_TRIGGER_URL, async ({ request }) => {
        const body: unknown = await request.json();
        postedSyncTypes.push(
          typeof body === 'object' && body !== null && 'syncType' in body ? body.syncType : null,
        );
        return HttpResponse.json(
          {
            syncLogId: '22222222-2222-2222-2222-222222222222',
            status: 'PENDING' as const,
            enqueuedAt: '2026-04-28T10:00:00.000Z',
          },
          { status: 202 },
        );
      }),
    );
  });

  it.each(TRIGGER_PAGES)('a viewer gets no action on the %s page', (pageKey) => {
    const { result } = renderPageSync(MemberRole.VIEWER, pageKey);
    expect(result.current.hasAction).toBe(false);
    expect(result.current.disabled).toBe(true);
  });

  it("a viewer's startPageSync sends no request", async () => {
    const { result } = renderPageSync(MemberRole.VIEWER, 'products');
    act(() => result.current.startPageSync());
    // Give any (wrongly) fired mutation a chance to reach the network.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(postedSyncTypes).toHaveLength(0);
  });

  it.each(WRITER_ROLES)('a %s gets the action on the products page', (role) => {
    const { result } = renderPageSync(role, 'products');
    expect(result.current.hasAction).toBe(true);
    expect(result.current.disabled).toBe(false);
  });

  it("a member's startPageSync posts the page's sync", async () => {
    const { result } = renderPageSync(MemberRole.MEMBER, 'returns');
    act(() => result.current.startPageSync());
    await waitFor(() => expect(postedSyncTypes).toEqual(['CLAIMS']));
  });

  it('the dashboard has no action, even for an owner', () => {
    const { result } = renderPageSync(MemberRole.OWNER, 'dashboard');
    expect(result.current.hasAction).toBe(false);
    expect(result.current.disabled).toBe(true);
  });
});
