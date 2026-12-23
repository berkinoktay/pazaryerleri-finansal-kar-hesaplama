import { formatCurrency } from '@pazarsync/utils';
import { QueryClient } from '@tanstack/react-query';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

const toastSuccess = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: toastSuccess, info: vi.fn(), error: vi.fn() } }));

import type { CostProfileListItem } from '@/features/costs/types/cost-profile.types';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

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
  OWN_IMPACT,
  panel,
  renderPanel,
  rowOf,
  saveAmount,
  searchBox,
  type ServedProfiles,
  serveImpact,
  serveProfiles,
  typeRowAmount,
  type User,
} from '../../../helpers/cost-profiles-panel';
import { hold } from '../../../helpers/hold';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { screen, waitFor, within } from '../../../helpers/render';

// Expected copy comes from the catalog so these tests stay ASCII.
const tCosts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs' });
const tRestore = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.restore',
});
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });
const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});

const ARCHIVED_AT = '2026-05-02T00:00:00Z';
const OLD_FLAG: CostProfileListItem = {
  ...FLAG,
  id: '00000000-0000-0000-0000-0000000000d1',
  name: 'Old flag',
  archivedAt: ARCHIVED_AT,
};
const OLD_BAG: CostProfileListItem = {
  ...BAG,
  id: '00000000-0000-0000-0000-0000000000d2',
  name: 'Old bag',
  archivedAt: ARCHIVED_AT,
};

// Archiving the profile leaves three of today's orders without a cost.
const BARE_IMPACT: TodayOrderImpact = {
  ...OWN_IMPACT,
  changedOrderCount: 3,
  uncalculableOrderCount: 3,
};
// The preview counts 12 linked variants; each restore below reports its own count, as links
// can change between the preview and the confirm.
const RESTORE_IMPACT: TodayOrderImpact = {
  ...OWN_IMPACT,
  changedOrderCount: 4,
  recalculatedOrderCount: 4,
  linkedProductCount: 3,
  linkedVariantCount: 12,
  linkedNotOnSaleVariantCount: 2,
};
// A profile with no linked variants: there is nothing to remove, so no choice is offered.
const NO_LINKS_IMPACT: TodayOrderImpact = {
  ...OWN_IMPACT,
  linkedProductCount: 0,
  linkedVariantCount: 0,
};

const archivedSwitch = (): HTMLElement =>
  screen.getByRole('switch', { name: tCosts('panel.showArchived') });

async function dialogClosed(): Promise<void> {
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
}

/** Keeps the archive requests by profile id; an archived profile leaves the active view. */
function serveArchive(store: ServedProfiles): string[] {
  const archives: string[] = [];
  server.use(
    http.post(`${LIST_URL}/:profileId/archive`, ({ params }) => {
      const profileId = String(params['profileId']);
      archives.push(profileId);
      return HttpResponse.json(store.setArchivedAt(profileId, ARCHIVED_AT));
    }),
  );
  return archives;
}

/** Opens the archive confirm from the row's menu, once its impact has loaded. */
async function openArchive(user: User, name: string): Promise<HTMLElement> {
  await screen.findByText(name);
  const menu = await openRowMenu(user, name);
  await user.click(within(menu).getByRole('menuitem', { name: tCosts('panel.actions.archive') }));
  const dialog = await screen.findByRole('alertdialog');
  await within(dialog).findByText(tImpact('uncalculableCost', { count: 3 }));
  return dialog;
}

const confirmArchive = (user: User, dialog: HTMLElement): Promise<void> =>
  user.click(within(dialog).getByRole('button', { name: tCosts('archive.confirm') }));
const cancel = (user: User, dialog: HTMLElement): Promise<void> =>
  user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

describe('CostProfilesPanel archived view', () => {
  it('the switch sends archived=true and back, together with the search and the role', async () => {
    const { lists } = serveProfiles([FLAG, BAG, OLD_FLAG, OLD_BAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    expect(screen.getByRole('list', { name: tCosts('panel.title') })).toBeInTheDocument();
    expect(archivedSwitch()).not.toBeChecked();

    await user.click(archivedSwitch());

    expect(await screen.findByText(OLD_FLAG.name)).toBeInTheDocument();
    expect(screen.getByText(OLD_BAG.name)).toBeInTheDocument();
    expect(screen.queryByText(FLAG.name)).toBeNull();
    expect(
      screen.getByRole('list', { name: tCosts('panel.archivedListLabel') }),
    ).toBeInTheDocument();
    expect(lists.at(-1)).toEqual({ q: null, type: null, archived: 'true', cursor: null });

    await user.click(screen.getByRole('tab', { name: tCosts('types.OTHER') }));
    await user.type(searchBox(), 'bag');
    await waitFor(() =>
      expect(lists.at(-1)).toEqual({ q: 'bag', type: 'OTHER', archived: 'true', cursor: null }),
    );
    expect(await screen.findByText(OLD_BAG.name)).toBeInTheDocument();
    expect(screen.queryByText(OLD_FLAG.name)).toBeNull();

    await user.click(archivedSwitch());

    expect(await screen.findByText(BAG.name)).toBeInTheDocument();
    expect(screen.queryByText(OLD_BAG.name)).toBeNull();
    expect(lists.at(-1)).toEqual({ q: 'bag', type: 'OTHER', archived: 'false', cursor: null });
  });

  it('a closed panel forgets the archived view', async () => {
    serveProfiles([FLAG, OLD_FLAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    await user.click(archivedSwitch());
    await screen.findByText(OLD_FLAG.name);

    await user.click(within(panel()).getByRole('button', { name: tCommon('close') }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(screen.getByRole('button', { name: 'Open panel' }));

    expect(await screen.findByText(FLAG.name)).toBeInTheDocument();
    expect(archivedSwitch()).not.toBeChecked();
    expect(screen.queryByText(OLD_FLAG.name)).toBeNull();
  });

  it('the archived view with no archived profile says so and offers no create button', async () => {
    serveProfiles([]);
    const { user } = renderPanel();
    await screen.findByText(tCosts('empty.title'));

    await user.click(archivedSwitch());

    const status = await screen.findByText(tCosts('panel.noArchived'));
    expect(status).toHaveAttribute('role', 'status');
    expect(screen.queryByText(tCosts('empty.title'))).toBeNull();
    expect(screen.queryByRole('button', { name: tCosts('empty.action') })).toBeNull();
    expect(screen.queryByText(tCosts('panel.noMatch'))).toBeNull();
  });

  it('the archived view with a search that matches nothing shows the no-match text', async () => {
    serveProfiles([FLAG, OLD_FLAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    await user.click(archivedSwitch());
    await screen.findByText(OLD_FLAG.name);

    await user.type(searchBox(), 'zzz');

    expect(await screen.findByText(tCosts('panel.noMatch'))).toBeInTheDocument();
    expect(screen.queryByText(tCosts('panel.noArchived'))).toBeNull();
  });

  it('a failed archived list shows the retry row', async () => {
    serveProfiles([FLAG, OLD_FLAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    const problem = problemApiError(500, 'INTERNAL_ERROR').problem;
    server.use(http.get(LIST_URL, () => HttpResponse.json(problem, { status: 500 })));

    await user.click(archivedSwitch());

    expect(await screen.findByText(tPopover('profilesLoadError'))).toBeInTheDocument();
    expect(screen.queryByText(tCosts('panel.noArchived'))).toBeNull();

    serveProfiles([FLAG, OLD_FLAG]);
    await user.click(screen.getByRole('button', { name: tCommon('retry') }));
    expect(await screen.findByText(OLD_FLAG.name)).toBeInTheDocument();
  });

  it('switching the view leaves an open amount editor', async () => {
    const { patches } = serveProfiles([FLAG, OLD_FLAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    await typeRowAmount(user, FLAG.name, '30');

    await user.click(archivedSwitch());
    await screen.findByText(OLD_FLAG.name);
    await user.click(archivedSwitch());

    // The row is back as a row, not in the editor it was left in.
    expect(await screen.findByText(FLAG.name)).toBeInTheDocument();
    expect(amountButton(FLAG.name)).toBeInTheDocument();
    expect(screen.queryByLabelText(tPopover('amountInputLabel'))).toBeNull();
    expect(patches).toHaveLength(0);
  });

  it('a viewer sees the archived switch and the rows but no row menu', async () => {
    serveProfiles([FLAG, OLD_FLAG]);
    const { user } = renderPanel('VIEWER');
    await screen.findByText(FLAG.name);
    expect(
      screen.queryByRole('button', { name: tCosts('panel.rowActionsAria', { name: FLAG.name }) }),
    ).toBeNull();

    await user.click(archivedSwitch());

    expect(await screen.findByText(OLD_FLAG.name)).toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: tCosts('panel.rowActionsAria', { name: OLD_FLAG.name }),
      }),
    ).toBeNull();
  });
});

// The app keeps a list it read before and reads it again only once a write marks it: the default
// test client drops the list as soon as its view is left, which hides what a kept one shows.
describe('CostProfilesPanel view read again after a write', () => {
  const keepingClient = (): QueryClient =>
    new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: Infinity, staleTime: Infinity },
        mutations: { retry: false },
      },
    });
  const loadingStatus = (): HTMLElement => screen.getByRole('status', { name: tCommon('loading') });

  /** Sees the empty archived view, goes back and archives the store's only profile. */
  async function archiveAfterEmptyArchive(): Promise<User> {
    serveArchive(serveProfiles([FLAG]));
    serveImpact(BARE_IMPACT);
    const { user } = renderPanel('OWNER', keepingClient());
    await screen.findByText(FLAG.name);
    await user.click(archivedSwitch());
    await screen.findByText(tCosts('panel.noArchived'));
    await user.click(archivedSwitch());
    await confirmArchive(user, await openArchive(user, FLAG.name));
    await dialogClosed();
    await screen.findByText(tCosts('empty.title'));
    return user;
  }

  it('an archived view that was empty shows loading, not the empty text, until the read answers', async () => {
    const user = await archiveAfterEmptyArchive();
    const reread = hold();
    server.use(
      http.get(LIST_URL, async () => {
        await reread.promise;
        return HttpResponse.json({
          data: [{ ...FLAG, archivedAt: ARCHIVED_AT }],
          meta: { nextCursor: null, hasMore: false },
        });
      }),
    );

    await user.click(archivedSwitch());

    expect(loadingStatus()).toBeInTheDocument();
    expect(screen.queryByText(tCosts('panel.noArchived'))).toBeNull();
    reread.release();
    expect(await screen.findByText(FLAG.name)).toBeInTheDocument();
  });

  it('an archived view that was empty shows the retry row when the read fails', async () => {
    const user = await archiveAfterEmptyArchive();
    const problem = problemApiError(500, 'INTERNAL_ERROR').problem;
    server.use(http.get(LIST_URL, () => HttpResponse.json(problem, { status: 500 })));

    await user.click(archivedSwitch());

    expect(await screen.findByText(tPopover('profilesLoadError'))).toBeInTheDocument();
    expect(screen.queryByText(tCosts('panel.noArchived'))).toBeNull();

    serveProfiles([{ ...FLAG, archivedAt: ARCHIVED_AT }]);
    await user.click(screen.getByRole('button', { name: tCommon('retry') }));
    expect(await screen.findByText(FLAG.name)).toBeInTheDocument();
    expect(searchBox()).toHaveFocus();
  });

  it('an active view that was empty does not offer a first profile while a restored one is read', async () => {
    serveRestore(serveProfiles([OLD_FLAG]));
    serveImpact(RESTORE_IMPACT);
    const { user } = renderPanel('OWNER', keepingClient());
    await screen.findByText(tCosts('empty.title'));
    await user.click(archivedSwitch());
    await confirmKeep(user, await openRestore(user, OLD_FLAG.name));
    await dialogClosed();
    await screen.findByText(tCosts('panel.noArchived'));
    const reread = hold();
    server.use(
      http.get(LIST_URL, async () => {
        await reread.promise;
        return HttpResponse.json({
          data: [{ ...OLD_FLAG, archivedAt: null }],
          meta: { nextCursor: null, hasMore: false },
        });
      }),
    );

    await user.click(archivedSwitch());

    expect(loadingStatus()).toBeInTheDocument();
    expect(screen.queryByText(tCosts('empty.title'))).toBeNull();
    reread.release();
    expect(await screen.findByText(OLD_FLAG.name)).toBeInTheDocument();
  });
});

describe('CostProfilesPanel create from the archived view', () => {
  it('a created profile brings back the whole active list, which shows it', async () => {
    const { creates } = serveProfiles([FLAG, OLD_FLAG]);
    const { user } = renderPanel();
    await user.click(archivedSwitch());
    await screen.findByText(OLD_FLAG.name);
    await user.click(screen.getByRole('tab', { name: tCosts('types.COGS') }));
    await user.type(searchBox(), 'old');
    await screen.findByText(OLD_FLAG.name);

    await user.click(newButton());
    const dialog = await screen.findByRole('dialog', { name: tCosts('createDialog.title') });
    await user.type(within(dialog).getByLabelText(tCosts('form.fields.name')), 'Gift card');
    await user.type(within(dialog).getByLabelText(tCosts('form.fields.amountGross')), '5');
    await pickFormVatRate(user, '20');
    await user.click(within(dialog).getByRole('button', { name: tCosts('form.submit') }));

    await waitFor(() => expect(creates).toHaveLength(1));
    expect(await screen.findByText('Gift card')).toBeInTheDocument();
    expect(screen.getByText(FLAG.name)).toBeInTheDocument();
    expect(screen.queryByText(OLD_FLAG.name)).toBeNull();
    expect(archivedSwitch()).not.toBeChecked();
    expect(searchBox()).toHaveValue('');
    expect(screen.getByRole('tab', { name: tCosts('panel.typeAll') })).toHaveAttribute(
      'aria-selected',
      'true',
    );
    await waitFor(() => expect(newButton()).toHaveFocus());
  });
});

describe('CostProfilesPanel row menu', () => {
  it('a row renders exactly one actions button', async () => {
    serveProfiles([FLAG, BAG]);
    renderPanel();
    await screen.findByText(FLAG.name);

    for (const { name } of [FLAG, BAG]) {
      expect(
        screen.getAllByRole('button', { name: tCosts('panel.rowActionsAria', { name }) }),
      ).toHaveLength(1);
    }
  });

  it('an active row offers edit and archive, an archived row edit and restore', async () => {
    serveProfiles([FLAG, OLD_FLAG]);
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    const itemNames = (menu: HTMLElement): (string | null)[] =>
      within(menu)
        .getAllByRole('menuitem')
        .map((item) => item.textContent);

    expect(itemNames(await openRowMenu(user, FLAG.name))).toEqual([
      tCosts('panel.actions.edit'),
      tCosts('panel.actions.archive'),
    ]);
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    // Escape closed the menu only.
    expect(panel()).toBeInTheDocument();
    await user.click(archivedSwitch());
    await screen.findByText(OLD_FLAG.name);

    expect(itemNames(await openRowMenu(user, OLD_FLAG.name))).toEqual([
      tCosts('panel.actions.edit'),
      tCosts('panel.actions.restore'),
    ]);
  });

  it("an archived row's name opens the edit dialog and its amount opens the in-row editor", async () => {
    serveProfiles([OLD_FLAG]);
    const { user } = renderPanel();
    await user.click(archivedSwitch());
    await screen.findByText(OLD_FLAG.name);

    await user.click(nameButton(OLD_FLAG.name));
    expect(await screen.findByRole('dialog', { name: OLD_FLAG.name })).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: OLD_FLAG.name })).toBeNull());

    await user.click(amountButton(OLD_FLAG.name));
    expect(amountInput()).toHaveFocus();
  });

  it("an archived row's count link calls onShowProducts", async () => {
    serveProfiles([OLD_FLAG]);
    const { user, onShowProducts } = renderPanel();
    await user.click(archivedSwitch());
    await screen.findByText(OLD_FLAG.name);

    await user.click(
      screen.getByRole('button', {
        name: tCosts('panel.showProductsAria', { name: OLD_FLAG.name }),
      }),
    );

    expect(onShowProducts).toHaveBeenCalledTimes(1);
    expect(onShowProducts).toHaveBeenCalledWith(OLD_FLAG);
  });
});

describe('CostProfilesPanel archive', () => {
  it("the archive dialog says how many of today's orders become not calculable", async () => {
    serveProfiles([FLAG]);
    serveImpact(BARE_IMPACT);
    const { user } = renderPanel();

    const dialog = await openArchive(user, FLAG.name);

    expect(within(dialog).getByText(tCosts('archive.confirmTitle'))).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('uncalculableCost', { count: 3 }))).toBeInTheDocument();
  });

  it('archives after confirm', async () => {
    const archives = serveArchive(serveProfiles([FLAG, BAG]));
    const changes = serveImpact(BARE_IMPACT);
    const { user } = renderPanel();

    const dialog = await openArchive(user, FLAG.name);
    expect(changes).toEqual([{ kind: 'COST_PROFILE_ARCHIVE', profileId: FLAG.id }]);
    expect(archives).toEqual([]);
    await confirmArchive(user, dialog);

    await dialogClosed();
    expect(archives).toEqual([FLAG.id]);
    await waitFor(() => expect(screen.queryByText(FLAG.name)).toBeNull());
    expect(panel()).toBeInTheDocument();
    // The archived profile waits in the archived view.
    await user.click(archivedSwitch());
    expect(await screen.findByText(FLAG.name)).toBeInTheDocument();
  });

  it('an archived row leaves the list even when the read after it fails', async () => {
    const archives = serveArchive(serveProfiles([FLAG, BAG]));
    serveImpact(BARE_IMPACT);
    let failedReads = 0;
    server.use(
      http.get(LIST_URL, () => {
        if (archives.length === 0) {
          return HttpResponse.json({
            data: [FLAG, BAG],
            meta: { nextCursor: null, hasMore: false },
          });
        }
        failedReads += 1;
        return HttpResponse.json(
          { type: 'about:blank', title: 'x', status: 500, code: 'INTERNAL_ERROR', detail: 'x' },
          { status: 500 },
        );
      }),
    );
    const { user } = renderPanel();
    await confirmArchive(user, await openArchive(user, FLAG.name));
    await dialogClosed();
    await waitFor(() => expect(failedReads).toBeGreaterThan(0));

    // A row still offering "archive" would look as if the write had done nothing.
    expect(screen.queryByText(FLAG.name)).toBeNull();
    expect(screen.getByText(BAG.name)).toBeInTheDocument();
  });

  it('load more cannot cut off the list read that takes the archived row away', async () => {
    const archives = serveArchive(serveProfiles([FLAG, BAG]));
    serveImpact(BARE_IMPACT);
    const LATER = { ...BAG, id: '00000000-0000-0000-0000-0000000000c3', name: 'Later page' };
    const reread = hold();
    server.use(
      http.get(LIST_URL, async ({ request }) => {
        if (new URL(request.url).searchParams.get('cursor') !== null) {
          return HttpResponse.json({ data: [LATER], meta: { nextCursor: null, hasMore: false } });
        }
        if (archives.length > 0) await reread.promise;
        return HttpResponse.json({
          data: archives.length > 0 ? [BAG] : [FLAG, BAG],
          meta: { nextCursor: 'cursor-2', hasMore: true },
        });
      }),
    );
    const { user } = renderPanel();
    const loadMore = (): HTMLElement =>
      screen.getByRole('button', { name: tCosts('panel.loadMore') });
    await confirmArchive(user, await openArchive(user, FLAG.name));
    await dialogClosed();

    // The seller asks for more rows while the list is still being read again.
    await user.click(loadMore());
    reread.release();

    await waitFor(() => expect(screen.queryByText(FLAG.name)).toBeNull());
    await waitFor(() => expect(loadMore()).toBeEnabled());
    await user.click(loadMore());
    expect(await screen.findByText(LATER.name)).toBeInTheDocument();
    expect(screen.getByText(BAG.name)).toBeInTheDocument();
  });

  it('cancel sends no archive request', async () => {
    const archives = serveArchive(serveProfiles([FLAG]));
    serveImpact(BARE_IMPACT);
    const { user } = renderPanel();

    await cancel(user, await openArchive(user, FLAG.name));

    await dialogClosed();
    expect(archives).toEqual([]);
    expect(screen.getByText(FLAG.name)).toBeInTheDocument();
  });

  it('the archive dialog does not claim that orders are unaffected', async () => {
    serveProfiles([FLAG]);
    serveImpact(BARE_IMPACT);
    const { user } = renderPanel();

    const dialog = await openArchive(user, FLAG.name);

    const descriptionId = dialog.getAttribute('aria-describedby');
    const description = descriptionId === null ? null : document.getElementById(descriptionId);
    expect(description).toHaveTextContent(tCosts('archive.confirmDescription'));
    expect(description).not.toHaveTextContent(/etkilenmez/);
    // Only the impact body speaks about earlier days, exactly once.
    expect(within(dialog).getAllByText(tImpact('pastDaysUnchanged'))).toHaveLength(1);
  });

  it('starting an archive drops an amount save that is still being checked', async () => {
    const { patches } = serveProfiles([FLAG, BAG]);
    const preview = hold();
    let previews = 0;
    server.use(
      http.post(IMPACT_URL, async () => {
        previews += 1;
        await preview.promise;
        return HttpResponse.json(BARE_IMPACT);
      }),
    );
    const { user } = renderPanel();
    await screen.findByText(FLAG.name);
    await typeRowAmount(user, FLAG.name, '30');
    await saveAmount(user);
    await waitFor(() => expect(previews).toBeGreaterThan(0));

    const menu = await openRowMenu(user, BAG.name);
    await user.click(within(menu).getByRole('menuitem', { name: tCosts('panel.actions.archive') }));
    const dialog = await screen.findByRole('alertdialog');
    preview.release();
    await within(dialog).findByText(tImpact('uncalculableCost', { count: 3 }));
    // One dialog only: the amount save asks nothing on top of it.
    expect(within(dialog).getByText(tCosts('archive.confirmTitle'))).toBeInTheDocument();
    expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
    await cancel(user, dialog);

    await dialogClosed();
    expect(patches).toHaveLength(0);
    expect(within(rowOf(FLAG.name)).getByText(formatCurrency('25.00'))).toBeInTheDocument();
  });

  describe('focus after the archive confirm closes', () => {
    it("a cancel hands the focus back to the row's menu button", async () => {
      serveArchive(serveProfiles([FLAG, BAG]));
      serveImpact(BARE_IMPACT);
      const { user } = renderPanel();

      await cancel(user, await openArchive(user, BAG.name));

      await dialogClosed();
      await waitFor(() => expect(menuButton(BAG.name)).toHaveFocus());
    });

    it("opening and cancelling the confirm keeps every row's menu button mounted", async () => {
      // A remounted button is a new node: a focus handed to the old one would land nowhere.
      serveArchive(serveProfiles([FLAG, BAG]));
      serveImpact(BARE_IMPACT);
      const { user } = renderPanel();
      await screen.findByText(FLAG.name);
      const ownBefore = menuButton(FLAG.name);
      const otherBefore = menuButton(BAG.name);

      await cancel(user, await openArchive(user, FLAG.name));
      await dialogClosed();

      expect(menuButton(FLAG.name)).toBe(ownBefore);
      expect(menuButton(BAG.name)).toBe(otherBefore);
    });

    it("an archived row hands the focus to the next row's menu button", async () => {
      serveArchive(serveProfiles([FLAG, BAG]));
      serveImpact(BARE_IMPACT);
      const { user } = renderPanel();

      await confirmArchive(user, await openArchive(user, FLAG.name));

      await waitFor(() => expect(screen.queryByText(FLAG.name)).toBeNull());
      await waitFor(() => expect(menuButton(BAG.name)).toHaveFocus());
    });

    it('a list read that lands after the hand-over leaves the focus on the next row', async () => {
      const store = serveProfiles([FLAG, BAG]);
      serveImpact(BARE_IMPACT);
      const { user } = renderPanel();
      const dialog = await openArchive(user, FLAG.name);
      // The read after the archive is held until the focus has moved, as a slow network does.
      // It also brings a profile made elsewhere, which tells when it has landed.
      const ELSEWHERE = { ...BAG, id: '00000000-0000-0000-0000-0000000000c4', name: 'Elsewhere' };
      const reread = hold();
      server.use(
        http.get(LIST_URL, async () => {
          await reread.promise;
          return HttpResponse.json({
            data: [BAG, ELSEWHERE],
            meta: { nextCursor: null, hasMore: false },
          });
        }),
      );
      serveArchive(store);

      await confirmArchive(user, dialog);
      await waitFor(() => expect(menuButton(BAG.name)).toHaveFocus());
      expect(screen.queryByText(FLAG.name)).toBeNull();
      reread.release();

      expect(await screen.findByText(ELSEWHERE.name)).toBeInTheDocument();
      expect(menuButton(BAG.name)).toHaveFocus();
    });

    it('archiving the only row hands the focus to the new button', async () => {
      serveArchive(serveProfiles([FLAG]));
      serveImpact(BARE_IMPACT);
      const { user } = renderPanel();

      await confirmArchive(user, await openArchive(user, FLAG.name));

      await waitFor(() => expect(screen.queryByText(FLAG.name)).toBeNull());
      await waitFor(() => expect(newButton()).toHaveFocus());
    });

    it("with another row's amount editor open, archiving a row hands the focus to that neighbour's menu button, not to the new button", async () => {
      serveArchive(serveProfiles([FLAG, BAG]));
      serveImpact(BARE_IMPACT);
      const { user } = renderPanel();
      await screen.findByText(FLAG.name);
      await user.click(amountButton(FLAG.name));
      expect(amountInput()).toHaveFocus();

      await confirmArchive(user, await openArchive(user, BAG.name));

      await waitFor(() => expect(screen.queryByText(BAG.name)).toBeNull());
      await waitFor(() => expect(menuButton(FLAG.name)).toHaveFocus());
    });
  });
});

/** How the restore endpoint answers, and whether the profile leaves the archived view. */
type RestoreAnswer = (profileId: string) => { response: Response; leaves: boolean };

/** The write went through: the profile is active again. */
function restored(changedVariantCount: number): RestoreAnswer {
  return (profileId) => ({
    leaves: true,
    response: HttpResponse.json({
      ...(profileId === OLD_BAG.id ? OLD_BAG : OLD_FLAG),
      archivedAt: null,
      changedVariantCount,
    }),
  });
}

/** Another tab restored or deleted the profile first: it is no longer archived, and this write is refused. */
function refusedAsStale(status: number, code: string): RestoreAnswer {
  return () => ({
    leaves: true,
    response: HttpResponse.json(problemApiError(status, code).problem, { status }),
  });
}

/**
 * A refusal that leaves the profile archived: one a retry may get through (a busy write, a
 * rate limit) or one it cannot (the write permission was lost).
 */
function refusedRowStays(status: number, code: string): RestoreAnswer {
  return () => ({
    leaves: false,
    response: HttpResponse.json(problemApiError(status, code).problem, { status }),
  });
}

/** The request got no answer at all. */
function unanswered(): RestoreAnswer {
  return () => ({ leaves: false, response: HttpResponse.error() });
}

/** Answers the first restore with `first` and every later one with `then`. */
function onceThen(first: RestoreAnswer, then: RestoreAnswer): RestoreAnswer {
  let calls = 0;
  return (profileId) => {
    calls += 1;
    return calls === 1 ? first(profileId) : then(profileId);
  };
}

/** Keeps the bodies of the restore requests, in order. */
function serveRestore(store: ServedProfiles, answer: RestoreAnswer = restored(7)): unknown[] {
  const bodies: unknown[] = [];
  server.use(
    http.post(`${LIST_URL}/:profileId/restore`, async ({ request, params }) => {
      bodies.push(await request.json());
      const profileId = String(params['profileId']);
      const { response, leaves } = answer(profileId);
      if (leaves) store.setArchivedAt(profileId, null);
      return response;
    }),
  );
  return bodies;
}

/** Renders the panel and turns the archived view on. */
async function renderArchivedView(): Promise<User> {
  const { user } = renderPanel();
  await user.click(archivedSwitch());
  return user;
}

/** Chooses restore in the row's menu. */
async function chooseRestore(user: User, name: string): Promise<HTMLElement> {
  await screen.findByText(name);
  const menu = await openRowMenu(user, name);
  await user.click(within(menu).getByRole('menuitem', { name: tCosts('panel.actions.restore') }));
  return screen.findByRole('alertdialog');
}

/** Opens the restore confirm from the row's menu, once its preview has landed. */
async function openRestore(user: User, name: string): Promise<HTMLElement> {
  const dialog = await chooseRestore(user, name);
  await within(dialog).findByRole('radiogroup');
  return dialog;
}

const keepRadio = (dialog: HTMLElement): HTMLElement =>
  within(dialog).getByRole('radio', { name: tRestore('options.keep.label') });
const removeRadio = (dialog: HTMLElement): HTMLElement =>
  within(dialog).getByRole('radio', { name: tRestore('options.remove.label') });
const confirmKeep = (user: User, dialog: HTMLElement): Promise<void> =>
  user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

describe('CostProfilesPanel restore', () => {
  beforeEach(() => toastSuccess.mockClear());

  it("the restore dialog opens from an archived row's menu with the restore preview", async () => {
    const restores = serveRestore(serveProfiles([OLD_FLAG]));
    const changes = serveImpact(RESTORE_IMPACT);
    const user = await renderArchivedView();

    const dialog = await openRestore(user, OLD_FLAG.name);

    expect(within(dialog).getByRole('heading', { name: tRestore('confirmTitle') })).toBeVisible();
    expect(
      within(dialog).getByText(tRestore('linkedLine', { count: 12, notOnSale: 2 })),
    ).toBeInTheDocument();
    expect(keepRadio(dialog)).toBeChecked();
    expect(changes).toEqual([{ kind: 'COST_PROFILE_RESTORE', profileId: OLD_FLAG.id }]);
    expect(restores).toEqual([]);
  });

  it('confirm with the links kept sends one restore with links KEEP and toasts the server count', async () => {
    const restores = serveRestore(serveProfiles([OLD_FLAG]), restored(7));
    serveImpact(RESTORE_IMPACT);
    const user = await renderArchivedView();

    await confirmKeep(user, await openRestore(user, OLD_FLAG.name));

    await dialogClosed();
    expect(restores).toEqual([{ links: 'KEEP' }]);
    // The write's count (7), not the preview's (12).
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(tRestore('toastKeep', { count: 7 }));
    // The list says so too, and the restored profile is back in the active view.
    expect(await screen.findByText(tCosts('panel.noArchived'))).toBeInTheDocument();
    await user.click(archivedSwitch());
    expect(await screen.findByText(OLD_FLAG.name)).toBeInTheDocument();
  });

  it('choosing remove sends links REMOVE and toasts the removed count', async () => {
    const restores = serveRestore(serveProfiles([OLD_FLAG]), restored(3));
    serveImpact(RESTORE_IMPACT);
    const user = await renderArchivedView();
    const dialog = await openRestore(user, OLD_FLAG.name);

    await user.click(removeRadio(dialog));
    await user.click(within(dialog).getByRole('button', { name: tRestore('confirmRemove') }));

    await dialogClosed();
    expect(restores).toEqual([{ links: 'REMOVE' }]);
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(tRestore('toastRemove', { count: 3 }));
  });

  it('cancel sends no restore request', async () => {
    const restores = serveRestore(serveProfiles([OLD_FLAG]));
    serveImpact(RESTORE_IMPACT);
    const user = await renderArchivedView();

    await cancel(user, await openRestore(user, OLD_FLAG.name));

    await dialogClosed();
    expect(restores).toEqual([]);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('a remove chosen and then cancelled does not carry over: the next restore keeps the links', async () => {
    const restores = serveRestore(serveProfiles([OLD_FLAG, OLD_BAG]));
    serveImpact(RESTORE_IMPACT);
    const user = await renderArchivedView();
    const first = await openRestore(user, OLD_FLAG.name);
    await user.click(removeRadio(first));
    await cancel(user, first);
    await dialogClosed();

    const second = await openRestore(user, OLD_BAG.name);

    expect(keepRadio(second)).toBeChecked();
    expect(removeRadio(second)).not.toBeChecked();
    await confirmKeep(user, second);
    await dialogClosed();
    expect(restores).toEqual([{ links: 'KEEP' }]);
  });

  it('a remove chosen and then cancelled does not reach a next dialog that offers no choice', async () => {
    const restores = serveRestore(serveProfiles([OLD_FLAG, OLD_BAG]), restored(0));
    serveImpact(RESTORE_IMPACT);
    const user = await renderArchivedView();
    const first = await openRestore(user, OLD_FLAG.name);
    await user.click(removeRadio(first));
    await cancel(user, first);
    await dialogClosed();

    // The second profile has no linked variants, so its dialog shows no choice at all.
    serveImpact(NO_LINKS_IMPACT);
    const second = await chooseRestore(user, OLD_BAG.name);
    await within(second).findByText(tRestore('linkedLine', { count: 0, notOnSale: 0 }));
    expect(within(second).queryByRole('radiogroup')).toBeNull();
    await confirmKeep(user, second);

    await dialogClosed();
    expect(restores).toEqual([{ links: 'KEEP' }]);
  });

  describe('a refused restore', () => {
    it.each([
      { status: 409, code: 'COST_PROFILE_NOT_ARCHIVED' },
      { status: 404, code: 'COST_PROFILE_NOT_FOUND' },
    ])(
      'a stale row ($code) closes the confirm with no success toast and leaves the archived view',
      async ({ status, code }) => {
        const restores = serveRestore(
          serveProfiles([OLD_FLAG, OLD_BAG]),
          refusedAsStale(status, code),
        );
        serveImpact(RESTORE_IMPACT);
        const user = await renderArchivedView();

        await confirmKeep(user, await openRestore(user, OLD_FLAG.name));

        await dialogClosed();
        expect(restores).toEqual([{ links: 'KEEP' }]);
        expect(toastSuccess).not.toHaveBeenCalled();
        // The row is read again and leaves; the focus goes to the row that takes its place.
        await waitFor(() => expect(screen.queryByText(OLD_FLAG.name)).toBeNull());
        await waitFor(() => expect(menuButton(OLD_BAG.name)).toHaveFocus());
      },
    );

    it('a lost write permission (403) closes the confirm, keeps the row and its focus', async () => {
      const restores = serveRestore(
        serveProfiles([OLD_FLAG, OLD_BAG]),
        refusedRowStays(403, 'FORBIDDEN'),
      );
      serveImpact(RESTORE_IMPACT);
      const user = await renderArchivedView();

      await confirmKeep(user, await openRestore(user, OLD_FLAG.name));

      await dialogClosed();
      expect(restores).toEqual([{ links: 'KEEP' }]);
      expect(toastSuccess).not.toHaveBeenCalled();
      expect(screen.getByText(OLD_FLAG.name)).toBeInTheDocument();
      await waitFor(() => expect(menuButton(OLD_FLAG.name)).toHaveFocus());
    });

    const RETRYABLE_CASES: ReadonlyArray<{ label: string; answer: RestoreAnswer }> = [
      { label: 'busy write (503)', answer: refusedRowStays(503, 'COST_WRITE_BUSY') },
      { label: 'rate limit (429)', answer: refusedRowStays(429, 'RATE_LIMITED') },
      { label: 'request with no answer', answer: unanswered() },
    ];

    it.each(RETRYABLE_CASES)(
      'a $label keeps the confirm open, and a retry restores',
      async ({ answer }) => {
        const restores = serveRestore(serveProfiles([OLD_FLAG]), onceThen(answer, restored(5)));
        serveImpact(RESTORE_IMPACT);
        const user = await renderArchivedView();
        const dialog = await openRestore(user, OLD_FLAG.name);
        const confirm = within(dialog).getByRole('button', { name: tRestore('confirmKeep') });

        await user.click(confirm);

        await waitFor(() => expect(restores).toHaveLength(1));
        await waitFor(() => expect(confirm).toBeEnabled());
        expect(screen.getByRole('alertdialog')).toBe(dialog);
        expect(toastSuccess).not.toHaveBeenCalled();

        await user.click(confirm);

        await dialogClosed();
        expect(restores).toEqual([{ links: 'KEEP' }, { links: 'KEEP' }]);
        expect(toastSuccess).toHaveBeenCalledWith(tRestore('toastKeep', { count: 5 }));
      },
    );
  });

  describe('focus after the restore confirm closes', () => {
    it("a restored row hands the focus to the next row's menu button", async () => {
      serveRestore(serveProfiles([OLD_FLAG, OLD_BAG]));
      serveImpact(RESTORE_IMPACT);
      const user = await renderArchivedView();

      await confirmKeep(user, await openRestore(user, OLD_FLAG.name));

      await waitFor(() => expect(screen.queryByText(OLD_FLAG.name)).toBeNull());
      await waitFor(() => expect(menuButton(OLD_BAG.name)).toHaveFocus());
    });

    it("the last restored row hands the focus to the previous row's menu button", async () => {
      serveRestore(serveProfiles([OLD_FLAG, OLD_BAG]));
      serveImpact(RESTORE_IMPACT);
      const user = await renderArchivedView();

      await confirmKeep(user, await openRestore(user, OLD_BAG.name));

      await waitFor(() => expect(screen.queryByText(OLD_BAG.name)).toBeNull());
      await waitFor(() => expect(menuButton(OLD_FLAG.name)).toHaveFocus());
    });

    it('restoring the only row hands the focus to the new button', async () => {
      serveRestore(serveProfiles([OLD_FLAG]));
      serveImpact(RESTORE_IMPACT);
      const user = await renderArchivedView();

      await confirmKeep(user, await openRestore(user, OLD_FLAG.name));

      await waitFor(() => expect(screen.queryByText(OLD_FLAG.name)).toBeNull());
      await waitFor(() => expect(newButton()).toHaveFocus());
    });

    it("a cancel hands the focus back to the row's menu button", async () => {
      serveRestore(serveProfiles([OLD_FLAG, OLD_BAG]));
      serveImpact(RESTORE_IMPACT);
      const user = await renderArchivedView();

      await cancel(user, await openRestore(user, OLD_BAG.name));

      await dialogClosed();
      await waitFor(() => expect(menuButton(OLD_BAG.name)).toHaveFocus());
    });

    it("opening and cancelling the confirm keeps every row's menu button mounted", async () => {
      serveRestore(serveProfiles([OLD_FLAG, OLD_BAG]));
      serveImpact(RESTORE_IMPACT);
      const user = await renderArchivedView();
      await screen.findByText(OLD_FLAG.name);
      const ownBefore = menuButton(OLD_FLAG.name);
      const otherBefore = menuButton(OLD_BAG.name);

      await cancel(user, await openRestore(user, OLD_FLAG.name));
      await dialogClosed();

      expect(menuButton(OLD_FLAG.name)).toBe(ownBefore);
      expect(menuButton(OLD_BAG.name)).toBe(otherBefore);
    });
  });
});
