import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

// The table and the empty state render next-intl's <Link>, which pulls in
// `next/navigation`; stubbed the same way as costs-page-archive.test.tsx.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
}));

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...props }: { href: unknown; children: React.ReactNode }) => (
    <a href={typeof href === 'string' ? href : '#'} {...props}>
      {children}
    </a>
  ),
}));
// CostsPageClient reads `useCan`, so its renders mount `TestScope` (the real
// `CurrentScopeProvider`), which imports the router (mocked above) and two server actions.
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

import { CostsPageClient } from '@/features/costs/components/costs-page-client';

import trMessages from '../../../../messages/tr.json';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { render, screen } from '../../../helpers/render';

// Expected copy comes from the catalog so these tests stay ASCII.
const tCosts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const LIST_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles`;

const PROFILE = {
  id: '00000000-0000-0000-0000-0000000000c1',
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Packaging cost',
  type: 'PACKAGING',
  amountGross: '10.00',
  vatRate: 20,
  note: null,
  archivedAt: null,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-05-01T00:00:00Z',
  updatedAt: '2026-05-01T00:00:00Z',
};

function serveList(rows: (typeof PROFILE)[]): void {
  server.use(
    http.get(LIST_URL, () =>
      HttpResponse.json({ data: rows, meta: { nextCursor: null, hasMore: false } }),
    ),
  );
}

function renderPage(role: NonNullable<TestScopeProps['role']>): void {
  render(
    <NuqsTestHarness>
      <TestScope role={role}>
        <CostsPageClient orgId={ORG_ID} storeId={STORE_ID} />
      </TestScope>
    </NuqsTestHarness>,
  );
}

const createCta = (): HTMLElement | null =>
  screen.queryByRole('button', { name: tCosts('page.createCta') });
const rowActions = (): HTMLElement | null =>
  screen.queryByRole('button', { name: tCommon('dataTable.rowActions.trigger') });

describe('CostsPageClient for a viewer', () => {
  it('a viewer sees no create button and no row actions', async () => {
    serveList([PROFILE]);
    renderPage('VIEWER');

    await screen.findByText(PROFILE.name);

    expect(createCta()).toBeNull();
    expect(rowActions()).toBeNull();
    // The profile still opens from its name.
    expect(screen.getByRole('link', { name: PROFILE.name })).toHaveAttribute(
      'href',
      `/costs/${PROFILE.id}`,
    );
  });

  it('a viewer with no profiles sees the empty state without its create button', async () => {
    serveList([]);
    renderPage('VIEWER');

    expect(await screen.findByText(tCosts('empty.title'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: tCosts('empty.action') })).toBeNull();
    expect(createCta()).toBeNull();
    expect(screen.getByText(tCosts('empty.descriptionReadOnly'))).toBeInTheDocument();
    expect(screen.queryByText(tCosts('empty.description'))).toBeNull();
  });

  it('a member with no profiles sees the create wording and its button', async () => {
    serveList([]);
    renderPage('MEMBER');

    expect(await screen.findByText(tCosts('empty.description'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: tCosts('empty.action') })).toBeInTheDocument();
    expect(screen.queryByText(tCosts('empty.descriptionReadOnly'))).toBeNull();
  });

  it('a member sees the create button', async () => {
    serveList([PROFILE]);
    renderPage('MEMBER');

    await screen.findByText(PROFILE.name);

    expect(createCta()).toBeInTheDocument();
    expect(rowActions()).toBeInTheDocument();
  });
});
