import { formatCurrency } from '@pazarsync/utils';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

// The panel reads `useCan`, so its renders mount `TestScope` (the real
// `CurrentScopeProvider`), which imports the router and two server actions.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
}));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...props }: { href: unknown; children: React.ReactNode }) => (
    <a href={typeof href === 'string' ? href : '#'} {...props}>
      {children}
    </a>
  ),
}));

import { CostProfilesPanel } from '@/features/costs/components/cost-profiles-panel';
import {
  CostProfileType,
  type CostProfileListItem,
} from '@/features/costs/types/cost-profile.types';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { pickFormVatRate } from '../../../helpers/cost-profile-form';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { hold } from '../../../helpers/hold';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { render, screen, waitFor, within } from '../../../helpers/render';
import { spyOnScrollIntoView } from '../../../helpers/scroll-into-view';

// Expected copy comes from the catalog so these tests stay ASCII.
const tCosts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });
// The in-row amount editor and the failed-list row speak the cost popover's words.
const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const API = 'http://localhost:3001/v1';
const LIST_URL = `${API}/organizations/${ORG_ID}/cost-profiles`;
const IMPACT_URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

const FLAG: CostProfileListItem = {
  ...makeCostProfile({
    id: '00000000-0000-0000-0000-0000000000c1',
    name: 'Flag 100x150',
    type: CostProfileType.COGS,
    amountGross: '25.00',
    vatRate: 20,
  }),
  attachedVariantCount: 3,
};
const BAG: CostProfileListItem = {
  ...makeCostProfile({
    id: '00000000-0000-0000-0000-0000000000c2',
    name: 'Shipping bag',
    type: CostProfileType.OTHER,
    amountGross: '4.50',
    vatRate: 20,
  }),
  attachedVariantCount: 0,
};

const OWN_IMPACT: TodayOrderImpact = {
  businessDate: '2026-01-01',
  changedOrderCount: 0,
  uncalculableOrderCount: 0,
  recalculatedOrderCount: 0,
  linkedProductCount: 1,
  linkedVariantCount: 1,
  linkedNotOnSaleVariantCount: 0,
  otherProductCount: 0,
  sharedAcrossProducts: false,
  otherProducts: [],
};
const SHARED_IMPACT: TodayOrderImpact = {
  ...OWN_IMPACT,
  linkedProductCount: 2,
  linkedVariantCount: 2,
  otherProductCount: 2,
  sharedAcrossProducts: true,
  otherProducts: [
    { productId: 'product-a', title: 'Blue shirt', imageUrl: null },
    { productId: 'product-b', title: 'Red shirt', imageUrl: null },
  ],
};

type User = ReturnType<typeof render>['user'];

/** The filter params of one list request; null where the request carried none. */
interface ListRequest {
  q: string | null;
  type: string | null;
  archived: string | null;
  cursor: string | null;
}

/**
 * Serves the profile list from `rows`, filtered by the search and the role as the API does,
 * and keeps the writes: a PATCH changes its row, a POST adds one. Records every request.
 */
function serveProfiles(rows: CostProfileListItem[]): {
  lists: ListRequest[];
  patches: unknown[];
  creates: unknown[];
} {
  let current = rows;
  const lists: ListRequest[] = [];
  const patches: unknown[] = [];
  const creates: unknown[] = [];
  server.use(
    http.get(LIST_URL, ({ request }) => {
      const params = new URL(request.url).searchParams;
      const q = params.get('q');
      const type = params.get('type');
      lists.push({ q, type, archived: params.get('archived'), cursor: params.get('cursor') });
      return HttpResponse.json({
        data: current.filter(
          (profile) =>
            (q === null || profile.name.toLowerCase().includes(q.toLowerCase())) &&
            (type === null || profile.type === type),
        ),
        meta: { nextCursor: null, hasMore: false },
      });
    }),
    http.patch(`${LIST_URL}/:profileId`, async ({ request, params }) => {
      const body: unknown = await request.json();
      patches.push(body);
      const amountGross =
        typeof body === 'object' &&
        body !== null &&
        'amountGross' in body &&
        typeof body.amountGross === 'string'
          ? body.amountGross
          : null;
      current = current.map((profile) =>
        profile.id === params['profileId'] && amountGross !== null
          ? { ...profile, amountGross }
          : profile,
      );
      const patched = current.find((profile) => profile.id === params['profileId']);
      return HttpResponse.json(patched ?? FLAG);
    }),
    http.post(LIST_URL, async ({ request }) => {
      creates.push(await request.json());
      const created = { ...BAG, id: '00000000-0000-0000-0000-0000000000c9', name: 'Gift card' };
      current = [created, ...current];
      return HttpResponse.json(created, { status: 201 });
    }),
  );
  return { lists, patches, creates };
}

/** Answers every impact preview with `impact` and keeps the changes that were asked about. */
function serveImpact(impact: TodayOrderImpact): unknown[] {
  const changes: unknown[] = [];
  server.use(
    http.post(IMPACT_URL, async ({ request }) => {
      changes.push(await request.json());
      return HttpResponse.json(impact);
    }),
  );
  return changes;
}

/** Owns the open state as the products page does, with the button that opens the panel. */
function PanelHost({
  onShowProducts,
}: {
  onShowProducts: (profile: CostProfileListItem) => void;
}): React.ReactElement {
  const [open, setOpen] = React.useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open panel
      </button>
      <CostProfilesPanel
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={open}
        onOpenChange={setOpen}
        onShowProducts={onShowProducts}
      />
    </>
  );
}

function renderPanel(role: NonNullable<TestScopeProps['role']> = 'OWNER'): {
  user: User;
  onShowProducts: ReturnType<typeof vi.fn>;
} {
  const onShowProducts = vi.fn();
  const { user } = render(
    <TestScope role={role} orgId={ORG_ID} storeId={STORE_ID}>
      <PanelHost onShowProducts={onShowProducts} />
    </TestScope>,
  );
  return { user, onShowProducts };
}

const panel = (): HTMLElement => screen.getByRole('dialog', { name: tCosts('panel.title') });
const searchBox = (): HTMLElement =>
  screen.getByRole('textbox', { name: tCosts('panel.searchPlaceholder') });
const newButton = (): HTMLElement => screen.getByRole('button', { name: tCosts('panel.new') });
const nameButton = (name: string): HTMLElement =>
  screen.getByRole('button', { name: tCosts('panel.editAria', { name }) });
const amountButton = (name: string): HTMLElement =>
  screen.getByRole('button', { name: tCosts('panel.editAmountAria', { name }) });
const amountInput = (): HTMLElement => screen.getByLabelText(tPopover('amountInputLabel'));

function rowOf(name: string): HTMLElement {
  const row = screen.getByText(name).closest('li');
  if (row === null) throw new Error(`No row shows ${name}`);
  return row;
}

/** Opens the row's amount editor and types `amount` over the saved one. */
async function typeRowAmount(user: User, name: string, amount: string): Promise<void> {
  await user.click(amountButton(name));
  await user.clear(amountInput());
  await user.type(amountInput(), amount);
}

const saveAmount = (user: User): Promise<void> =>
  user.click(screen.getByRole('button', { name: tPopover('saveAmount') }));

describe('CostProfilesPanel list', () => {
  it("lists the store's active profiles with role, amount and variant count", async () => {
    const { lists } = serveProfiles([FLAG, BAG]);
    renderPanel();

    await screen.findByText(FLAG.name);
    const flag = within(rowOf(FLAG.name));
    expect(flag.getByText(tCosts('types.COGS'))).toBeInTheDocument();
    expect(flag.getByText(formatCurrency('25.00'))).toBeInTheDocument();
    expect(flag.getByText(tCosts('panel.variantCount', { count: 3 }))).toBeInTheDocument();
    const bag = within(rowOf(BAG.name));
    expect(bag.getByText(tCosts('types.OTHER'))).toBeInTheDocument();
    expect(bag.getByText(formatCurrency('4.50'))).toBeInTheDocument();
    expect(lists).toEqual([{ q: null, type: null, archived: 'false', cursor: null }]);
  });

  it('typing searches on the server after the debounce', async () => {
    const { lists } = serveProfiles([FLAG, BAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.type(searchBox(), 'bag');

    await waitFor(() => expect(screen.queryByText(FLAG.name)).toBeNull());
    expect(await screen.findByText(BAG.name)).toBeInTheDocument();
    // One request for the settled text, none per keystroke.
    expect(lists.map((request) => request.q)).toEqual([null, 'bag']);
  });

  it('the role tabs send the type filter', async () => {
    const { lists } = serveProfiles([FLAG, BAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.click(screen.getByRole('tab', { name: tCosts('types.OTHER') }));

    await waitFor(() => expect(lists.at(-1)?.type).toBe('OTHER'));
    expect(await screen.findByText(BAG.name)).toBeInTheDocument();
    expect(screen.queryByText(FLAG.name)).toBeNull();

    await user.click(screen.getByRole('tab', { name: tCosts('panel.typeAll') }));
    expect(await screen.findByText(FLAG.name)).toBeInTheDocument();
    expect(lists.at(-1)?.type).toBeNull();
  });

  it('a closed panel forgets the search and the tab', async () => {
    serveProfiles([FLAG, BAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    await user.click(screen.getByRole('tab', { name: tCosts('types.OTHER') }));
    await user.type(searchBox(), 'bag');

    await user.click(within(panel()).getByRole('button', { name: tCommon('close') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Open panel' }));

    expect(await screen.findByText(FLAG.name)).toBeInTheDocument();
    expect(searchBox()).toHaveValue('');
    expect(screen.getByRole('tab', { name: tCosts('panel.typeAll') })).toHaveAttribute(
      'aria-selected',
      'true',
    );
  });

  it('the count link calls onShowProducts with the profile', async () => {
    serveProfiles([FLAG, BAG]);
    const { user, onShowProducts } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.click(
      screen.getByRole('button', { name: tCosts('panel.showProductsAria', { name: FLAG.name }) }),
    );

    expect(onShowProducts).toHaveBeenCalledTimes(1);
    expect(onShowProducts).toHaveBeenCalledWith(FLAG);
  });

  it('a count of zero is text, not a link', async () => {
    serveProfiles([FLAG, BAG]);
    renderPanel();
    await screen.findByText(BAG.name);

    expect(
      within(rowOf(BAG.name)).getByText(tCosts('panel.variantCount', { count: 0 })),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: tCosts('panel.showProductsAria', { name: BAG.name }) }),
    ).toBeNull();
  });

  it('a viewer sees the list but no create, edit or amount control', async () => {
    serveProfiles([FLAG, BAG]);
    renderPanel('VIEWER');
    await screen.findByText(FLAG.name);

    expect(within(rowOf(FLAG.name)).getByText(formatCurrency('25.00'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: tCosts('panel.new') })).toBeNull();
    for (const { name } of [FLAG, BAG]) {
      expect(screen.queryByRole('button', { name: tCosts('panel.editAria', { name }) })).toBeNull();
      expect(
        screen.queryByRole('button', { name: tCosts('panel.editAmountAria', { name }) }),
      ).toBeNull();
    }
    // Reading stays: the products of a profile are open to every member.
    expect(
      screen.getByRole('button', { name: tCosts('panel.showProductsAria', { name: FLAG.name }) }),
    ).toBeInTheDocument();
  });

  it('a failed list shows the retry row, never the empty text', async () => {
    const problem = problemApiError(500, 'INTERNAL_ERROR').problem;
    server.use(http.get(LIST_URL, () => HttpResponse.json(problem, { status: 500 })));
    const { user } = renderPanel();

    expect(await screen.findByText(tPopover('profilesLoadError'))).toBeInTheDocument();
    expect(screen.queryByText(tCosts('empty.title'))).toBeNull();
    expect(screen.queryByText(tCosts('panel.noMatch'))).toBeNull();

    serveProfiles([FLAG]);
    await user.click(screen.getByRole('button', { name: tCommon('retry') }));

    expect(await screen.findByText(FLAG.name)).toBeInTheDocument();
    // The retry button left with the error row.
    expect(searchBox()).toHaveFocus();
  });

  it('a search with no match shows the no-match text', async () => {
    serveProfiles([FLAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.type(searchBox(), 'zzz');

    expect(await screen.findByText(tCosts('panel.noMatch'))).toBeInTheDocument();
    expect(screen.queryByText(tCosts('empty.title'))).toBeNull();
  });

  it('no profiles and no search show the empty state', async () => {
    serveProfiles([]);
    renderPanel();

    expect(await screen.findByText(tCosts('empty.title'))).toBeInTheDocument();
    expect(screen.queryByText(tCosts('panel.noMatch'))).toBeNull();
  });

  it('load more requests the next page with the cursor', async () => {
    const cursors: (string | null)[] = [];
    server.use(
      http.get(LIST_URL, ({ request }) => {
        const cursor = new URL(request.url).searchParams.get('cursor');
        cursors.push(cursor);
        return HttpResponse.json(
          cursor === null
            ? { data: [FLAG], meta: { nextCursor: 'cursor-2', hasMore: true } }
            : { data: [BAG], meta: { nextCursor: null, hasMore: false } },
        );
      }),
    );
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.click(screen.getByRole('button', { name: tCosts('table.loadMore') }));

    expect(await screen.findByText(BAG.name)).toBeInTheDocument();
    expect(screen.getByText(FLAG.name)).toBeInTheDocument();
    expect(cursors).toEqual([null, 'cursor-2']);
    expect(screen.queryByRole('button', { name: tCosts('table.loadMore') })).toBeNull();
  });
});

describe('CostProfilesPanel in-row amount', () => {
  it("a writer's amount button opens the in-row editor, saving a changed amount PATCHes only amountGross, and the focus returns to the amount button", async () => {
    const { patches } = serveProfiles([FLAG, BAG]);
    const changes = serveImpact(OWN_IMPACT);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.click(amountButton(FLAG.name));
    expect(amountInput()).toHaveFocus();
    await user.clear(amountInput());
    await user.type(amountInput(), '30');
    await saveAmount(user);

    await waitFor(() => expect(patches).toEqual([{ amountGross: '30.00' }]));
    await waitFor(() => expect(amountButton(FLAG.name)).toHaveFocus());
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(await screen.findByText(formatCurrency('30.00'))).toBeInTheDocument();
    // No origin variant: the preview counts every product that uses the profile.
    expect(changes).not.toHaveLength(0);
    for (const change of changes) {
      expect(change).toEqual({ kind: 'COST_PROFILE_EDIT', profileId: FLAG.id });
    }
  });

  it('opening the in-row editor scrolls the whole row into view once, not on every keystroke', async () => {
    serveProfiles([FLAG, BAG]);
    serveImpact(OWN_IMPACT);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    const scroll = spyOnScrollIntoView();
    try {
      await user.click(amountButton(FLAG.name));
      await user.type(amountInput(), '30');

      const row = amountInput().closest('li');
      expect(row).not.toBeNull();
      const rowCalls = scroll.calls.filter((call) => call.target === row);
      expect(rowCalls).toEqual([{ target: row, options: { block: 'nearest' } }]);
    } finally {
      scroll.restore();
    }
  });

  it('saving an amount of a profile used by other products opens the impact confirm first', async () => {
    const { patches } = serveProfiles([FLAG, BAG]);
    serveImpact(SHARED_IMPACT);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await typeRowAmount(user, FLAG.name, '30');
    await saveAmount(user);

    const confirm = await screen.findByRole('alertdialog');
    expect(within(confirm).getByText(tCosts('editConfirm.title'))).toBeInTheDocument();
    expect(within(confirm).getByText('Red shirt')).toBeInTheDocument();
    expect(patches).toHaveLength(0);

    await user.click(within(confirm).getByRole('button', { name: tCosts('editConfirm.confirm') }));

    await waitFor(() => expect(patches).toEqual([{ amountGross: '30.00' }]));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(panel()).toBeInTheDocument();
    await waitFor(() => expect(amountButton(FLAG.name)).toHaveFocus());
  });

  it('cancelling the confirm keeps the editor with the typed amount and returns to its save button', async () => {
    const { patches } = serveProfiles([FLAG]);
    serveImpact(SHARED_IMPACT);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await typeRowAmount(user, FLAG.name, '30');
    await saveAmount(user);
    await screen.findByRole('alertdialog');
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(amountInput()).toHaveValue('30');
    await waitFor(() =>
      expect(screen.getByRole('button', { name: tPopover('saveAmount') })).toHaveFocus(),
    );
    expect(patches).toHaveLength(0);
  });

  it('a refusal that a retry cannot change closes the confirm and keeps the typed amount', async () => {
    serveProfiles([FLAG]);
    serveImpact(SHARED_IMPACT);
    let calls = 0;
    const problem = problemApiError(404, 'NOT_FOUND').problem;
    server.use(
      http.patch(`${LIST_URL}/:profileId`, () => {
        calls += 1;
        return HttpResponse.json(problem, { status: 404 });
      }),
    );
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await typeRowAmount(user, FLAG.name, '30');
    await saveAmount(user);
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: tCosts('editConfirm.confirm') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(calls).toBe(1);
    expect(amountInput()).toHaveValue('30');
  });

  it('until the list is read again the row and its edit dialog show the saved amount', async () => {
    serveProfiles([FLAG, BAG]);
    serveImpact(OWN_IMPACT);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    // Every list read from here on waits, as on a slow network.
    const reread = hold();
    let rereads = 0;
    server.use(
      http.get(LIST_URL, async () => {
        rereads += 1;
        await reread.promise;
        return HttpResponse.json({
          data: [{ ...FLAG, amountGross: '30.00' }, BAG],
          meta: { nextCursor: null, hasMore: false },
        });
      }),
    );

    await typeRowAmount(user, FLAG.name, '30');
    await saveAmount(user);

    await waitFor(() => expect(amountButton(FLAG.name)).toHaveFocus());
    const row = within(rowOf(FLAG.name));
    expect(row.getByText(formatCurrency('30.00'))).toBeInTheDocument();
    expect(row.getByText(tCosts('panel.variantCount', { count: 3 }))).toBeInTheDocument();

    await user.click(nameButton(FLAG.name));
    const dialog = await screen.findByRole('dialog', { name: FLAG.name });
    expect(within(dialog).getByLabelText(tCosts('form.fields.amountGross'))).toHaveValue('30,00');
    // The list was asked for again and has not answered yet.
    expect(rereads).toBe(1);
    reread.release();
  });

  it('while an amount is being saved no edit dialog opens from the old amount', async () => {
    serveProfiles([FLAG, BAG]);
    serveImpact(OWN_IMPACT);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    const saving = hold();
    let writes = 0;
    server.use(
      http.patch(`${LIST_URL}/:profileId`, async () => {
        writes += 1;
        await saving.promise;
        return HttpResponse.json({ ...FLAG, amountGross: '30.00' });
      }),
      http.get(LIST_URL, () =>
        HttpResponse.json({
          data: [{ ...FLAG, amountGross: writes > 0 ? '30.00' : FLAG.amountGross }, BAG],
          meta: { nextCursor: null, hasMore: false },
        }),
      ),
    );

    await typeRowAmount(user, FLAG.name, '30');
    await saveAmount(user);
    await waitFor(() => expect(writes).toBe(1));
    // The seller leaves the editor before the answer: the row is back with the old amount.
    await user.click(screen.getByRole('button', { name: tPopover('cancelEdit') }));
    expect(nameButton(FLAG.name)).toBeDisabled();

    saving.release();
    await waitFor(() => expect(nameButton(FLAG.name)).toBeEnabled());
    await user.click(nameButton(FLAG.name));
    const dialog = await screen.findByRole('dialog', { name: FLAG.name });
    expect(within(dialog).getByLabelText(tCosts('form.fields.amountGross'))).toHaveValue('30,00');
  });

  it('Escape in the in-row editor leaves the amount unchanged', async () => {
    const { patches } = serveProfiles([FLAG, BAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await typeRowAmount(user, FLAG.name, '30');
    await user.keyboard('{Escape}');

    expect(screen.queryByLabelText(tPopover('amountInputLabel'))).toBeNull();
    // Only the editor closed: the panel stays, with the saved amount in the row.
    expect(panel()).toBeInTheDocument();
    expect(within(rowOf(FLAG.name)).getByText(formatCurrency('25.00'))).toBeInTheDocument();
    await waitFor(() => expect(amountButton(FLAG.name)).toHaveFocus());
    expect(patches).toHaveLength(0);
  });

  it('typing in the search leaves the in-row editor and keeps the focus in the search box', async () => {
    const { patches } = serveProfiles([FLAG, BAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    await typeRowAmount(user, FLAG.name, '30');

    await user.type(searchBox(), 'bag');
    await waitFor(() => expect(screen.queryByText(FLAG.name)).toBeNull());
    await user.clear(searchBox());

    // The row is back as a row: a reopened editor would take the focus from the search box.
    expect(await screen.findByText(FLAG.name)).toBeInTheDocument();
    expect(amountButton(FLAG.name)).toBeInTheDocument();
    expect(searchBox()).toHaveFocus();
    expect(patches).toHaveLength(0);
  });
});

describe('CostProfilesPanel dialogs', () => {
  const editDialog = (): Promise<HTMLElement> => screen.findByRole('dialog', { name: FLAG.name });

  it("a writer's row name opens the edit dialog with the history section collapsed, and opening it loads the versions", async () => {
    serveProfiles([FLAG]);
    let versionReads = 0;
    server.use(
      http.get(`${LIST_URL}/${FLAG.id}/versions`, () => {
        versionReads += 1;
        return HttpResponse.json({
          data: [
            {
              id: 'version-1',
              profileId: FLAG.id,
              organizationId: ORG_ID,
              version: 1,
              name: FLAG.name,
              type: FLAG.type,
              amountGross: '19.90',
              vatRate: 20,
              note: null,
              archivedAt: null,
              changedFields: [],
              changedBy: null,
              changedByName: null,
              changedByKind: 'SYSTEM',
              changedAt: '2026-04-01T10:00:00Z',
              changeReason: null,
            },
          ],
          meta: { cursor: null, hasMore: false, total: 1 },
        });
      }),
    );
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.click(nameButton(FLAG.name));
    const dialog = await editDialog();
    const trigger = within(dialog).getByRole('button', { name: tCosts('panel.history') });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(within(dialog).queryByText(tCosts('detail.history.event.created'))).toBeNull();
    // Above the buttons, inside the form.
    const cancel = within(dialog).getByRole('button', { name: tCosts('form.cancel') });
    expect(trigger.closest('form')).toBe(cancel.closest('form'));
    expect(trigger.compareDocumentPosition(cancel)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    expect(versionReads).toBe(0);

    await user.click(trigger);

    expect(
      await within(dialog).findByText(tCosts('detail.history.event.created')),
    ).toBeInTheDocument();
    expect(within(dialog).getByText(formatCurrency('19.90'))).toBeInTheDocument();
    expect(versionReads).toBe(1);
  });

  it('a failed history read offers a retry instead of saying there is no history', async () => {
    serveProfiles([FLAG]);
    const problem = problemApiError(500, 'INTERNAL_ERROR').problem;
    server.use(
      http.get(`${LIST_URL}/${FLAG.id}/versions`, () =>
        HttpResponse.json(problem, { status: 500 }),
      ),
    );
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.click(nameButton(FLAG.name));
    const dialog = await editDialog();
    await user.click(within(dialog).getByRole('button', { name: tCosts('panel.history') }));

    expect(
      await within(dialog).findByRole('button', { name: tCommon('retry') }),
    ).toBeInTheDocument();
    expect(within(dialog).queryByText(tCosts('detail.history.empty.title'))).toBeNull();
  });

  it("the edit dialog's content carries the height cap and the form sits in a scrolling body", async () => {
    serveProfiles([FLAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.click(nameButton(FLAG.name));
    const dialog = await editDialog();

    expect(dialog).toHaveClass('max-h-modal-tall', 'flex', 'flex-col');
    const body = dialog.querySelector('form')?.parentElement;
    expect(body).toHaveClass('min-h-0', 'flex-1', 'overflow-y-auto');
    // The title and the close button stay outside the scrolling body.
    expect(body?.contains(within(dialog).getByRole('heading', { name: FLAG.name }))).toBe(false);
    expect(body?.contains(within(dialog).getByRole('button', { name: tCommon('close') }))).toBe(
      false,
    );
  });

  it("Escape in the edit dialog closes the dialog, keeps the panel open and returns the focus to the row's name button", async () => {
    serveProfiles([FLAG, BAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.click(nameButton(FLAG.name));
    await editDialog();
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog', { name: FLAG.name })).toBeNull());
    expect(panel()).toBeInTheDocument();
    await waitFor(() => expect(nameButton(FLAG.name)).toHaveFocus());
  });

  it('the new button opens the create dialog with the role field, and closing it returns the focus to the button', async () => {
    serveProfiles([FLAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.click(newButton());
    const dialog = await screen.findByRole('dialog', { name: tCosts('createDialog.title') });
    expect(
      within(dialog).getByRole('radiogroup', { name: tCosts('form.fields.type') }),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: tCosts('panel.history') })).toBeNull();
    await user.click(within(dialog).getByRole('button', { name: tCosts('form.cancel') }));

    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: tCosts('createDialog.title') })).toBeNull(),
    );
    await waitFor(() => expect(newButton()).toHaveFocus());
  });

  it('a profile created from the empty state joins the list and returns the focus to the new button', async () => {
    const { creates } = serveProfiles([]);
    const { user } = renderPanel();

    await user.click(await screen.findByRole('button', { name: tCosts('empty.action') }));
    const dialog = await screen.findByRole('dialog', { name: tCosts('createDialog.title') });
    await user.type(within(dialog).getByLabelText(tCosts('form.fields.name')), 'Gift card');
    await user.type(within(dialog).getByLabelText(tCosts('form.fields.amountGross')), '5');
    await pickFormVatRate(user, '20');
    await user.click(within(dialog).getByRole('button', { name: tCosts('form.submit') }));

    await waitFor(() => expect(creates).toHaveLength(1));
    expect(creates[0]).toMatchObject({ name: 'Gift card', storeId: STORE_ID });
    expect(await screen.findByText('Gift card')).toBeInTheDocument();
    await waitFor(() => expect(newButton()).toHaveFocus());
  });

  it('an edit dialog stays open while its save is being sent, then closes', async () => {
    serveProfiles([FLAG, BAG]);
    const { user } = renderPanel();
    await user.click(
      await screen.findByRole('button', { name: tCosts('panel.editAria', { name: FLAG.name }) }),
    );
    const dialog = await editDialog();
    const saving = hold();
    let writes = 0;
    server.use(
      http.patch(`${LIST_URL}/:profileId`, async () => {
        writes += 1;
        await saving.promise;
        return HttpResponse.json(FLAG);
      }),
    );

    // Only the name changes, so the save is sent at once.
    await user.type(within(dialog).getByLabelText(tCosts('form.fields.name')), ' 2');
    await user.click(within(dialog).getByRole('button', { name: tCosts('form.submit') }));
    await waitFor(() => expect(writes).toBe(1));
    // A dialog closed now would leave the late answer to close whichever one is open by then.
    await user.keyboard('{Escape}');
    expect(dialog).toBeInTheDocument();

    saving.release();
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(panel()).toBeInTheDocument();
  });

  it('a create dialog stays open while its save is being sent, then closes', async () => {
    serveProfiles([FLAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    await user.click(newButton());
    const dialog = await screen.findByRole('dialog', { name: tCosts('createDialog.title') });
    const saving = hold();
    let writes = 0;
    server.use(
      http.post(LIST_URL, async () => {
        writes += 1;
        await saving.promise;
        return HttpResponse.json(BAG, { status: 201 });
      }),
    );

    await user.type(within(dialog).getByLabelText(tCosts('form.fields.name')), 'Gift card');
    await user.type(within(dialog).getByLabelText(tCosts('form.fields.amountGross')), '5');
    await pickFormVatRate(user, '20');
    await user.click(within(dialog).getByRole('button', { name: tCosts('form.submit') }));
    await waitFor(() => expect(writes).toBe(1));
    await user.keyboard('{Escape}');
    expect(dialog).toBeInTheDocument();

    saving.release();
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  });

  it('opening a dialog drops an amount save that is still being checked', async () => {
    const { patches } = serveProfiles([FLAG, BAG]);
    const preview = hold();
    let previews = 0;
    server.use(
      http.post(IMPACT_URL, async () => {
        previews += 1;
        await preview.promise;
        return HttpResponse.json(OWN_IMPACT);
      }),
    );
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await typeRowAmount(user, FLAG.name, '30');
    await saveAmount(user);
    await waitFor(() => expect(previews).toBeGreaterThan(0));
    await user.click(nameButton(BAG.name));
    await screen.findByRole('dialog', { name: BAG.name });
    preview.release();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(nameButton(BAG.name)).toHaveFocus());
    expect(patches).toHaveLength(0);
    expect(within(rowOf(FLAG.name)).getByText(formatCurrency('25.00'))).toBeInTheDocument();
  });
});
