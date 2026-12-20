import { createTranslator } from 'next-intl';
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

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

const toastSuccess = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: toastSuccess, info: vi.fn(), error: vi.fn() } }));

import { CostsPageClient } from '@/features/costs/components/costs-page-client';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { TestScope } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { render, screen, waitFor, within } from '../../../helpers/render';

// Expected copy comes from the catalog so these tests stay ASCII.
const tCosts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs' });
const tRestore = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.restore',
});
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const API = 'http://localhost:3001/v1';
const LIST_URL = `${API}/organizations/${ORG_ID}/cost-profiles`;
const RESTORE_URL = `${API}/organizations/${ORG_ID}/cost-profiles/:profileId/restore`;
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
  archivedAt: '2026-05-02T00:00:00Z',
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-05-01T00:00:00Z',
  updatedAt: '2026-05-02T00:00:00Z',
};
const SECOND_PROFILE = {
  ...FIRST_PROFILE,
  id: '00000000-0000-0000-0000-0000000000c2',
  name: 'Shipping cost',
  type: 'SHIPPING',
};
type ArchivedProfile = typeof FIRST_PROFILE;

// The preview counts 12 linked variants; each write below reports its own count, as links
// can change between the preview and the confirm.
const PREVIEW: TodayOrderImpact = {
  businessDate: '2026-01-01',
  changedOrderCount: 4,
  uncalculableOrderCount: 0,
  recalculatedOrderCount: 4,
  linkedProductCount: 3,
  linkedVariantCount: 12,
  linkedNotOnSaleVariantCount: 2,
  otherProductCount: 0,
  sharedAcrossProducts: false,
  otherProducts: [],
};
// A profile with no linked variants: there is nothing to remove, so no choice is offered.
const NO_LINKS_PREVIEW: TodayOrderImpact = {
  ...PREVIEW,
  changedOrderCount: 0,
  recalculatedOrderCount: 0,
  linkedProductCount: 0,
  linkedVariantCount: 0,
  linkedNotOnSaleVariantCount: 0,
};

/** The profile id an impact preview request names, or null when it names none. */
function previewedProfileId(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('profileId' in body)) return null;
  return typeof body.profileId === 'string' ? body.profileId : null;
}

/** How the restore endpoint answers, and whether the profile leaves the archived view. */
type RestoreAnswer = (profile: ArchivedProfile) => { response: Response; leaves: boolean };

/** The write went through: the profile is active again. */
function restored(changedVariantCount: number): RestoreAnswer {
  return (profile) => ({
    leaves: true,
    response: HttpResponse.json({ ...profile, archivedAt: null, changedVariantCount }),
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
  return (profile) => {
    calls += 1;
    return calls === 1 ? first(profile) : then(profile);
  };
}

interface ServedRequests {
  /** Bodies of the restore requests, in order. */
  restoreBodies: unknown[];
  /** Bodies of the impact preview requests, in order. */
  impactBodies: unknown[];
}

// Serves the archived view (the active view is empty), the restore preview and the restore.
function servePage(
  rows: readonly ArchivedProfile[],
  answer: RestoreAnswer = restored(7),
  previewOf: (profileId: string | null) => TodayOrderImpact = () => PREVIEW,
): ServedRequests {
  let archived = [...rows];
  const served: ServedRequests = { restoreBodies: [], impactBodies: [] };
  server.use(
    http.get(LIST_URL, ({ request }) => {
      const showArchived = new URL(request.url).searchParams.get('archived') === 'true';
      return HttpResponse.json({
        data: showArchived ? archived : [],
        meta: { nextCursor: null, hasMore: false },
      });
    }),
    http.post(IMPACT_URL, async ({ request }) => {
      const body: unknown = await request.json();
      served.impactBodies.push(body);
      return HttpResponse.json(previewOf(previewedProfileId(body)));
    }),
    http.post(RESTORE_URL, async ({ request, params }) => {
      served.restoreBodies.push(await request.json());
      const profile = archived.find((row) => row.id === params['profileId']);
      if (profile === undefined)
        throw new Error(`No archived profile ${String(params['profileId'])}`);
      const { response, leaves } = answer(profile);
      if (leaves) archived = archived.filter((row) => row.id !== profile.id);
      return response;
    }),
  );
  return served;
}

function renderArchivedView(): ReturnType<typeof render>['user'] {
  const { user } = render(
    <NuqsTestHarness initialSearchParams="?archived=true">
      <TestScope>
        <CostsPageClient orgId={ORG_ID} storeId={STORE_ID} />
      </TestScope>
    </NuqsTestHarness>,
  );
  return user;
}

// The action menu button of the row that shows `name`, read at the moment of the call.
function rowActionsOf(name: string): HTMLElement {
  const row = screen.getByText(name).closest('tr');
  if (row === null) throw new Error(`No row shows ${name}`);
  return within(row).getByRole('button', { name: tCommon('dataTable.rowActions.trigger') });
}

// Opens the restore confirm of the row that shows `name`, once its preview has landed.
async function openRestore(
  user: ReturnType<typeof render>['user'],
  name: string,
): Promise<HTMLElement> {
  await screen.findByText(name);
  await user.click(rowActionsOf(name));
  const menu = await screen.findByRole('menu');
  await user.click(within(menu).getByText(tCosts('table.actions.restore')));
  const dialog = await screen.findByRole('alertdialog');
  await within(dialog).findByRole('radiogroup');
  return dialog;
}

function keepRadio(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('radio', { name: tRestore('options.keep.label') });
}

function removeRadio(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('radio', { name: tRestore('options.remove.label') });
}

async function dialogClosed(): Promise<void> {
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
}

beforeEach(() => toastSuccess.mockClear());

describe('CostsPageClient restore', () => {
  it('the restore dialog opens from the row menu with the restore preview', async () => {
    const served = servePage([FIRST_PROFILE]);
    const user = renderArchivedView();

    const dialog = await openRestore(user, FIRST_PROFILE.name);

    expect(within(dialog).getByRole('heading', { name: tRestore('confirmTitle') })).toBeVisible();
    expect(
      within(dialog).getByText(tRestore('linkedLine', { count: 12, notOnSale: 2 })),
    ).toBeInTheDocument();
    expect(keepRadio(dialog)).toBeChecked();
    expect(served.impactBodies).toEqual([
      { kind: 'COST_PROFILE_RESTORE', profileId: FIRST_PROFILE.id },
    ]);
    expect(served.restoreBodies).toEqual([]);
  });

  it('confirm with the links kept sends one restore with links KEEP and toasts the server count', async () => {
    const served = servePage([FIRST_PROFILE], restored(7));
    const user = renderArchivedView();
    const dialog = await openRestore(user, FIRST_PROFILE.name);

    await user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

    await dialogClosed();
    expect(served.restoreBodies).toEqual([{ links: 'KEEP' }]);
    // The write's count (7), not the preview's (12).
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(tRestore('toastKeep', { count: 7 }));
  });

  it('choosing remove sends links REMOVE and toasts the removed count', async () => {
    const served = servePage([FIRST_PROFILE], restored(3));
    const user = renderArchivedView();
    const dialog = await openRestore(user, FIRST_PROFILE.name);

    await user.click(removeRadio(dialog));
    await user.click(within(dialog).getByRole('button', { name: tRestore('confirmRemove') }));

    await dialogClosed();
    expect(served.restoreBodies).toEqual([{ links: 'REMOVE' }]);
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(tRestore('toastRemove', { count: 3 }));
  });

  it('cancel sends no restore request', async () => {
    const served = servePage([FIRST_PROFILE]);
    const user = renderArchivedView();
    const dialog = await openRestore(user, FIRST_PROFILE.name);

    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await dialogClosed();
    expect(served.restoreBodies).toEqual([]);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('a remove chosen and then cancelled does not carry over: the next restore keeps the links', async () => {
    const served = servePage([FIRST_PROFILE, SECOND_PROFILE]);
    const user = renderArchivedView();
    const first = await openRestore(user, FIRST_PROFILE.name);
    await user.click(removeRadio(first));
    await user.click(within(first).getByRole('button', { name: tCommon('cancel') }));
    await dialogClosed();

    const second = await openRestore(user, SECOND_PROFILE.name);

    expect(keepRadio(second)).toBeChecked();
    expect(removeRadio(second)).not.toBeChecked();
    await user.click(within(second).getByRole('button', { name: tRestore('confirmKeep') }));
    await dialogClosed();
    expect(served.restoreBodies).toEqual([{ links: 'KEEP' }]);
  });

  it('a remove chosen and then cancelled does not reach a next dialog that offers no choice', async () => {
    // The second profile has no linked variants, so its dialog shows no choice at all.
    const served = servePage([FIRST_PROFILE, SECOND_PROFILE], restored(0), (profileId) =>
      profileId === SECOND_PROFILE.id ? NO_LINKS_PREVIEW : PREVIEW,
    );
    const user = renderArchivedView();
    const first = await openRestore(user, FIRST_PROFILE.name);
    await user.click(removeRadio(first));
    await user.click(within(first).getByRole('button', { name: tCommon('cancel') }));
    await dialogClosed();

    await user.click(rowActionsOf(SECOND_PROFILE.name));
    const menu = await screen.findByRole('menu');
    await user.click(within(menu).getByText(tCosts('table.actions.restore')));
    const second = await screen.findByRole('alertdialog');
    await within(second).findByText(tRestore('linkedLine', { count: 0, notOnSale: 0 }));

    expect(within(second).queryByRole('radiogroup')).toBeNull();
    const confirm = within(second).getByRole('button', { name: tRestore('confirmKeep') });
    expect(confirm).toHaveClass('bg-primary');
    await user.click(confirm);
    await dialogClosed();
    expect(served.restoreBodies).toEqual([{ links: 'KEEP' }]);
  });

  describe('a refused restore', () => {
    const STALE_ROW_CASES = [
      { status: 409, code: 'COST_PROFILE_NOT_ARCHIVED' },
      { status: 404, code: 'COST_PROFILE_NOT_FOUND' },
    ];

    it.each(STALE_ROW_CASES)(
      'a stale row ($code) closes the confirm with no success toast and leaves the archived view',
      async ({ status, code }) => {
        const served = servePage([FIRST_PROFILE, SECOND_PROFILE], refusedAsStale(status, code));
        const user = renderArchivedView();
        const dialog = await openRestore(user, FIRST_PROFILE.name);

        await user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

        await dialogClosed();
        expect(served.restoreBodies).toEqual([{ links: 'KEEP' }]);
        expect(toastSuccess).not.toHaveBeenCalled();
        // The row is read again and leaves; the focus goes to the row that takes its place.
        await waitFor(() => expect(screen.queryByText(FIRST_PROFILE.name)).toBeNull());
        await waitFor(() => expect(rowActionsOf(SECOND_PROFILE.name)).toHaveFocus());
      },
    );

    it("a lost write permission (403) closes the confirm, keeps the row and hands the focus back to the row's action menu button", async () => {
      const served = servePage([FIRST_PROFILE, SECOND_PROFILE], refusedRowStays(403, 'FORBIDDEN'));
      const user = renderArchivedView();
      const dialog = await openRestore(user, FIRST_PROFILE.name);

      await user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

      await dialogClosed();
      expect(served.restoreBodies).toEqual([{ links: 'KEEP' }]);
      expect(toastSuccess).not.toHaveBeenCalled();
      // The row did not leave the archived view, so the focus stays on it, not its neighbour.
      expect(screen.getByText(FIRST_PROFILE.name)).toBeInTheDocument();
      await waitFor(() => expect(rowActionsOf(FIRST_PROFILE.name)).toHaveFocus());
    });

    const RETRYABLE_CASES: ReadonlyArray<{ label: string; answer: RestoreAnswer }> = [
      { label: 'busy write (503)', answer: refusedRowStays(503, 'COST_WRITE_BUSY') },
      { label: 'rate limit (429)', answer: refusedRowStays(429, 'RATE_LIMITED') },
      { label: 'request with no answer', answer: unanswered() },
    ];

    it.each(RETRYABLE_CASES)(
      'a $label keeps the confirm open, and a retry restores',
      async ({ answer }) => {
        const served = servePage([FIRST_PROFILE], onceThen(answer, restored(5)));
        const user = renderArchivedView();
        const dialog = await openRestore(user, FIRST_PROFILE.name);
        const confirm = within(dialog).getByRole('button', { name: tRestore('confirmKeep') });

        await user.click(confirm);

        await waitFor(() => expect(served.restoreBodies).toHaveLength(1));
        await waitFor(() => expect(confirm).toBeEnabled());
        expect(screen.getByRole('alertdialog')).toBe(dialog);
        expect(toastSuccess).not.toHaveBeenCalled();

        await user.click(confirm);

        await dialogClosed();
        expect(served.restoreBodies).toEqual([{ links: 'KEEP' }, { links: 'KEEP' }]);
        expect(toastSuccess).toHaveBeenCalledWith(tRestore('toastKeep', { count: 5 }));
      },
    );
  });

  describe('focus after the restore confirm closes', () => {
    it("a restored row hands the focus to the next row's action menu button", async () => {
      servePage([FIRST_PROFILE, SECOND_PROFILE]);
      const user = renderArchivedView();
      const dialog = await openRestore(user, FIRST_PROFILE.name);

      await user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

      await waitFor(() => expect(screen.queryByText(FIRST_PROFILE.name)).toBeNull());
      await waitFor(() => expect(rowActionsOf(SECOND_PROFILE.name)).toHaveFocus());
    });

    it("the last restored row hands the focus to the previous row's action menu button", async () => {
      servePage([FIRST_PROFILE, SECOND_PROFILE]);
      const user = renderArchivedView();
      const dialog = await openRestore(user, SECOND_PROFILE.name);

      await user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

      await waitFor(() => expect(screen.queryByText(SECOND_PROFILE.name)).toBeNull());
      await waitFor(() => expect(rowActionsOf(FIRST_PROFILE.name)).toHaveFocus());
    });

    it("restoring the only row hands the focus to the header's create button", async () => {
      servePage([FIRST_PROFILE]);
      const user = renderArchivedView();
      const dialog = await openRestore(user, FIRST_PROFILE.name);

      await user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

      await waitFor(() => expect(screen.queryByText(FIRST_PROFILE.name)).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: tCosts('page.createCta') })).toHaveFocus(),
      );
    });

    it("a cancel hands the focus back to the row's action menu button", async () => {
      servePage([FIRST_PROFILE, SECOND_PROFILE]);
      const user = renderArchivedView();
      const dialog = await openRestore(user, SECOND_PROFILE.name);

      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

      await dialogClosed();
      await waitFor(() => expect(rowActionsOf(SECOND_PROFILE.name)).toHaveFocus());
    });

    it("opening and cancelling the confirm keeps every row's action menu button mounted", async () => {
      // A remounted button is a new node: a focus handed to the old one would land nowhere.
      servePage([FIRST_PROFILE, SECOND_PROFILE]);
      const user = renderArchivedView();
      await screen.findByText(SECOND_PROFILE.name);
      const ownBefore = rowActionsOf(FIRST_PROFILE.name);
      const otherBefore = rowActionsOf(SECOND_PROFILE.name);

      const dialog = await openRestore(user, FIRST_PROFILE.name);
      await user.click(removeRadio(dialog));
      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));
      await dialogClosed();

      expect(rowActionsOf(FIRST_PROFILE.name)).toBe(ownBefore);
      expect(rowActionsOf(SECOND_PROFILE.name)).toBe(otherBefore);
    });
  });
});
