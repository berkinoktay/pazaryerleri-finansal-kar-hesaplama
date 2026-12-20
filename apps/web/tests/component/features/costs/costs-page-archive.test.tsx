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
// CostsPageClient reads `useCan`, so its renders mount `TestScope` (the real
// `CurrentScopeProvider`), which imports the router (mocked above) and two server actions.
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

import { CostsPageClient } from '@/features/costs/components/costs-page-client';

import trMessages from '../../../../messages/tr.json';
import { TestScope } from '../../../helpers/current-scope';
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
        recalculatedOrderCount: 0,
        linkedProductCount: 0,
        linkedNotOnSaleVariantCount: 0,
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
      <TestScope>
        <CostsPageClient orgId={ORG_ID} storeId={STORE_ID} />
      </TestScope>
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

  describe('focus after the archive confirm closes', () => {
    const SECOND_PROFILE = {
      ...PROFILE,
      id: '00000000-0000-0000-0000-0000000000c2',
      name: 'Shipping cost',
      type: 'SHIPPING',
    };

    // Serves the active profiles; an archived one leaves the next read.
    function serveArchivableList(rows: (typeof PROFILE)[]): void {
      let active = rows;
      server.use(
        http.get(`${API}/organizations/${ORG_ID}/cost-profiles`, () =>
          HttpResponse.json({ data: active, meta: { nextCursor: null, hasMore: false } }),
        ),
        http.post(
          `${API}/organizations/${ORG_ID}/cost-profiles/:profileId/archive`,
          ({ params }) => {
            const archived = active.find((profile) => profile.id === params['profileId']);
            active = active.filter((profile) => profile.id !== params['profileId']);
            return HttpResponse.json({ ...archived, archivedAt: '2026-05-02T00:00:00Z' });
          },
        ),
      );
    }

    // The action menu button of the row that shows `name`, read at the moment of the call.
    function rowActionsOf(name: string): HTMLElement {
      const row = screen.getByText(name).closest('tr');
      if (row === null) throw new Error(`No row shows ${name}`);
      return within(row).getByRole('button', { name: tCommon('dataTable.rowActions.trigger') });
    }

    // Renders the page and opens the archive confirm of the row that shows `name`, once its
    // impact has loaded.
    async function archiveRow(name: string): Promise<{
      dialog: HTMLElement;
      user: ReturnType<typeof render>['user'];
    }> {
      const { user } = render(
        <NuqsTestHarness>
          <TestScope>
            <CostsPageClient orgId={ORG_ID} storeId={STORE_ID} />
          </TestScope>
        </NuqsTestHarness>,
      );
      await screen.findByText(name);
      await user.click(rowActionsOf(name));
      const menu = await screen.findByRole('menu');
      await user.click(within(menu).getByText(tCosts('table.actions.archive')));
      const dialog = await screen.findByRole('alertdialog');
      await within(dialog).findByText(tImpact('uncalculableCost', { count: 3 }));
      return { dialog, user };
    }

    it("a cancel hands the focus back to the row's action menu button", async () => {
      serveArchivableList([PROFILE, SECOND_PROFILE]);
      serveBareImpact();
      const { dialog, user } = await archiveRow(SECOND_PROFILE.name);

      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() => expect(rowActionsOf(SECOND_PROFILE.name)).toHaveFocus());
    });

    it("opening and cancelling the confirm keeps every row's action menu button mounted", async () => {
      // A remounted button is a new node: a focus handed to the old one would land nowhere.
      serveArchivableList([PROFILE, SECOND_PROFILE]);
      serveBareImpact();
      const { user } = render(
        <NuqsTestHarness>
          <TestScope>
            <CostsPageClient orgId={ORG_ID} storeId={STORE_ID} />
          </TestScope>
        </NuqsTestHarness>,
      );
      await screen.findByText(SECOND_PROFILE.name);
      const ownBefore = rowActionsOf(PROFILE.name);
      const otherBefore = rowActionsOf(SECOND_PROFILE.name);

      await user.click(ownBefore);
      const menu = await screen.findByRole('menu');
      await user.click(within(menu).getByText(tCosts('table.actions.archive')));
      const dialog = await screen.findByRole('alertdialog');
      await within(dialog).findByText(tImpact('uncalculableCost', { count: 3 }));
      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

      expect(rowActionsOf(PROFILE.name)).toBe(ownBefore);
      expect(rowActionsOf(SECOND_PROFILE.name)).toBe(otherBefore);
    });

    it("an archived row hands the focus to the next row's action menu button", async () => {
      serveArchivableList([PROFILE, SECOND_PROFILE]);
      serveBareImpact();
      const { dialog, user } = await archiveRow(PROFILE.name);

      await user.click(within(dialog).getByRole('button', { name: tCosts('archive.confirm') }));

      await waitFor(() => expect(screen.queryByText(PROFILE.name)).toBeNull());
      await waitFor(() => expect(rowActionsOf(SECOND_PROFILE.name)).toHaveFocus());
    });

    it('a list read that lands after the hand-over leaves the focus on the next row', async () => {
      // The read after the archive is held until the focus has moved, as a slow network does.
      let active = [PROFILE, SECOND_PROFILE];
      let holdReads = false;
      let releaseRead = (): void => {};
      const readGate = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      server.use(
        http.get(`${API}/organizations/${ORG_ID}/cost-profiles`, async () => {
          if (holdReads) await readGate;
          return HttpResponse.json({ data: active, meta: { nextCursor: null, hasMore: false } });
        }),
        http.post(ARCHIVE_URL, () => {
          active = [SECOND_PROFILE];
          holdReads = true;
          return HttpResponse.json({ ...PROFILE, archivedAt: '2026-05-02T00:00:00Z' });
        }),
      );
      serveBareImpact();
      const { dialog, user } = await archiveRow(PROFILE.name);

      await user.click(within(dialog).getByRole('button', { name: tCosts('archive.confirm') }));
      await waitFor(() => expect(rowActionsOf(SECOND_PROFILE.name)).toHaveFocus());
      releaseRead();

      await waitFor(() => expect(screen.queryByText(PROFILE.name)).toBeNull());
      expect(rowActionsOf(SECOND_PROFILE.name)).toHaveFocus();
    });

    it("archiving the only row hands the focus to the header's create button", async () => {
      serveArchivableList([PROFILE]);
      serveBareImpact();
      const { dialog, user } = await archiveRow(PROFILE.name);

      await user.click(within(dialog).getByRole('button', { name: tCosts('archive.confirm') }));

      await waitFor(() => expect(screen.queryByText(PROFILE.name)).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: tCosts('page.createCta') })).toHaveFocus(),
      );
    });
  });
});
