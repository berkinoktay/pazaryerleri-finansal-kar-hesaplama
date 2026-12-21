import { createTranslator, NextIntlClientProvider } from 'next-intl';
import * as React from 'react';
import { QueryClientProvider, type QueryClient } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
}));

// The page sends the seller back to the list when the profile turns out to be gone.
const routerReplace = vi.hoisted(() => vi.fn());
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...props }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
  useRouter: () => ({ push: vi.fn(), replace: routerReplace, refresh: vi.fn() }),
}));

const toastSuccess = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: toastSuccess, info: vi.fn(), error: vi.fn() } }));
// CostProfileDetail reads `useCan`, so its renders mount `TestScope` (the real
// `CurrentScopeProvider`), which imports the router (mocked above) and two server actions.
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

import { formatCurrency } from '@pazarsync/utils';

import { CostProfileDetail } from '@/features/costs/components/cost-profile-detail';
import { EM_DASH } from '@/lib/format-percent';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

import { FORMATS } from '../../../../src/i18n/formats';
import enMessages from '../../../../messages/en.json';
import trMessages from '../../../../messages/tr.json';
import { problemApiError, validationApiError } from '../../../helpers/api-error';
import { pickFormVatRate } from '../../../helpers/cost-profile-form';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { hold } from '../../../helpers/hold';
import { whileOfflineRendered } from '../../../helpers/offline';
import { render, screen, waitFor, within, createTestQueryClient } from '../../../helpers/render';
import { server, http, HttpResponse } from '../../../helpers/msw';

type Role = NonNullable<TestScopeProps['role']>;

function makeWrapper(role: Role = 'OWNER', queryClient?: QueryClient) {
  return function Wrapper({ children }: { children: React.ReactNode }): React.ReactElement {
    return (
      <QueryClientProvider client={queryClient ?? createTestQueryClient()}>
        <NextIntlClientProvider
          locale="tr"
          messages={trMessages}
          formats={FORMATS}
          timeZone="Europe/Istanbul"
        >
          <TestScope role={role}>{children}</TestScope>
        </NextIntlClientProvider>
      </QueryClientProvider>
    );
  };
}

function renderWithIntl(ui: React.ReactElement, role: Role = 'OWNER', queryClient?: QueryClient) {
  return render(ui, { wrapper: makeWrapper(role, queryClient) });
}

// ─── Constants ────────────────────────────────────────────────────────────────

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILE_ID = 'profile-uuid-0001';
const ARCHIVE_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/archive`;
const IMPACT_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

// Expected copy comes from the catalog so these tests stay ASCII.
const tDetail = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.detail' });
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });
const tForm = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.form' });
const tTypes = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.types' });
const tEditConfirm = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.editConfirm',
});
const tRestore = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.restore',
});
const tNetwork = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.networkStatus',
});
// The form shows the quick cost entry's message for an amount above the stored ceiling.
const tQuickCostErrors = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickCost.errors',
});
const tVatRates = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.vatRates',
});
// A stored rate outside the current rates is labelled with the cost editor's VAT option copy.
const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});

// ─── Fixtures ────────────────────────────────────────────────────────────────

const MOCK_PROFILE = {
  id: PROFILE_ID,
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Hammadde COGS',
  type: 'COGS',
  amountGross: '25.50',
  vatRate: 18,
  note: null,
  archivedAt: null,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-04-01T10:00:00Z',
  updatedAt: '2026-04-01T10:00:00Z',
};

const MOCK_VERSIONS_RESPONSE = {
  data: [
    {
      id: 'v1-id',
      profileId: PROFILE_ID,
      organizationId: ORG_ID,
      version: 1,
      name: 'Hammadde COGS',
      type: 'COGS',
      amountGross: '25.50',
      vatRate: 18,
      note: null,
      archivedAt: null,
      changedFields: [],
      changedBy: null,
      changedAt: '2026-04-01T10:00:00Z',
      changeReason: null,
    },
  ],
  meta: { cursor: null, hasMore: false, total: 1 },
};

const MOCK_VARIANTS_RESPONSE = {
  data: [],
  meta: { cursor: null, hasMore: false, total: 0 },
};

// ─── Default MSW handlers for the detail page ────────────────────────────────

function setupDefaultHandlers() {
  server.use(
    http.get(`http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`, () =>
      HttpResponse.json(MOCK_PROFILE),
    ),
    http.get(
      `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/versions`,
      () => HttpResponse.json(MOCK_VERSIONS_RESPONSE),
    ),
    http.get(
      `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/attached-variants`,
      () => HttpResponse.json(MOCK_VARIANTS_RESPONSE),
    ),
  );
}

function countArchives(): () => number {
  let calls = 0;
  server.use(
    http.post(ARCHIVE_URL, () => {
      calls += 1;
      return HttpResponse.json({ ...MOCK_PROFILE, archivedAt: '2026-05-01T12:00:00Z' });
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
        otherProductCount: 0,
        sharedAcrossProducts: false,
        otherProducts: [],
        linkedNotOnSaleVariantCount: 0,
      }),
    ),
  );
}

const ZERO_IMPACT: TodayOrderImpact = {
  businessDate: '2026-01-01',
  changedOrderCount: 0,
  uncalculableOrderCount: 0,
  recalculatedOrderCount: 0,
  linkedProductCount: 0,
  linkedVariantCount: 0,
  linkedNotOnSaleVariantCount: 0,
  otherProductCount: 0,
  sharedAcrossProducts: false,
  otherProducts: [],
};

// The profile is linked to two products; three of today's orders change.
const SHARED_IMPACT: TodayOrderImpact = {
  ...ZERO_IMPACT,
  changedOrderCount: 3,
  recalculatedOrderCount: 3,
  linkedProductCount: 2,
  linkedVariantCount: 2,
  otherProductCount: 2,
  sharedAcrossProducts: true,
  otherProducts: [
    { productId: 'product-a', title: 'Blue shirt', imageUrl: null },
    { productId: 'product-b', title: 'Red shirt', imageUrl: null },
  ],
};

// Serves the preview with the given impact and counts the preview requests.
function serveImpact(impact: TodayOrderImpact): () => number {
  let calls = 0;
  server.use(
    http.post(IMPACT_URL, () => {
      calls += 1;
      return HttpResponse.json(impact);
    }),
  );
  return () => calls;
}

function serveFailedImpact(): void {
  server.use(
    http.post(IMPACT_URL, () =>
      HttpResponse.json(
        {
          type: 'about:blank',
          title: 'Internal Server Error',
          status: 500,
          code: 'INTERNAL_ERROR',
          detail: 'boom',
        },
        { status: 500, headers: { 'content-type': 'application/problem+json' } },
      ),
    ),
  );
}

// Counts the PATCH requests and keeps their bodies.
function servePatch(): { bodies: unknown[] } {
  const bodies: unknown[] = [];
  server.use(
    http.patch(
      `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
      async ({ request }) => {
        const body: unknown = await request.json();
        bodies.push(body);
        return HttpResponse.json(MOCK_PROFILE);
      },
    ),
  );
  return { bodies };
}

// Answers every PATCH with a problem of the given status and code; counts the requests.
function serveRefusedPatch(status: number, code: string): () => number {
  let calls = 0;
  const problem = problemApiError(status, code).problem;
  server.use(
    http.patch(
      `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
      () => {
        calls += 1;
        return HttpResponse.json(problem, {
          status,
          headers: { 'content-type': 'application/problem+json' },
        });
      },
    ),
  );
  return () => calls;
}

// Renders the page, waits for the form and submits a new amount.
async function submitNewAmount(amount: string): Promise<{
  user: ReturnType<typeof renderWithIntl>['user'];
}> {
  const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
  const input = await screen.findByLabelText(tForm('fields.amountGross'));
  await user.clear(input);
  await user.type(input, amount);
  await user.click(screen.getByRole('button', { name: tForm('submit') }));
  return { user };
}

async function openArchiveDialog(): Promise<{
  dialog: HTMLElement;
  user: ReturnType<typeof renderWithIntl>['user'];
}> {
  const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
  await user.click(await screen.findByRole('button', { name: tDetail('actions.archive') }));
  const dialog = await screen.findByRole('alertdialog');
  return { dialog, user };
}

// ─── Restore ─────────────────────────────────────────────────────────────────

const PROFILE_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`;
const RESTORE_URL = `${PROFILE_URL}/restore`;
const ARCHIVED_AT = '2026-05-01T12:00:00Z';

// The restore preview counts 12 linked variants (2 not on sale); each write below reports
// its own count, as links can change between the preview and the confirm.
const RESTORE_PREVIEW: TodayOrderImpact = {
  ...ZERO_IMPACT,
  changedOrderCount: 4,
  recalculatedOrderCount: 4,
  linkedProductCount: 3,
  linkedVariantCount: 12,
  linkedNotOnSaleVariantCount: 2,
};

/** How the restore endpoint answers, and whether the profile is active afterwards. */
type RestoreAnswer = () => { response: Response; active: boolean };

/** The write went through: the profile is active again. */
function restoredWith(changedVariantCount: number): RestoreAnswer {
  return () => ({
    active: true,
    response: HttpResponse.json({ ...MOCK_PROFILE, archivedAt: null, changedVariantCount }),
  });
}

/**
 * A refused restore. `active` is true when another tab restored the profile first, so the
 * profile reads as active from then on.
 */
function refusedRestore(status: number, code: string, active = false): RestoreAnswer {
  return () => ({
    active,
    response: HttpResponse.json(problemApiError(status, code).problem, {
      status,
      headers: { 'content-type': 'application/problem+json' },
    }),
  });
}

/** The request got no answer at all. */
function unansweredRestore(): RestoreAnswer {
  return () => ({ active: false, response: HttpResponse.error() });
}

/** Answers the first restore with `first` and every later one with `then`. */
function onceThen(first: RestoreAnswer, then: RestoreAnswer): RestoreAnswer {
  let calls = 0;
  return () => {
    calls += 1;
    return calls === 1 ? first() : then();
  };
}

interface RestoreRequests {
  /** Bodies of the restore requests, in order. */
  restoreBodies: unknown[];
  /** Bodies of the impact preview requests, in order. */
  impactBodies: unknown[];
  /** How many times the attached variants tab was read. */
  attachedVariantReads: () => number;
}

// Serves an archived profile, its restore preview and the restore. The profile reads as
// active once a restore made it so.
function serveArchivedProfile(answer: RestoreAnswer = restoredWith(7)): RestoreRequests {
  let active = false;
  let attachedVariantReads = 0;
  const served: RestoreRequests = {
    restoreBodies: [],
    impactBodies: [],
    attachedVariantReads: () => attachedVariantReads,
  };
  server.use(
    http.get(PROFILE_URL, () =>
      HttpResponse.json({ ...MOCK_PROFILE, archivedAt: active ? null : ARCHIVED_AT }),
    ),
    http.get(`${PROFILE_URL}/versions`, () => HttpResponse.json(MOCK_VERSIONS_RESPONSE)),
    http.get(`${PROFILE_URL}/attached-variants`, () => {
      attachedVariantReads += 1;
      return HttpResponse.json(MOCK_VARIANTS_RESPONSE);
    }),
    http.post(IMPACT_URL, async ({ request }) => {
      served.impactBodies.push(await request.json());
      return HttpResponse.json(RESTORE_PREVIEW);
    }),
    http.post(RESTORE_URL, async ({ request }) => {
      served.restoreBodies.push(await request.json());
      const answered = answer();
      if (answered.active) active = true;
      return answered.response;
    }),
  );
  return served;
}

// Opens the restore confirm from the header, once its preview has landed with the choice.
async function openRestoreDialog(queryClient?: QueryClient): Promise<{
  dialog: HTMLElement;
  user: ReturnType<typeof renderWithIntl>['user'];
}> {
  const { user } = renderWithIntl(
    <CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />,
    'OWNER',
    queryClient,
  );
  await user.click(await screen.findByRole('button', { name: tDetail('actions.restore') }));
  const dialog = await screen.findByRole('alertdialog');
  await within(dialog).findByRole('radiogroup');
  return { dialog, user };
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

// The tabs mount only after the profile query resolves (loading shows a
// PageSkeleton), so by first paint the versions query has resolved too and the
// history tab's accessible name includes its count chip ("Gecmis 1"). Match by
// prefix. Unicode escapes spell G-e-cedilla-m-i-s-with-cedilla in ASCII source.
const HISTORY_TAB_NAME = /^Ge\u00e7mi\u015f/;

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('CostProfileDetail', () => {
  it('renders the profile name in the page header once loaded', async () => {
    setupDefaultHandlers();
    renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
    expect(await screen.findByRole('heading', { name: 'Hammadde COGS' })).toBeInTheDocument();
  });

  it('renders the three tabs: Detay, Geçmiş, Bağlı varyantlar', async () => {
    setupDefaultHandlers();
    renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
    expect(await screen.findByRole('tab', { name: 'Detay' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: HISTORY_TAB_NAME })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Bağlı varyantlar' })).toBeInTheDocument();
  });

  it('shows the edit form (with save button) on the Detay tab', async () => {
    setupDefaultHandlers();
    renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
    // Detay tab is active by default; form renders with a Kaydet button
    expect(await screen.findByRole('button', { name: 'Kaydet' })).toBeInTheDocument();
  });

  it('switches to the Geçmiş tab and shows history content', async () => {
    setupDefaultHandlers();
    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
    await screen.findByRole('tab', { name: HISTORY_TAB_NAME });
    await user.click(screen.getByRole('tab', { name: HISTORY_TAB_NAME }));
    // The history timeline classifies version 1 as the "created" event and
    // renders its label (costs.detail.history.event.created) — not a "v1" string.
    expect(await screen.findByText('Oluşturuldu')).toBeInTheDocument();
  });

  it('switches to the Bağlı varyantlar tab and shows empty state', async () => {
    setupDefaultHandlers();
    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
    await screen.findByRole('tab', { name: 'Bağlı varyantlar' });
    await user.click(screen.getByRole('tab', { name: 'Bağlı varyantlar' }));
    expect(await screen.findByText('Bağlı varyant yok')).toBeInTheDocument();
  });

  it('shows "Arşivle" action button for an active profile', async () => {
    setupDefaultHandlers();
    renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
    expect(await screen.findByRole('button', { name: 'Arşivle' })).toBeInTheDocument();
  });

  it('shows "Geri yükle" action button for an archived profile', async () => {
    server.use(
      http.get(`http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`, () =>
        HttpResponse.json({ ...MOCK_PROFILE, archivedAt: '2026-05-01T12:00:00Z' }),
      ),
      http.get(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/versions`,
        () => HttpResponse.json(MOCK_VERSIONS_RESPONSE),
      ),
      http.get(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/attached-variants`,
        () => HttpResponse.json(MOCK_VARIANTS_RESPONSE),
      ),
    );
    renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
    expect(await screen.findByRole('button', { name: 'Geri yükle' })).toBeInTheDocument();
  });

  describe('a viewer sees no write control', () => {
    it('a viewer sees the profile as text, without a form', async () => {
      setupDefaultHandlers();
      renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />, 'VIEWER');
      await screen.findByRole('heading', { name: MOCK_PROFILE.name });

      const panel = screen.getByRole('tabpanel');
      expect(within(panel).queryByRole('textbox')).toBeNull();
      expect(within(panel).queryByRole('combobox')).toBeNull();
      expect(within(panel).queryByRole('button')).toBeNull();
      expect(screen.queryByRole('button', { name: tForm('submit') })).toBeNull();
      expect(screen.queryByRole('button', { name: tForm('cancel') })).toBeNull();

      expect(within(panel).getByText(tForm('fields.amountGross'))).toBeInTheDocument();
      expect(within(panel).getByText(MOCK_PROFILE.name)).toBeInTheDocument();
      expect(within(panel).getByText(formatCurrency('25.50'))).toBeInTheDocument();
      expect(within(panel).getByText('%18')).toBeInTheDocument();
      // The profile has no note.
      expect(within(panel).getByText(EM_DASH)).toBeInTheDocument();
    });

    it('a viewer gets no archive button on an active profile', async () => {
      setupDefaultHandlers();
      renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />, 'VIEWER');
      await screen.findByRole('heading', { name: MOCK_PROFILE.name });

      expect(screen.queryByRole('button', { name: tDetail('actions.archive') })).toBeNull();
      // The back link stays.
      expect(screen.getByRole('link', { name: tDetail('header.backToList') })).toBeInTheDocument();
    });

    it('a viewer gets no restore button on an archived profile', async () => {
      setupDefaultHandlers();
      server.use(
        http.get(
          `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
          () => HttpResponse.json({ ...MOCK_PROFILE, archivedAt: '2026-05-01T12:00:00Z' }),
        ),
      );
      renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />, 'VIEWER');
      await screen.findByRole('heading', { name: MOCK_PROFILE.name });

      expect(screen.getByText(tDetail('header.archivedBadge'))).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: tDetail('actions.restore') })).toBeNull();
    });

    it('a member still gets the form and the archive button', async () => {
      setupDefaultHandlers();
      renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />, 'MEMBER');

      expect(await screen.findByRole('button', { name: tForm('submit') })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: tDetail('actions.archive') })).toBeInTheDocument();
    });
  });

  it.each<Role>(['OWNER', 'VIEWER'])(
    'the detail tab states the same-day rule for %s',
    async (role) => {
      setupDefaultHandlers();
      renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />, role);
      await screen.findByRole('heading', { name: MOCK_PROFILE.name });

      const description = screen.getByText(tDetail('detailTab.description'));
      expect(description).toBeInTheDocument();
      // The old copy said earlier orders are unaffected by any change.
      expect(description).not.toHaveTextContent(/etkilenmez/);
    },
  );

  it('the detail tab description names the 00:00 close in both catalogs', () => {
    expect(tDetail('detailTab.description')).toMatch(/00:00/);
    expect(enMessages.costs.detail.detailTab.description).toMatch(/00:00/);
    expect(enMessages.costs.detail.detailTab.description).toMatch(/today/i);
  });

  it('calls the update API when the edit form is saved', async () => {
    setupDefaultHandlers();
    let updateCalled = false;
    const renamed = 'Hammadde COGS updated';

    server.use(
      http.patch(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
        async () => {
          updateCalled = true;
          return HttpResponse.json({ ...MOCK_PROFILE, name: renamed });
        },
      ),
    );

    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);

    // Wait for the form to load, change the name, then submit
    const nameInput = await screen.findByLabelText(tForm('fields.name'));
    await user.clear(nameInput);
    await user.type(nameInput, renamed);
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => {
      expect(updateCalled).toBe(true);
    });
  });

  it("the archive dialog says how many of today's orders become not calculable", async () => {
    setupDefaultHandlers();
    countArchives();
    serveBareImpact();
    const { dialog } = await openArchiveDialog();

    expect(
      await within(dialog).findByText(tImpact('uncalculableCost', { count: 3 })),
    ).toBeInTheDocument();
  });

  it('archives after confirm', async () => {
    setupDefaultHandlers();
    const archiveCalls = countArchives();
    serveBareImpact();
    const { dialog, user } = await openArchiveDialog();

    await within(dialog).findByText(tImpact('uncalculableCost', { count: 3 }));
    expect(archiveCalls()).toBe(0);
    await user.click(
      within(dialog).getByRole('button', { name: tDetail('archiveConfirm.confirm') }),
    );

    await waitFor(() => expect(archiveCalls()).toBe(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('cancel sends no archive request', async () => {
    setupDefaultHandlers();
    const archiveCalls = countArchives();
    serveBareImpact();
    const { dialog, user } = await openArchiveDialog();

    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(archiveCalls()).toBe(0);
  });

  it('the archive dialog does not claim that orders are unaffected', async () => {
    setupDefaultHandlers();
    countArchives();
    serveBareImpact();
    const { dialog } = await openArchiveDialog();

    const descriptionId = dialog.getAttribute('aria-describedby');
    const descriptionElement =
      descriptionId === null ? null : document.getElementById(descriptionId);
    expect(descriptionElement).toHaveTextContent(tDetail('archiveConfirm.description'));
    // The old copy said earlier orders are unaffected; only the impact body
    // speaks about earlier days now, exactly once.
    expect(descriptionElement).not.toHaveTextContent(/etkilenmez/);
    expect(await within(dialog).findAllByText(tImpact('pastDaysUnchanged'))).toHaveLength(1);
  });

  it("the detail form shows how many of today's orders an edit reaches", async () => {
    setupDefaultHandlers();
    serveImpact({
      ...ZERO_IMPACT,
      changedOrderCount: 4,
      recalculatedOrderCount: 4,
      linkedProductCount: 1,
    });
    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);

    const amountInput = await screen.findByLabelText(tForm('fields.amountGross'));
    await user.clear(amountInput);
    await user.type(amountInput, '30,00');

    expect(await screen.findByText(tImpact('note', { count: 4 }))).toBeInTheDocument();
  });

  it('the detail note shows only while a priced field differs from the saved profile', async () => {
    setupDefaultHandlers();
    const previewCalls = serveImpact({
      ...ZERO_IMPACT,
      changedOrderCount: 4,
      recalculatedOrderCount: 4,
      linkedProductCount: 1,
    });
    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
    const note = tImpact('note', { count: 4 });

    // A name- or note-only edit recalculates nothing: no line, no preview.
    const nameInput = await screen.findByLabelText(tForm('fields.name'));
    await user.clear(nameInput);
    await user.type(nameInput, 'Renamed cost');
    await user.type(screen.getByLabelText(tForm('fields.note')), 'A note');
    expect(screen.queryByText(note)).toBeNull();
    expect(previewCalls()).toBe(0);

    // Positive control: an amount change shows the line.
    const amountInput = screen.getByLabelText(tForm('fields.amountGross'));
    await user.clear(amountInput);
    await user.type(amountInput, '30,00');
    expect(await screen.findByText(note)).toBeInTheDocument();

    // Back to the saved '25.50' in another notation: the line goes again.
    await user.clear(amountInput);
    await user.type(amountInput, '25,5');
    await waitFor(() => expect(screen.queryByText(note)).toBeNull());
  });

  it('an amount change of a shared profile asks first', async () => {
    setupDefaultHandlers();
    serveImpact(SHARED_IMPACT);
    const { bodies } = servePatch();
    const { user } = await submitNewAmount('30,00');

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tEditConfirm('title'))).toBeInTheDocument();
    expect(within(dialog).getByText('Blue shirt')).toBeInTheDocument();
    expect(within(dialog).getByText('Red shirt')).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('changedOrders', { count: 3 }))).toBeInTheDocument();
    expect(bodies).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: tEditConfirm('confirm') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ amountGross: '30.00' });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('saves without a dialog when the profile is linked only to sizes of one product', async () => {
    setupDefaultHandlers();
    serveImpact({
      ...ZERO_IMPACT,
      changedOrderCount: 2,
      recalculatedOrderCount: 2,
      linkedProductCount: 1,
    });
    const { bodies } = servePatch();
    await submitNewAmount('30,00');

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ amountGross: '30.00' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('pre-fills the saved amount and the stored 18% rate; an untouched save sends them back in one PATCH', async () => {
    setupDefaultHandlers();
    const previewCalls = serveImpact(SHARED_IMPACT);
    const { bodies } = servePatch();
    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);

    // The saved '25.50' is shown in Turkish notation with both decimals kept.
    expect(await screen.findByLabelText(tForm('fields.amountGross'))).toHaveValue('25,50');
    expect(screen.getByRole('combobox', { name: tForm('fields.vatRate') })).toHaveTextContent(
      tPopover('vatOption', { rate: 18 }),
    );
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    // The cached profile may be stale, so the web never skips the save: the API judges it.
    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({
      name: MOCK_PROFILE.name,
      type: MOCK_PROFILE.type,
      amountGross: '25.50',
      vatRate: 18,
      note: null,
    });
    expect(bodies).toHaveLength(1);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // Not a priced change: neither a note nor the gate asked for a preview.
    expect(previewCalls()).toBe(0);
  });

  it('sends a Turkish grouped amount in dot notation', async () => {
    setupDefaultHandlers();
    serveImpact({
      ...ZERO_IMPACT,
      changedOrderCount: 2,
      recalculatedOrderCount: 2,
      linkedProductCount: 1,
    });
    const { bodies } = servePatch();
    await submitNewAmount('1.250,50');

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ amountGross: '1250.50' });
  });

  it('reads a dot followed by two digits as the decimal separator', async () => {
    setupDefaultHandlers();
    serveImpact({
      ...ZERO_IMPACT,
      changedOrderCount: 2,
      recalculatedOrderCount: 2,
      linkedProductCount: 1,
    });
    const { bodies } = servePatch();
    await submitNewAmount('12.50');

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ amountGross: '12.50' });
  });

  it('a name-only change saves without the preview gate', async () => {
    setupDefaultHandlers();
    const previewCalls = serveImpact(SHARED_IMPACT);
    const { bodies } = servePatch();
    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);

    const nameInput = await screen.findByLabelText(tForm('fields.name'));
    await user.clear(nameInput);
    await user.type(nameInput, 'Renamed cost');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    // The untouched stored 18% rate and amount go back unchanged.
    expect(bodies[0]).toMatchObject({ name: 'Renamed cost', vatRate: 18, amountGross: '25.50' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    // Neither a note nor the gate asked for a preview.
    expect(previewCalls()).toBe(0);
  });

  it('clearing a saved note sends a null note, which clears it', async () => {
    setupDefaultHandlers();
    server.use(
      http.get(`http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`, () =>
        HttpResponse.json({ ...MOCK_PROFILE, note: 'Supplier invoice 12' }),
      ),
    );
    const { bodies } = servePatch();
    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);

    const noteInput = await screen.findByLabelText(tForm('fields.note'));
    await waitFor(() => expect(noteInput).toHaveValue('Supplier invoice 12'));
    await user.clear(noteInput);
    await user.type(noteInput, '   ');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ note: null });
  });

  it('an 18% profile shows its rate and offers it next to the current rates', async () => {
    setupDefaultHandlers();
    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);

    const vatSelect = await screen.findByRole('combobox', { name: tForm('fields.vatRate') });
    expect(vatSelect).toHaveTextContent(tPopover('vatOption', { rate: 18 }));

    await user.click(vatSelect);
    const options = within(await screen.findByRole('listbox')).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      tVatRates('0'),
      tVatRates('1'),
      tVatRates('10'),
      tPopover('vatOption', { rate: 18 }),
      tVatRates('20'),
    ]);
  });

  it('choosing 20% on an 18% profile is a priced change', async () => {
    setupDefaultHandlers();
    const previewCalls = serveImpact({
      ...ZERO_IMPACT,
      changedOrderCount: 2,
      recalculatedOrderCount: 2,
      linkedProductCount: 1,
    });
    const { bodies } = servePatch();
    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);

    await screen.findByRole('combobox', { name: tForm('fields.vatRate') });
    await pickFormVatRate(user, '20');
    expect(await screen.findByText(tImpact('note', { count: 2 }))).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ vatRate: 20 });
    expect(previewCalls()).toBeGreaterThan(0);
  });

  it('cancel sends no PATCH', async () => {
    setupDefaultHandlers();
    serveImpact(SHARED_IMPACT);
    const { bodies } = servePatch();
    const { user } = await submitNewAmount('30,00');

    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(bodies).toHaveLength(0);
  });

  it('asks with the neutral copy when the preview fails', async () => {
    setupDefaultHandlers();
    serveFailedImpact();
    const { bodies } = servePatch();
    const { user } = await submitNewAmount('30,00');

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tEditConfirm('unknownTitle'))).toBeInTheDocument();
    expect(within(dialog).getByText(tEditConfirm('unknownDescription'))).toBeInTheDocument();
    expect(within(dialog).queryByText(tEditConfirm('title'))).toBeNull();
    expect(bodies).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: tEditConfirm('confirm') }));
    await waitFor(() => expect(bodies).toHaveLength(1));
  });

  it('shows an amount the API refused under the amount and keeps the typed text', async () => {
    setupDefaultHandlers();
    // The note's preview while the amount is being retyped.
    serveImpact(ZERO_IMPACT);
    let patchCalls = 0;
    const problem = validationApiError([
      { field: 'amountGross', code: 'AMOUNT_TOO_LARGE' },
    ]).problem;
    server.use(
      http.patch(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
        () => {
          patchCalls += 1;
          return HttpResponse.json(problem, {
            status: 422,
            headers: { 'content-type': 'application/problem+json' },
          });
        },
      ),
    );
    // The saved '25.50' in another notation than the seeded '25,50' is not a priced
    // change, so the save of the renamed profile goes straight to the PATCH; the field
    // keeps that typed text.
    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
    const nameInput = await screen.findByLabelText(tForm('fields.name'));
    await user.clear(nameInput);
    await user.type(nameInput, 'Renamed cost');
    const amountInput = screen.getByLabelText(tForm('fields.amountGross'));
    await user.clear(amountInput);
    await user.type(amountInput, '25,5');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    const message = await screen.findByText(tQuickCostErrors('AMOUNT_TOO_LARGE'));
    expect(amountInput).toHaveAttribute('aria-invalid', 'true');
    expect(amountInput.getAttribute('aria-describedby')?.split(' ')).toContain(message.id);
    expect(amountInput).toHaveFocus();
    expect(amountInput).toHaveValue('25,5');
    expect(patchCalls).toBe(1);
  });

  it('a COGS profile cannot become another type: every other option is disabled and the help says why', async () => {
    setupDefaultHandlers();
    const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);

    const typeSelect = await screen.findByRole('combobox', { name: tForm('fields.type') });
    expect(screen.getByText(tForm('fields.typeLockedPurchase'))).toBeInTheDocument();
    expect(screen.queryByText(tForm('fields.typeLockedExtra'))).toBeNull();

    await user.click(typeSelect);
    const listbox = await screen.findByRole('listbox');

    expect(within(listbox).getByRole('option', { name: tTypes('COGS') })).not.toHaveAttribute(
      'aria-disabled',
    );
    for (const type of ['PACKAGING', 'SHIPPING', 'SOFTWARE', 'MARKETING', 'OTHER'] as const) {
      expect(within(listbox).getByRole('option', { name: tTypes(type) })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
    }
  });

  describe('a priced edit the API refuses', () => {
    async function confirmNewAmount(amount: string): Promise<{
      user: ReturnType<typeof renderWithIntl>['user'];
      confirm: HTMLElement;
    }> {
      const { user } = await submitNewAmount(amount);
      const confirm = await screen.findByRole('alertdialog');
      await user.click(within(confirm).getByRole('button', { name: tEditConfirm('confirm') }));
      return { user, confirm };
    }

    it('a refusal a retry cannot change closes the confirm; the form keeps the typed amount', async () => {
      setupDefaultHandlers();
      serveImpact(SHARED_IMPACT);
      const patchCalls = serveRefusedPatch(409, 'COST_PROFILE_ROLE_IMMUTABLE');

      await confirmNewAmount('30,00');

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(screen.getByLabelText(tForm('fields.amountGross'))).toHaveValue('30,00');
      expect(patchCalls()).toBe(1);
    });

    it('a server failure keeps the confirm open for a retry; a retry the API refuses closes it', async () => {
      setupDefaultHandlers();
      serveImpact(SHARED_IMPACT);
      const failedCalls = serveRefusedPatch(500, 'INTERNAL_ERROR');

      const { user, confirm } = await confirmNewAmount('30,00');

      await waitFor(() => expect(failedCalls()).toBe(1));
      const confirmButton = within(confirm).getByRole('button', { name: tEditConfirm('confirm') });
      await waitFor(() => expect(confirmButton).toBeEnabled());
      expect(screen.getByRole('alertdialog')).toBe(confirm);

      const refusedCalls = serveRefusedPatch(409, 'COST_PROFILE_ROLE_IMMUTABLE');
      await user.click(confirmButton);

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      expect(refusedCalls()).toBe(1);
      expect(failedCalls()).toBe(1);
    });

    it('a field the API refused shows under that field once the confirm closes', async () => {
      setupDefaultHandlers();
      serveImpact(SHARED_IMPACT);
      let patchCalls = 0;
      const problem = validationApiError([
        { field: 'amountGross', code: 'AMOUNT_TOO_LARGE' },
      ]).problem;
      server.use(
        http.patch(
          `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
          () => {
            patchCalls += 1;
            return HttpResponse.json(problem, {
              status: 422,
              headers: { 'content-type': 'application/problem+json' },
            });
          },
        ),
      );

      await confirmNewAmount('30,00');
      const amountInput = screen.getByLabelText(tForm('fields.amountGross'));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      const message = await screen.findByText(tQuickCostErrors('AMOUNT_TOO_LARGE'));
      expect(amountInput).toHaveAttribute('aria-invalid', 'true');
      expect(amountInput.getAttribute('aria-describedby')?.split(' ')).toContain(message.id);
      expect(amountInput).toHaveValue('30,00');
      expect(patchCalls).toBe(1);
    });
  });

  describe('restoring an archived profile', () => {
    beforeEach(() => {
      toastSuccess.mockClear();
      routerReplace.mockClear();
    });

    it('the restore button opens the restore confirm with the restore preview and no restore request yet', async () => {
      const served = serveArchivedProfile();
      const { dialog } = await openRestoreDialog();

      expect(within(dialog).getByRole('heading', { name: tRestore('confirmTitle') })).toBeVisible();
      expect(
        within(dialog).getByText(tRestore('linkedLine', { count: 12, notOnSale: 2 })),
      ).toBeInTheDocument();
      expect(keepRadio(dialog)).toBeChecked();
      expect(served.impactBodies).toEqual([
        { kind: 'COST_PROFILE_RESTORE', profileId: PROFILE_ID },
      ]);
      expect(served.restoreBodies).toEqual([]);
    });

    it('confirm restores with the links kept, toasts the server count and the header offers the archive', async () => {
      const served = serveArchivedProfile(restoredWith(7));
      const { dialog, user } = await openRestoreDialog();

      await user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

      await dialogClosed();
      expect(served.restoreBodies).toEqual([{ links: 'KEEP' }]);
      // The write's count (7), not the preview's (12).
      expect(toastSuccess).toHaveBeenCalledTimes(1);
      expect(toastSuccess).toHaveBeenCalledWith(tRestore('toastKeep', { count: 7 }));
      expect(
        await screen.findByRole('button', { name: tDetail('actions.archive') }),
      ).toBeInTheDocument();
      expect(screen.queryByText(tDetail('header.archivedBadge'))).toBeNull();
    });

    it('the remove-links choice sends REMOVE, toasts the removed count and reads the attached variants again', async () => {
      const served = serveArchivedProfile(restoredWith(3));
      const { dialog, user } = await openRestoreDialog();
      const readsBefore = served.attachedVariantReads();

      await user.click(removeRadio(dialog));
      await user.click(within(dialog).getByRole('button', { name: tRestore('confirmRemove') }));

      await dialogClosed();
      expect(served.restoreBodies).toEqual([{ links: 'REMOVE' }]);
      expect(toastSuccess).toHaveBeenCalledTimes(1);
      expect(toastSuccess).toHaveBeenCalledWith(tRestore('toastRemove', { count: 3 }));
      await waitFor(() => expect(served.attachedVariantReads()).toBeGreaterThan(readsBefore));
    });

    it('cancel sends no restore request', async () => {
      const served = serveArchivedProfile();
      const { dialog, user } = await openRestoreDialog();

      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

      await dialogClosed();
      expect(served.restoreBodies).toEqual([]);
      expect(toastSuccess).not.toHaveBeenCalled();
    });

    it('a remove chosen and then cancelled does not carry over: the next restore keeps the links', async () => {
      const served = serveArchivedProfile();
      const { dialog: first, user } = await openRestoreDialog();
      await user.click(removeRadio(first));
      await user.click(within(first).getByRole('button', { name: tCommon('cancel') }));
      await dialogClosed();

      await user.click(screen.getByRole('button', { name: tDetail('actions.restore') }));
      const second = await screen.findByRole('alertdialog');
      await within(second).findByRole('radiogroup');

      expect(keepRadio(second)).toBeChecked();
      expect(removeRadio(second)).not.toBeChecked();
      await user.click(within(second).getByRole('button', { name: tRestore('confirmKeep') }));
      await dialogClosed();
      expect(served.restoreBodies).toEqual([{ links: 'KEEP' }]);
    });

    it('while the restore confirm is open the form cannot be saved', async () => {
      serveArchivedProfile();
      const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
      const submit = await screen.findByRole('button', { name: tForm('submit') });
      expect(submit).toBeEnabled();

      await user.click(screen.getByRole('button', { name: tDetail('actions.restore') }));
      const dialog = await screen.findByRole('alertdialog');

      expect(submit).toBeDisabled();
      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));
      await dialogClosed();
      await waitFor(() => expect(submit).toBeEnabled());
    });

    it('while a priced edit is being checked the restore button is disabled', async () => {
      serveArchivedProfile();
      const preview = hold();
      server.use(
        http.post(IMPACT_URL, async () => {
          await preview.promise;
          return HttpResponse.json(SHARED_IMPACT);
        }),
      );
      const { user } = await submitNewAmount('30,00');
      const restoreButton = screen.getByRole('button', { name: tDetail('actions.restore') });

      await waitFor(() => expect(restoreButton).toBeDisabled());
      expect(screen.queryByRole('alertdialog')).toBeNull();

      preview.release();
      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));
      await dialogClosed();
      await waitFor(() => expect(restoreButton).toBeEnabled());
    });

    it('offline: the restore confirm disables confirm, shows the note and cancel closes', async () => {
      const served = serveArchivedProfile();
      const queryClient = createTestQueryClient();
      const { dialog, user } = await openRestoreDialog(queryClient);
      expect(within(dialog).queryByText(tNetwork('sendDisabled'))).toBeNull();

      await whileOfflineRendered(queryClient, async () => {
        expect(
          within(dialog).getByRole('button', { name: tRestore('confirmKeep') }),
        ).toBeDisabled();
        expect(within(dialog).getByText(tNetwork('sendDisabled'))).toBeInTheDocument();
        const cancel = within(dialog).getByRole('button', { name: tCommon('cancel') });
        expect(cancel).toBeEnabled();

        await user.click(cancel);

        await dialogClosed();
      });
      expect(served.restoreBodies).toEqual([]);
    });

    describe('a refused restore', () => {
      it('an already active profile (409) closes the confirm with no success toast and the header offers the archive', async () => {
        const served = serveArchivedProfile(refusedRestore(409, 'COST_PROFILE_NOT_ARCHIVED', true));
        const { dialog, user } = await openRestoreDialog();

        await user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

        await dialogClosed();
        expect(served.restoreBodies).toEqual([{ links: 'KEEP' }]);
        expect(toastSuccess).not.toHaveBeenCalled();
        // Another tab restored it: the profile is read again and the header offers the archive.
        expect(
          await screen.findByRole('button', { name: tDetail('actions.archive') }),
        ).toBeInTheDocument();
        expect(routerReplace).not.toHaveBeenCalled();
      });

      it('a deleted profile (404) closes the confirm with no success toast and sends the seller back to the list', async () => {
        const served = serveArchivedProfile(refusedRestore(404, 'COST_PROFILE_NOT_FOUND'));
        const { dialog, user } = await openRestoreDialog();

        await user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

        await dialogClosed();
        expect(served.restoreBodies).toEqual([{ links: 'KEEP' }]);
        expect(toastSuccess).not.toHaveBeenCalled();
        expect(routerReplace).toHaveBeenCalledTimes(1);
        expect(routerReplace).toHaveBeenCalledWith('/costs');
      });

      it('a lost write permission (403) closes the confirm and stays on the archived profile', async () => {
        const served = serveArchivedProfile(refusedRestore(403, 'FORBIDDEN'));
        const { dialog, user } = await openRestoreDialog();

        await user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

        await dialogClosed();
        expect(served.restoreBodies).toEqual([{ links: 'KEEP' }]);
        expect(toastSuccess).not.toHaveBeenCalled();
        expect(routerReplace).not.toHaveBeenCalled();
        await waitFor(() =>
          expect(screen.getByRole('button', { name: tDetail('actions.restore') })).toHaveFocus(),
        );
      });

      const RETRYABLE_CASES: ReadonlyArray<{ label: string; answer: RestoreAnswer }> = [
        { label: 'busy write (503)', answer: refusedRestore(503, 'COST_WRITE_BUSY') },
        { label: 'rate limit (429)', answer: refusedRestore(429, 'RATE_LIMITED') },
        { label: 'request with no answer', answer: unansweredRestore() },
      ];

      it.each(RETRYABLE_CASES)(
        'a $label keeps the confirm open, and a retry restores',
        async ({ answer }) => {
          const served = serveArchivedProfile(onceThen(answer, restoredWith(5)));
          const { dialog, user } = await openRestoreDialog();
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
          expect(routerReplace).not.toHaveBeenCalled();
        },
      );
    });
  });

  describe('focus after a confirm closes', () => {
    // The profile read answers archived once the archive request has run.
    function serveArchivingProfile(): void {
      let archived = false;
      server.use(
        http.get(
          `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`,
          () =>
            HttpResponse.json({
              ...MOCK_PROFILE,
              archivedAt: archived ? '2026-05-01T12:00:00Z' : null,
            }),
        ),
        http.post(ARCHIVE_URL, () => {
          archived = true;
          return HttpResponse.json({ ...MOCK_PROFILE, archivedAt: '2026-05-01T12:00:00Z' });
        }),
      );
    }

    it.each([
      ['cancelled', () => tCommon('cancel'), () => tDetail('actions.archive')],
      ['confirmed', () => tDetail('archiveConfirm.confirm'), () => tDetail('actions.restore')],
    ])(
      'an archive confirm %s hands the focus to the header action',
      async (_how, label, focusedLabel) => {
        setupDefaultHandlers();
        serveArchivingProfile();
        serveBareImpact();
        const { dialog, user } = await openArchiveDialog();
        await within(dialog).findByText(tImpact('uncalculableCost', { count: 3 }));

        await user.click(within(dialog).getByRole('button', { name: label() }));

        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        await waitFor(() =>
          expect(screen.getByRole('button', { name: focusedLabel() })).toHaveFocus(),
        );
      },
    );

    it.each([
      ['cancelled', () => tCommon('cancel'), () => tDetail('actions.restore')],
      ['confirmed', () => tRestore('confirmKeep'), () => tDetail('actions.archive')],
    ])(
      'a restore confirm %s hands the focus to the header action',
      async (_how, label, focusedLabel) => {
        serveArchivedProfile();
        const { dialog, user } = await openRestoreDialog();

        await user.click(within(dialog).getByRole('button', { name: label() }));

        await dialogClosed();
        await waitFor(() =>
          expect(screen.getByRole('button', { name: focusedLabel() })).toHaveFocus(),
        );
      },
    );

    it.each([
      ['confirmed', () => tEditConfirm('confirm')],
      ['cancelled', () => tCommon('cancel')],
    ])('a priced-edit confirm %s hands the focus to the save button', async (_how, label) => {
      setupDefaultHandlers();
      serveImpact(SHARED_IMPACT);
      servePatch();
      const { user } = await submitNewAmount('30,00');

      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: label() }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole('button', { name: tForm('submit') })).toHaveFocus(),
      );
    });

    it('detaching the last variant hands the focus to the attached variants tab', async () => {
      setupDefaultHandlers();
      // One variant until the detach runs; the default preview answers zero, so it runs at once.
      let attached = [
        {
          linkId: 'link-1',
          productVariantId: 'variant-1',
          barcode: '8680000000001',
          stockCode: 'SKU-001',
          productId: 'product-1',
          productTitle: 'Cotton shirt',
          productImageUrl: null,
          attachedAt: '2026-04-01T10:00:00Z',
          attachedBy: null,
        },
      ];
      server.use(
        http.get(
          `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/attached-variants`,
          () =>
            HttpResponse.json({
              data: attached,
              meta: { cursor: null, hasMore: false, total: attached.length },
            }),
        ),
        http.post(
          `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profile-attachments/detach`,
          () => {
            attached = [];
            return HttpResponse.json({ detached: 1, changedVariantCount: 1 });
          },
        ),
      );
      const variantsTab = (): HTMLElement =>
        screen.getByRole('tab', { name: new RegExp(`^${tDetail('tabs.attachedVariants')}`) });
      const { user } = renderWithIntl(<CostProfileDetail orgId={ORG_ID} profileId={PROFILE_ID} />);
      await screen.findByRole('tab', { name: new RegExp(`^${tDetail('tabs.attachedVariants')}`) });
      await user.click(variantsTab());

      await user.click(
        await screen.findByRole('button', {
          name: tDetail('attachedVariants.detachLabel', { stockCode: 'SKU-001' }),
        }),
      );

      await screen.findByText(tDetail('attachedVariants.empty.title'));
      await waitFor(() => expect(variantsTab()).toHaveFocus());
    });
  });
});
