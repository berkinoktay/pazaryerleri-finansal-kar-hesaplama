import { QueryClientProvider } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import { type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { StoresEmptyState } from '@/features/stores/components/stores-empty-state';

import trMessages from '../../../../messages/tr.json';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { createTestQueryClient, render, screen } from '../../../helpers/render';

// The empty state gates its connect action with `useCan`, so every render mounts `TestScope`
// (the real `CurrentScopeProvider`), which imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

const ORG_ID = '00000000-0000-0000-0000-000000000099';

type Role = NonNullable<TestScopeProps['role']>;

function Wrapper({ role = 'OWNER', children }: { role?: Role; children: ReactNode }) {
  return (
    <NextIntlClientProvider messages={trMessages} locale="tr">
      <QueryClientProvider client={createTestQueryClient()}>
        <TestScope role={role} orgId={ORG_ID}>
          {children}
        </TestScope>
      </QueryClientProvider>
    </NextIntlClientProvider>
  );
}

describe('StoresEmptyState', () => {
  beforeEach(() => {
    vi.stubEnv('NEXT_PUBLIC_ALLOW_SANDBOX_CONNECTIONS', 'true');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('renders the title + subtitle + CTA', () => {
    render(
      <Wrapper>
        <StoresEmptyState orgId={ORG_ID} />
      </Wrapper>,
    );
    expect(screen.getByRole('heading', { name: 'Mağazanı bağla' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Bağla' })).toBeInTheDocument();
  });

  it('opens the connect-store modal when the CTA is clicked', async () => {
    const { user } = render(
      <Wrapper>
        <StoresEmptyState orgId={ORG_ID} />
      </Wrapper>,
    );
    await user.click(screen.getByRole('button', { name: 'Bağla' }));
    // Modal content surfaces the supplierId label — proof the dialog is open.
    expect(await screen.findByLabelText('Satıcı ID')).toBeInTheDocument();
  });

  it.each<Role>(['ADMIN', 'OWNER'])('a %s gets the connect copy and action', (role) => {
    render(
      <Wrapper role={role}>
        <StoresEmptyState orgId={ORG_ID} />
      </Wrapper>,
    );

    expect(
      screen.getByRole('heading', { name: trMessages.stores.connect.title }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: trMessages.dashboard.noStoreAccess.title }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Bağla' })).toBeInTheDocument();
  });

  it.each<Role>(['MEMBER', 'VIEWER'])(
    'a %s gets the no-store-access state without the connect action',
    (role) => {
      render(
        <Wrapper role={role}>
          <StoresEmptyState orgId={ORG_ID} />
        </Wrapper>,
      );

      expect(
        screen.getByRole('heading', { name: trMessages.dashboard.noStoreAccess.title }),
      ).toBeInTheDocument();
      expect(screen.getByText(trMessages.dashboard.noStoreAccess.description)).toBeInTheDocument();
      expect(
        screen.queryByRole('heading', { name: trMessages.stores.connect.title }),
      ).not.toBeInTheDocument();
      expect(screen.queryByText(trMessages.stores.panel.integrations)).not.toBeInTheDocument();
      expect(screen.queryByRole('button')).not.toBeInTheDocument();
    },
  );
});
