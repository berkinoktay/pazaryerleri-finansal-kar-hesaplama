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
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

import trMessages from '../../../../messages/tr.json';
import { pickFormVatRate } from '../../../helpers/cost-profile-form';
import { TestScope } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { render, screen, waitFor, within } from '../../../helpers/render';

// Expected copy comes from the catalog so these tests stay ASCII.
const tCosts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const API = 'http://localhost:3001/v1';
const LIST_URL = `${API}/organizations/${ORG_ID}/cost-profiles`;
const IMPACT_URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

const FIRST_PROFILE = {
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
const SECOND_PROFILE = {
  ...FIRST_PROFILE,
  id: '00000000-0000-0000-0000-0000000000c2',
  name: 'Shipping cost',
  type: 'SHIPPING',
};

// The profile is also used by another product, so a priced edit asks first.
const SHARED_IMPACT: TodayOrderImpact = {
  businessDate: '2026-01-01',
  changedOrderCount: 3,
  uncalculableOrderCount: 0,
  recalculatedOrderCount: 3,
  linkedProductCount: 2,
  linkedVariantCount: 2,
  linkedNotOnSaleVariantCount: 0,
  otherProductCount: 1,
  sharedAcrossProducts: true,
  otherProducts: [{ productId: 'product-b', title: 'Blue shirt', imageUrl: null }],
};

type User = ReturnType<typeof render>['user'];

// Serves the list; a created profile joins it for the next read. Keeps the write bodies.
// `readsAfterCreate` holds every read after a create until it resolves, as a slow network does.
function serveList(
  rows: (typeof FIRST_PROFILE)[],
  options: { readsAfterCreate?: Promise<void> } = {},
): { creates: unknown[]; patches: unknown[] } {
  let list = rows;
  const creates: unknown[] = [];
  const patches: unknown[] = [];
  server.use(
    http.get(LIST_URL, async () => {
      if (creates.length > 0 && options.readsAfterCreate !== undefined) {
        await options.readsAfterCreate;
      }
      return HttpResponse.json({ data: list, meta: { nextCursor: null, hasMore: false } });
    }),
    http.post(LIST_URL, async ({ request }) => {
      creates.push(await request.json());
      const created = { ...FIRST_PROFILE, id: '00000000-0000-0000-0000-0000000000c9', name: 'Box' };
      list = [...list, created];
      return HttpResponse.json(created, { status: 201 });
    }),
    http.patch(`${LIST_URL}/:profileId`, async ({ request, params }) => {
      patches.push(await request.json());
      const patched = list.find((profile) => profile.id === params['profileId']);
      return HttpResponse.json(patched ?? FIRST_PROFILE);
    }),
  );
  return { creates, patches };
}

// Each test then waits for the row or the empty-list button it needs.
function renderPage(): User {
  const { user } = render(
    <NuqsTestHarness>
      <TestScope>
        <CostsPageClient orgId={ORG_ID} storeId={STORE_ID} />
      </TestScope>
    </NuqsTestHarness>,
  );
  return user;
}

const headerCta = (): HTMLElement => screen.getByRole('button', { name: tCosts('page.createCta') });

// The action menu button of the row that shows `name`, read at the moment of the call.
function rowActionsOf(name: string): HTMLElement {
  const row = screen.getByText(name).closest('tr');
  if (row === null) throw new Error(`No row shows ${name}`);
  return within(row).getByRole('button', { name: tCommon('dataTable.rowActions.trigger') });
}

async function openEditDialog(user: User, name: string): Promise<HTMLElement> {
  await user.click(rowActionsOf(name));
  const menu = await screen.findByRole('menu');
  await user.click(within(menu).getByText(tCosts('table.actions.edit')));
  return screen.findByRole('dialog', { name });
}

describe('CostsPageClient dialog focus', () => {
  it("closing the new profile dialog hands the focus back to the header's create button", async () => {
    serveList([FIRST_PROFILE]);
    const user = renderPage();
    await screen.findByText(FIRST_PROFILE.name);

    await user.click(headerCta());
    const dialog = await screen.findByRole('dialog', { name: tCosts('createDialog.title') });
    await user.click(within(dialog).getByRole('button', { name: tCosts('form.cancel') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(headerCta()).toHaveFocus());
  });

  it("closing the dialog opened from the empty list hands the focus back to the empty list's button", async () => {
    serveList([]);
    const user = renderPage();
    const emptyCta = await screen.findByRole('button', { name: tCosts('empty.action') });

    await user.click(emptyCta);
    const dialog = await screen.findByRole('dialog', { name: tCosts('createDialog.title') });
    await user.click(within(dialog).getByRole('button', { name: tCosts('form.cancel') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(emptyCta).toHaveFocus());
  });

  it("a profile created from the empty list hands the focus to the header's create button", async () => {
    // The read that brings the new row is held until the dialog has closed, so the empty
    // list's button is still on screen when the focus is handed over.
    let releaseRead = (): void => {};
    const readsAfterCreate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });
    const { creates } = serveList([], { readsAfterCreate });
    const user = renderPage();
    const emptyCta = await screen.findByRole('button', { name: tCosts('empty.action') });

    try {
      await user.click(emptyCta);
      const dialog = await screen.findByRole('dialog', { name: tCosts('createDialog.title') });
      await user.type(within(dialog).getByLabelText(tCosts('form.fields.name')), 'Box');
      await user.type(within(dialog).getByLabelText(tCosts('form.fields.amountGross')), '30,00');
      await pickFormVatRate(user, '20');
      await user.click(within(dialog).getByRole('button', { name: tCosts('form.submit') }));

      await waitFor(() => expect(creates).toHaveLength(1));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(headerCta()).toHaveFocus());
    } finally {
      releaseRead();
    }

    await screen.findByText('Box');
    expect(headerCta()).toHaveFocus();
  });

  it("Escape in the edit dialog hands the focus back to that row's action menu button", async () => {
    serveList([FIRST_PROFILE, SECOND_PROFILE]);
    const user = renderPage();
    await screen.findByText(SECOND_PROFILE.name);

    await openEditDialog(user, SECOND_PROFILE.name);
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(rowActionsOf(SECOND_PROFILE.name)).toHaveFocus());
  });

  it("a confirmed priced edit hands the focus back to that row's action menu button", async () => {
    const { patches } = serveList([FIRST_PROFILE, SECOND_PROFILE]);
    server.use(http.post(IMPACT_URL, () => HttpResponse.json(SHARED_IMPACT)));
    const user = renderPage();
    await screen.findByText(SECOND_PROFILE.name);

    const dialog = await openEditDialog(user, SECOND_PROFILE.name);
    const amount = within(dialog).getByLabelText(tCosts('form.fields.amountGross'));
    await user.clear(amount);
    await user.type(amount, '30,00');
    await user.click(within(dialog).getByRole('button', { name: tCosts('form.submit') }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: tCosts('editConfirm.confirm') }));

    await waitFor(() => expect(patches).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(rowActionsOf(SECOND_PROFILE.name)).toHaveFocus());
  });
});
