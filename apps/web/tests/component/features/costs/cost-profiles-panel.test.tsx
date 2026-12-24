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

import {
  CostChargeBasis,
  type CostProfileListItem,
} from '@/features/costs/types/cost-profile.types';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { pickFormVatRate } from '../../../helpers/cost-profile-form';
import {
  amountButton,
  amountInput,
  BAG,
  FLAG,
  IMPACT_URL,
  LIST_URL,
  menuButton,
  nameButton,
  newButton,
  openRowMenu,
  ORG_ID,
  OWN_IMPACT,
  panel,
  renderPanel,
  rowOf,
  saveAmount,
  searchBox,
  serveImpact,
  serveProfiles,
  SHARED_IMPACT,
  STORE_ID,
  typeRowAmount,
} from '../../../helpers/cost-profiles-panel';
import { hold } from '../../../helpers/hold';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { screen, waitFor, within } from '../../../helpers/render';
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

/** A viewer's name button: it opens the read-only view. */
const viewButton = (name: string): HTMLElement =>
  screen.getByRole('button', { name: tCosts('panel.viewAria', { name }) });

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

  it('a per-order expense reads as such in its row, a per-unit one shows its role only', async () => {
    const parcelBag: CostProfileListItem = {
      ...BAG,
      id: '00000000-0000-0000-0000-0000000000c3',
      name: 'Parcel bag',
      chargeBasis: CostChargeBasis.PER_ORDER,
    };
    serveProfiles([FLAG, BAG, parcelBag]);
    renderPanel();

    await screen.findByText(parcelBag.name);
    const perOrder = within(rowOf(parcelBag.name));
    // The role text is what tells the two kinds of expense apart, so it wraps instead of
    // being cut.
    expect(perOrder.getByText(tCosts('panel.typePerOrder'))).not.toHaveClass('truncate');
    expect(perOrder.queryByText(tCosts('types.OTHER'))).toBeNull();
    const perUnit = within(rowOf(BAG.name));
    expect(perUnit.getByText(tCosts('types.OTHER'))).toBeInTheDocument();
    expect(perUnit.queryByText(tCosts('panel.typePerOrder'))).toBeNull();
    expect(within(rowOf(FLAG.name)).getByText(tCosts('types.COGS'))).toBeInTheDocument();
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

  it('a viewer sees the list but no create, edit, amount or menu control', async () => {
    serveProfiles([FLAG, BAG]);
    renderPanel('VIEWER');
    await screen.findByText(FLAG.name);

    expect(within(rowOf(FLAG.name)).getByText(formatCurrency('25.00'))).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: tCosts('panel.new') })).toBeNull();
    for (const { name } of [FLAG, BAG]) {
      expect(viewButton(name)).toHaveTextContent(name);
      expect(screen.queryByRole('button', { name: tCosts('panel.editAria', { name }) })).toBeNull();
      expect(
        screen.queryByRole('button', { name: tCosts('panel.editAmountAria', { name }) }),
      ).toBeNull();
      expect(
        screen.queryByRole('button', { name: tCosts('panel.rowActionsAria', { name }) }),
      ).toBeNull();
    }
    // Reading stays: the details and the products of a profile are open to every member, and
    // a row has no other control.
    expect(within(rowOf(FLAG.name)).getAllByRole('button')).toEqual([
      viewButton(FLAG.name),
      screen.getByRole('button', { name: tCosts('panel.showProductsAria', { name: FLAG.name }) }),
    ]);
    expect(within(rowOf(BAG.name)).getAllByRole('button')).toEqual([viewButton(BAG.name)]);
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

  it('a role with no profile shows the no-match text, not the first-profile one', async () => {
    serveProfiles([FLAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    await user.click(screen.getByRole('tab', { name: tCosts('types.OTHER') }));

    expect(await screen.findByText(tCosts('panel.noMatch'))).toBeInTheDocument();
    expect(screen.queryByText(tCosts('empty.title'))).toBeNull();
    expect(screen.queryByRole('button', { name: tCosts('empty.action') })).toBeNull();
  });

  it('a member sees the create button and the row menu', async () => {
    serveProfiles([FLAG]);
    renderPanel('MEMBER');
    await screen.findByText(FLAG.name);

    expect(newButton()).toBeInTheDocument();
    expect(menuButton(FLAG.name)).toBeInTheDocument();
  });

  it('a member with no profiles sees the create wording and its button', async () => {
    serveProfiles([]);
    renderPanel('MEMBER');

    expect(await screen.findByText(tCosts('empty.title'))).toBeInTheDocument();
    expect(screen.getByText(tCosts('empty.description'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: tCosts('empty.action') })).toBeInTheDocument();
    expect(screen.queryByText(tCosts('empty.descriptionReadOnly'))).toBeNull();
    expect(screen.queryByText(tCosts('panel.noMatch'))).toBeNull();
  });

  it('a viewer with no profiles sees the read-only description and no create button', async () => {
    serveProfiles([]);
    renderPanel('VIEWER');

    expect(await screen.findByText(tCosts('empty.title'))).toBeInTheDocument();
    expect(screen.getByText(tCosts('empty.descriptionReadOnly'))).toBeInTheDocument();
    expect(screen.queryByText(tCosts('empty.description'))).toBeNull();
    expect(screen.queryByRole('button', { name: tCosts('empty.action') })).toBeNull();
    expect(screen.queryByRole('button', { name: tCosts('panel.new') })).toBeNull();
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

    await user.click(screen.getByRole('button', { name: tCosts('panel.loadMore') }));

    expect(await screen.findByText(BAG.name)).toBeInTheDocument();
    expect(screen.getByText(FLAG.name)).toBeInTheDocument();
    expect(cursors).toEqual([null, 'cursor-2']);
    expect(screen.queryByRole('button', { name: tCosts('panel.loadMore') })).toBeNull();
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

  it("while an amount is being saved the row menu's edit is disabled too, until the save answers", async () => {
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
    await user.click(screen.getByRole('button', { name: tPopover('cancelEdit') }));
    const menu = await openRowMenu(user, FLAG.name);
    const edit = within(menu).getByRole('menuitem', { name: tCosts('panel.actions.edit') });
    expect(edit).toHaveAttribute('aria-disabled', 'true');

    saving.release();
    await waitFor(() => expect(edit).not.toHaveAttribute('aria-disabled'));
    await user.click(edit);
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

  it("Escape in an edit dialog opened from the row menu hands the focus back to that row's menu button", async () => {
    serveProfiles([FLAG, BAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    const menu = await openRowMenu(user, FLAG.name);
    await user.click(within(menu).getByRole('menuitem', { name: tCosts('panel.actions.edit') }));
    await editDialog();
    await user.keyboard('{Escape}');

    await waitFor(() => expect(screen.queryByRole('dialog', { name: FLAG.name })).toBeNull());
    expect(panel()).toBeInTheDocument();
    await waitFor(() => expect(menuButton(FLAG.name)).toHaveFocus());
  });

  it("a confirmed priced edit opened from the row menu hands the focus back to that row's menu button", async () => {
    const { patches } = serveProfiles([FLAG, BAG]);
    serveImpact(SHARED_IMPACT);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);

    const menu = await openRowMenu(user, FLAG.name);
    await user.click(within(menu).getByRole('menuitem', { name: tCosts('panel.actions.edit') }));
    const dialog = await editDialog();
    const amount = within(dialog).getByLabelText(tCosts('form.fields.amountGross'));
    await user.clear(amount);
    await user.type(amount, '30,00');
    await user.click(within(dialog).getByRole('button', { name: tCosts('form.submit') }));
    const confirm = await screen.findByRole('alertdialog');
    await user.click(within(confirm).getByRole('button', { name: tCosts('editConfirm.confirm') }));

    await waitFor(() => expect(patches).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(screen.queryByRole('dialog', { name: FLAG.name })).toBeNull());
    await waitFor(() => expect(menuButton(FLAG.name)).toHaveFocus());
  });

  it("a viewer's row name opens the read-only view and closing it returns the focus to the name", async () => {
    serveProfiles([FLAG, BAG]);
    const { user } = renderPanel('VIEWER');
    await screen.findByText(BAG.name);

    await user.click(viewButton(BAG.name));
    const view = await screen.findByRole('dialog', { name: tCosts('panel.viewTitle') });
    expect(within(view).getByText(BAG.name)).toBeInTheDocument();
    expect(within(view).queryByRole('textbox')).toBeNull();
    await user.keyboard('{Escape}');

    await waitFor(() => expect(view).not.toBeInTheDocument());
    expect(panel()).toBeInTheDocument();
    await waitFor(() => expect(viewButton(BAG.name)).toHaveFocus());

    // The next one shows its own profile.
    await user.click(viewButton(FLAG.name));
    const next = await screen.findByRole('dialog', { name: tCosts('panel.viewTitle') });
    expect(within(next).getByText(FLAG.name)).toBeInTheDocument();
    expect(within(next).queryByText(BAG.name)).toBeNull();
  });

  it("a writer's name still opens the edit dialog", async () => {
    serveProfiles([FLAG]);
    const { user } = renderPanel('MEMBER');
    await screen.findByText(FLAG.name);
    expect(
      screen.queryByRole('button', { name: tCosts('panel.viewAria', { name: FLAG.name }) }),
    ).toBeNull();

    await user.click(nameButton(FLAG.name));

    const dialog = await editDialog();
    expect(within(dialog).getByLabelText(tCosts('form.fields.name'))).toHaveValue(FLAG.name);
    expect(screen.queryByRole('dialog', { name: tCosts('panel.viewTitle') })).toBeNull();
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

  it('cancelling the create dialog opened from the empty state hands the focus to the new button', async () => {
    const { creates } = serveProfiles([]);
    const { user } = renderPanel();

    await user.click(await screen.findByRole('button', { name: tCosts('empty.action') }));
    const dialog = await screen.findByRole('dialog', { name: tCosts('createDialog.title') });
    await user.click(within(dialog).getByRole('button', { name: tCosts('form.cancel') }));

    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    await waitFor(() => expect(newButton()).toHaveFocus());
    expect(creates).toHaveLength(0);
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
