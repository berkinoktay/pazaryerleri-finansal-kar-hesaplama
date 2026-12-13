import { http, HttpResponse } from 'msw';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { StoreConnectionsList } from '@/features/stores/components/store-connections-list';

import trMessages from '../../../../messages/tr.json';
import { TestScope, makeTestStore, type TestScopeProps } from '../../../helpers/current-scope';
import { server } from '../../../helpers/msw';
import { render, screen } from '../../../helpers/render';

// The list gates its actions with `useCan`, so every render mounts `TestScope` (the real
// `CurrentScopeProvider`), which imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

const TEST_API_BASE = 'http://localhost:3001';
const ORG_ID = '00000000-0000-0000-0000-0000000000aa';
const STORE = makeTestStore('TRENDYOL');
const STORES = [STORE];
const T = trMessages.settings.connections;

type Role = NonNullable<TestScopeProps['role']>;

function renderList(role: Role) {
  return render(
    <TestScope role={role} orgId={ORG_ID}>
      <StoreConnectionsList orgId={ORG_ID} initialStores={STORES} />
    </TestScope>,
  );
}

describe('StoreConnectionsList', () => {
  beforeEach(() => {
    // The stores query refetches its initial data on mount; serve the same list.
    server.use(
      http.get(`${TEST_API_BASE}/v1/organizations/:orgId/stores`, () =>
        HttpResponse.json({ data: STORES }),
      ),
    );
  });

  it.each<Role>(['MEMBER', 'VIEWER'])(
    'a %s sees the stores without connect or disconnect',
    (role) => {
      renderList(role);

      expect(screen.getByText(STORE.name)).toBeInTheDocument();
      expect(screen.getByText(T.listTitle)).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: T.connect })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: T.actions.menu })).not.toBeInTheDocument();
    },
  );

  it.each<Role>(['ADMIN', 'OWNER'])('a %s can connect, rotate and disconnect', async (role) => {
    const { user } = renderList(role);

    expect(screen.getByRole('button', { name: T.connect })).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: T.actions.menu }));

    expect(screen.getByRole('menuitem', { name: T.actions.rotate })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: T.actions.disconnect })).toBeInTheDocument();
  });
});
