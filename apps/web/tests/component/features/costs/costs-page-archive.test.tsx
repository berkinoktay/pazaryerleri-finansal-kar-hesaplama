import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

// The table and the empty state render next-intl's <Link>, which pulls in
// `next/navigation`; stubbed the same way as cost-profile-detail.test.tsx.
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

import { CostsPageClient } from '@/features/costs/components/costs-page-client';

import trMessages from '../../../../messages/tr.json';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { render, screen, waitFor, within } from '../../../helpers/render';

// Expected copy comes from the catalog so these tests stay ASCII.
const tCosts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs' });
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILE_ID = '00000000-0000-0000-0000-0000000000c1';
const API = 'http://localhost:3001/v1';
const ARCHIVE_URL = `${API}/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/archive`;
const IMPACT_URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

const PROFILE = {
  id: PROFILE_ID,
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

// Serves the one-profile list and counts archive requests.
function serveListCountingArchives(): () => number {
  let calls = 0;
  server.use(
    http.get(`${API}/organizations/${ORG_ID}/cost-profiles`, () =>
      HttpResponse.json({ data: [PROFILE], meta: { nextCursor: null, hasMore: false } }),
    ),
    http.post(ARCHIVE_URL, () => {
      calls += 1;
      return HttpResponse.json({ ...PROFILE, archivedAt: '2026-05-02T00:00:00Z' });
    }),
  );
  return () => calls;
}

// Archiving the profile leaves three of today's orders without a cost.
function serveBareImpact(): void {
  server.use(
    http.post(IMPACT_URL, () =>
      HttpResponse.json({
        businessDate: '2026-01-01',
        changedOrderCount: 3,
        uncalculableOrderCount: 3,
        linkedProductCount: 0,
        otherProductCount: 0,
        sharedAcrossProducts: false,
        otherProducts: [],
      }),
    ),
  );
}

// Opens the archive dialog from the row's action menu.
async function openArchiveDialog(): Promise<{
  dialog: HTMLElement;
  user: ReturnType<typeof render>['user'];
}> {
  const { user } = render(
    <NuqsTestHarness>
      <CostsPageClient orgId={ORG_ID} storeId={STORE_ID} />
    </NuqsTestHarness>,
  );
  await screen.findByText(PROFILE.name);
  await user.click(screen.getByRole('button', { name: tCommon('dataTable.rowActions.trigger') }));
  const menu = await screen.findByRole('menu');
  await user.click(within(menu).getByText(tCosts('table.actions.archive')));
  const dialog = await screen.findByRole('alertdialog');
  return { dialog, user };
}

describe('CostsPageClient archive', () => {
  it("the archive dialog says how many of today's orders become not calculable", async () => {
    serveListCountingArchives();
    serveBareImpact();
    const { dialog } = await openArchiveDialog();

    expect(within(dialog).getByText(tCosts('archive.confirmTitle'))).toBeInTheDocument();
    expect(
      await within(dialog).findByText(tImpact('uncalculableCost', { count: 3 })),
    ).toBeInTheDocument();
  });

  it('archives after confirm', async () => {
    const archiveCalls = serveListCountingArchives();
    serveBareImpact();
    const { dialog, user } = await openArchiveDialog();

    await within(dialog).findByText(tImpact('uncalculableCost', { count: 3 }));
    expect(archiveCalls()).toBe(0);
    await user.click(within(dialog).getByRole('button', { name: tCosts('archive.confirm') }));

    await waitFor(() => expect(archiveCalls()).toBe(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('cancel sends no archive request', async () => {
    const archiveCalls = serveListCountingArchives();
    serveBareImpact();
    const { dialog, user } = await openArchiveDialog();

    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(archiveCalls()).toBe(0);
  });

  it('the archive dialog does not claim that orders are unaffected', async () => {
    serveListCountingArchives();
    serveBareImpact();
    const { dialog } = await openArchiveDialog();

    const descriptionId = dialog.getAttribute('aria-describedby');
    const descriptionElement =
      descriptionId === null ? null : document.getElementById(descriptionId);
    expect(descriptionElement).toHaveTextContent(tCosts('archive.confirmDescription'));
    // The old copy said earlier orders are unaffected; only the impact body
    // speaks about earlier days now, exactly once.
    expect(descriptionElement).not.toHaveTextContent(/etkilenmez/);
    expect(await within(dialog).findAllByText(tImpact('pastDaysUnchanged'))).toHaveLength(1);
  });
});
