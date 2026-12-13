import { createTranslator } from 'next-intl';
import type { OnUrlUpdateFunction } from 'nuqs/adapters/testing';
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
import { TestScope } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { render, screen, waitFor } from '../../../helpers/render';

// Expected copy comes from the catalog so these tests stay ASCII.
const tCosts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const LIST_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles`;

// Longer than the page's 250ms search debounce.
const PAST_DEBOUNCE_MS = 400;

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

// Serves the one-profile list and records the `q` of each list request that carried one.
function serveListRecordingSearches(): string[] {
  const searches: string[] = [];
  server.use(
    http.get(LIST_URL, ({ request }) => {
      const q = new URL(request.url).searchParams.get('q');
      if (q !== null) searches.push(q);
      return HttpResponse.json({ data: [PROFILE], meta: { nextCursor: null, hasMore: false } });
    }),
  );
  return searches;
}

// Serves the one-profile list and records the `type` of every list request (null when absent).
function serveListRecordingTypes(): (string | null)[] {
  const types: (string | null)[] = [];
  server.use(
    http.get(LIST_URL, ({ request }) => {
      types.push(new URL(request.url).searchParams.get('type'));
      return HttpResponse.json({ data: [PROFILE], meta: { nextCursor: null, hasMore: false } });
    }),
  );
  return types;
}

interface RenderedPage {
  searchBox: HTMLElement;
  user: ReturnType<typeof render>['user'];
  /** Replaces the URL without the page writing it, the way Back or Forward does. */
  navigate: (searchParams: string) => void;
  /** The `q` of every URL write the page made (null when the write cleared it). */
  searchWrites: (string | null)[];
}

async function renderPage(initialSearchParams = ''): Promise<RenderedPage> {
  const searchWrites: (string | null)[] = [];
  const onUrlUpdate: OnUrlUpdateFunction = ({ searchParams }) => {
    searchWrites.push(searchParams.get('q'));
  };
  // The adapter copies a changed `initialSearchParams` into its URL, so each navigation
  // must pass a string that differs from the previous one.
  const tree = (searchParams: string): React.ReactElement => (
    <NuqsTestHarness initialSearchParams={searchParams} onUrlUpdate={onUrlUpdate}>
      <TestScope>
        <CostsPageClient orgId={ORG_ID} storeId={STORE_ID} />
      </TestScope>
    </NuqsTestHarness>
  );
  const { user, rerender } = render(tree(initialSearchParams));
  await screen.findByText(PROFILE.name);
  const searchBox = screen.getByPlaceholderText(tCosts('table.filters.searchPlaceholder'));
  const navigate = (searchParams: string): void => rerender(tree(searchParams));
  return { searchBox, user, navigate, searchWrites };
}

function waitPastDebounce(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, PAST_DEBOUNCE_MS));
}

describe('CostsPageClient search', () => {
  it('sends no search for text that is only spaces', async () => {
    const searches = serveListRecordingSearches();
    const { searchBox, user } = await renderPage();

    await user.type(searchBox, '   ');
    await waitPastDebounce();

    expect(searches).toHaveLength(0);
    // The box keeps what was typed.
    expect(searchBox).toHaveValue('   ');
  });

  it('sends the search without its surrounding spaces', async () => {
    const searches = serveListRecordingSearches();
    const { searchBox, user } = await renderPage();

    await user.type(searchBox, '  pack ');

    await waitFor(() => expect(searches).toContain('pack'));
    await waitPastDebounce();
    expect(searches.every((q) => q === 'pack')).toBe(true);
  });

  it('reads an untrimmed search from the URL without its surrounding spaces', async () => {
    const searches = serveListRecordingSearches();
    const { searchBox } = await renderPage('?q=pack%20');

    await waitPastDebounce();

    expect(searches.length).toBeGreaterThan(0);
    expect(searches.every((q) => q === 'pack')).toBe(true);
    expect(searchBox).toHaveValue('pack');
  });

  it('shows the URL search in the box after a Back navigation', async () => {
    serveListRecordingSearches();
    const { searchBox, navigate, searchWrites } = await renderPage('?q=pack');
    expect(searchBox).toHaveValue('pack');

    navigate('');

    await waitFor(() => expect(searchBox).toHaveValue(''));
    await waitPastDebounce();
    expect(searchBox).toHaveValue('');
    // The page does not undo the Back by writing the old search again.
    expect(searchWrites).not.toContain('pack');
  });

  it('drops a search still being typed when the URL changes underneath it', async () => {
    serveListRecordingSearches();
    const { searchBox, user, navigate, searchWrites } = await renderPage('?q=pack');

    await user.clear(searchBox);
    await user.type(searchBox, 'box');
    navigate('?q=other');

    await waitFor(() => expect(searchBox).toHaveValue('other'));
    await waitPastDebounce();
    expect(searchBox).toHaveValue('other');
    expect(searchWrites).not.toContain('box');
  });
});

describe('CostsPageClient type filter', () => {
  it('sends the type filter from the URL to the list endpoint', async () => {
    const types = serveListRecordingTypes();
    await renderPage('?type=COGS');

    expect(types.length).toBeGreaterThan(0);
    expect(types.every((type) => type === 'COGS')).toBe(true);
  });

  it('sends no type for an unknown type in the URL', async () => {
    const types = serveListRecordingTypes();
    await renderPage('?type=Shipping');

    expect(types.length).toBeGreaterThan(0);
    expect(types.every((type) => type === null)).toBe(true);
  });
});
