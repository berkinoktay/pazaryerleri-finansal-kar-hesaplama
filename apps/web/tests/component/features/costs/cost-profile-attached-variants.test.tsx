import { createTranslator, NextIntlClientProvider } from 'next-intl';
import * as React from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

// CostProfileAttachedVariants renders next-intl's <Link>, which pulls in
// next-intl's createNavigation → `next/navigation`. That module doesn't
// resolve under vitest/happy-dom, so we stub the navigation layer the same
// way cost-profile-detail.test.tsx does.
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

import { CostProfileAttachedVariants } from '@/features/costs/components/cost-profile-attached-variants';
import { useCostProfileAttachedVariants } from '@/features/costs/hooks/use-cost-profile-attached-variants';

import type { AttachedVariant } from '@/features/costs/types/cost-profile.types';

import { FORMATS } from '../../../../src/i18n/formats';
import trMessages from '../../../../messages/tr.json';
import { hold } from '../../../helpers/hold';
import { render, screen, waitFor, within, createTestQueryClient } from '../../../helpers/render';
import { server, http, HttpResponse } from '../../../helpers/msw';

function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider
        locale="tr"
        messages={trMessages}
        formats={FORMATS}
        timeZone="Europe/Istanbul"
      >
        {children}
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

function renderWithIntl(ui: React.ReactElement) {
  return render(ui, { wrapper: Wrapper });
}

// ─── Constants ────────────────────────────────────────────────────────────────

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILE_ID = 'profile-uuid-0001';

const DETACH_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profile-attachments/detach`;
const IMPACT_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

// Expected copy comes from the catalog so these tests stay ASCII.
const tDetach = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.detachConfirm',
});
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });
const tAttached = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.detail.attachedVariants',
});
const DETACH_SKU_001 = tAttached('detachLabel', { stockCode: 'SKU-001' });

// ─── Fixtures ────────────────────────────────────────────────────────────────

const VARIANT_1: AttachedVariant = {
  linkId: 'link-1',
  productVariantId: 'variant-1',
  barcode: '8680000000001',
  stockCode: 'SKU-001',
  productId: 'product-1',
  productTitle: 'Pamuklu T-Shirt',
  productImageUrl: null,
  attachedAt: '2026-04-01T10:00:00Z',
  attachedBy: null,
};

const VARIANT_2: AttachedVariant = {
  linkId: 'link-2',
  productVariantId: 'variant-2',
  barcode: '8680000000002',
  stockCode: 'SKU-002',
  productId: 'product-2',
  productTitle: 'Denim Pantolon',
  productImageUrl: null,
  attachedAt: '2026-04-10T09:00:00Z',
  attachedBy: 'user-abc',
};

function countDetaches(): () => number {
  let calls = 0;
  server.use(
    http.post(DETACH_URL, () => {
      calls += 1;
      return HttpResponse.json({ detached: 1, changedVariantCount: 1 });
    }),
  );
  return () => calls;
}

// Removing the profile leaves three of today's orders without a cost.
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

function renderOneVariant() {
  return renderWithIntl(
    <CostProfileAttachedVariants
      orgId={ORG_ID}
      storeId={STORE_ID}
      profileId={PROFILE_ID}
      variants={[VARIANT_1]}
      isLoading={false}
      canWrite
    />,
  );
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('CostProfileAttachedVariants', () => {
  it('shows empty state when no variants are attached', () => {
    renderWithIntl(
      <CostProfileAttachedVariants
        orgId={ORG_ID}
        storeId={STORE_ID}
        profileId={PROFILE_ID}
        variants={[]}
        isLoading={false}
        canWrite
      />,
    );
    expect(screen.getByText('Bağlı varyant yok')).toBeInTheDocument();
  });

  it('shows skeleton while loading', () => {
    renderWithIntl(
      <CostProfileAttachedVariants
        orgId={ORG_ID}
        storeId={STORE_ID}
        profileId={PROFILE_ID}
        variants={[]}
        isLoading={true}
        canWrite
      />,
    );
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('renders a row for each attached variant with product title and stock code', () => {
    renderWithIntl(
      <CostProfileAttachedVariants
        orgId={ORG_ID}
        storeId={STORE_ID}
        profileId={PROFILE_ID}
        variants={[VARIANT_1, VARIANT_2]}
        isLoading={false}
        canWrite
      />,
    );
    expect(screen.getByText('Pamuklu T-Shirt')).toBeInTheDocument();
    expect(screen.getByText('SKU-001')).toBeInTheDocument();
    expect(screen.getByText('Denim Pantolon')).toBeInTheDocument();
    expect(screen.getByText('SKU-002')).toBeInTheDocument();
  });

  it('renders a detach button per variant', () => {
    renderWithIntl(
      <CostProfileAttachedVariants
        orgId={ORG_ID}
        storeId={STORE_ID}
        profileId={PROFILE_ID}
        variants={[VARIANT_1, VARIANT_2]}
        isLoading={false}
        canWrite
      />,
    );
    // Each detach button has visible text "Ayır" — find by text content
    const detachButtons = screen.getAllByText('Ayır');
    expect(detachButtons).toHaveLength(2);
  });

  it('calls the detach API when the detach button is clicked', async () => {
    let capturedBody: unknown = null;

    server.use(
      http.post(
        `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profile-attachments/detach`,
        async ({ request }) => {
          capturedBody = await request.json();
          return HttpResponse.json({ detached: 1, changedVariantCount: 1 });
        },
      ),
    );

    const { user } = renderWithIntl(
      <CostProfileAttachedVariants
        orgId={ORG_ID}
        storeId={STORE_ID}
        profileId={PROFILE_ID}
        variants={[VARIANT_1]}
        isLoading={false}
        canWrite
      />,
    );

    await user.click(screen.getByRole('button', { name: 'SKU-001 varyantını ayır' }));

    await waitFor(() => {
      expect(capturedBody).toEqual({
        profileIds: [PROFILE_ID],
        variantIds: ['variant-1'],
      });
    });
  });

  it("detaching a variant whose today's orders lose their only cost asks first", async () => {
    const detachCalls = countDetaches();
    serveBareImpact();
    const { user } = renderOneVariant();

    await user.click(screen.getByRole('button', { name: DETACH_SKU_001 }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tDetach('title'))).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('uncalculableCost', { count: 3 }))).toBeInTheDocument();
    expect(detachCalls()).toBe(0);

    await user.click(within(dialog).getByRole('button', { name: tDetach('confirm') }));
    await waitFor(() => expect(detachCalls()).toBe(1));
  });

  it('cancel sends no detach request', async () => {
    const detachCalls = countDetaches();
    serveBareImpact();
    const { user } = renderOneVariant();

    await user.click(screen.getByRole('button', { name: DETACH_SKU_001 }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(detachCalls()).toBe(0);
  });

  it('detaches at once when no order becomes not calculable', async () => {
    // The default impact handler answers zero: nothing to ask about.
    const detachCalls = countDetaches();
    const { user } = renderOneVariant();

    await user.click(screen.getByRole('button', { name: DETACH_SKU_001 }));

    await waitFor(() => expect(detachCalls()).toBe(1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('without canWrite each row links to its product and offers no detach', () => {
    const detachCalls = countDetaches();
    renderWithIntl(
      <CostProfileAttachedVariants
        orgId={ORG_ID}
        storeId={STORE_ID}
        profileId={PROFILE_ID}
        variants={[VARIANT_1, VARIANT_2]}
        isLoading={false}
        canWrite={false}
      />,
    );

    expect(
      screen.getByRole('link', {
        name: tAttached('viewProductLabel', { title: VARIANT_1.productTitle }),
      }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('link', {
        name: tAttached('viewProductLabel', { title: VARIANT_2.productTitle }),
      }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: DETACH_SKU_001 })).toBeNull();
    expect(
      screen.queryByRole('button', { name: tAttached('detachLabel', { stockCode: 'SKU-002' }) }),
    ).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(detachCalls()).toBe(0);
  });

  describe('focus after a detach', () => {
    const VARIANT_3: AttachedVariant = {
      linkId: 'link-3',
      productVariantId: 'variant-3',
      barcode: '8680000000003',
      stockCode: 'SKU-003',
      productId: 'product-3',
      productTitle: 'Linen shirt',
      productImageUrl: null,
      attachedAt: '2026-04-12T09:00:00Z',
      attachedBy: null,
    };
    const THREE_VARIANTS = [VARIANT_1, VARIANT_2, VARIANT_3];
    const ATTACHED_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}/attached-variants`;

    const detachButton = (stockCode: string): HTMLElement =>
      screen.getByRole('button', { name: tAttached('detachLabel', { stockCode }) });
    const queryDetachButton = (stockCode: string): HTMLElement | null =>
      screen.queryByRole('button', { name: tAttached('detachLabel', { stockCode }) });

    function detachedVariantIds(body: unknown): string[] {
      if (typeof body !== 'object' || body === null || !('variantIds' in body)) return [];
      const { variantIds } = body;
      if (!Array.isArray(variantIds)) return [];
      return variantIds.filter((id): id is string => typeof id === 'string');
    }

    // Serves the attached variants and a detach that drops them from the next read. `gate`
    // holds the detach until the test releases it; `fails` answers it with a 500.
    function serveDetachableVariants(
      rows: AttachedVariant[],
      options: { gate?: Promise<void>; fails?: boolean } = {},
    ): { detaches: unknown[] } {
      let attached = rows;
      const detaches: unknown[] = [];
      server.use(
        http.get(ATTACHED_URL, () =>
          HttpResponse.json({
            data: attached,
            meta: { cursor: null, hasMore: false, total: attached.length },
          }),
        ),
        http.post(DETACH_URL, async ({ request }) => {
          const body: unknown = await request.json();
          detaches.push(body);
          if (options.gate !== undefined) await options.gate;
          if (options.fails === true) {
            return HttpResponse.json(
              {
                type: 'about:blank',
                title: 'Internal Server Error',
                status: 500,
                code: 'INTERNAL_ERROR',
              },
              { status: 500, headers: { 'content-type': 'application/problem+json' } },
            );
          }
          const removed = new Set(detachedVariantIds(body));
          attached = attached.filter((variant) => !removed.has(variant.productVariantId));
          return HttpResponse.json({ detached: 1, changedVariantCount: 1 });
        }),
      );
      return { detaches };
    }

    // Reads the list as the detail page does, so a detach leaves it on the next read, and
    // hands the list a button outside it as the empty-list target.
    function Harness(): React.ReactElement {
      const sentinelRef = React.useRef<HTMLButtonElement | null>(null);
      const { data, isLoading } = useCostProfileAttachedVariants(ORG_ID, PROFILE_ID);
      return (
        <>
          <button ref={sentinelRef} type="button">
            Sentinel
          </button>
          <CostProfileAttachedVariants
            orgId={ORG_ID}
            storeId={STORE_ID}
            profileId={PROFILE_ID}
            variants={data?.data ?? []}
            isLoading={isLoading}
            canWrite
            emptyFocusTargetRef={sentinelRef}
          />
        </>
      );
    }

    async function renderList(): Promise<ReturnType<typeof render>['user']> {
      const { user } = render(<Harness />);
      await screen.findByRole('button', { name: DETACH_SKU_001 });
      return user;
    }

    it("a cancelled confirm hands the focus back to the row's own button", async () => {
      serveDetachableVariants(THREE_VARIANTS);
      serveBareImpact();
      const user = await renderList();

      await user.click(detachButton('SKU-002'));
      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() => expect(detachButton('SKU-002')).toHaveFocus());
    });

    it('a confirmed detach hands the focus to the next row once its row leaves', async () => {
      const { detaches } = serveDetachableVariants(THREE_VARIANTS);
      serveBareImpact();
      const user = await renderList();

      await user.click(detachButton('SKU-001'));
      const dialog = await screen.findByRole('alertdialog');
      await user.click(within(dialog).getByRole('button', { name: tDetach('confirm') }));

      await waitFor(() => expect(detaches).toHaveLength(1));
      await waitFor(() => expect(queryDetachButton('SKU-001')).toBeNull());
      await waitFor(() => expect(detachButton('SKU-002')).toHaveFocus());
    });

    it('a detach made at once hands the focus to the next row', async () => {
      const { detaches } = serveDetachableVariants(THREE_VARIANTS);
      const user = await renderList();

      await user.click(detachButton('SKU-001'));

      await waitFor(() => expect(detaches).toHaveLength(1));
      await waitFor(() => expect(queryDetachButton('SKU-001')).toBeNull());
      await waitFor(() => expect(detachButton('SKU-002')).toHaveFocus());
    });

    it("a failed detach made at once hands the focus back to the row's own button", async () => {
      const detach = hold();
      const { detaches } = serveDetachableVariants(THREE_VARIANTS, {
        gate: detach.promise,
        fails: true,
      });
      const user = await renderList();

      try {
        await user.click(detachButton('SKU-001'));
        await waitFor(() => expect(detaches).toHaveLength(1));
        // A browser drops the focus from a button once it is disabled; happy-dom keeps it (and
        // refuses to blur a disabled button), so the focus is moved to the body by hand.
        document.body.focus();
        expect(detachButton('SKU-001')).not.toHaveFocus();
      } finally {
        detach.release();
      }

      await waitFor(() => expect(detachButton('SKU-001')).toBeEnabled());
      await waitFor(() => expect(detachButton('SKU-001')).toHaveFocus());
    });

    it.each([
      ['at once', false],
      ['after the confirm', true],
    ])(
      'detaching the last variant %s hands the focus to the empty-list target',
      async (_how, asks) => {
        const { detaches } = serveDetachableVariants([VARIANT_1]);
        if (asks) serveBareImpact();
        const user = await renderList();

        await user.click(detachButton('SKU-001'));
        if (asks) {
          const dialog = await screen.findByRole('alertdialog');
          await user.click(within(dialog).getByRole('button', { name: tDetach('confirm') }));
        }

        await waitFor(() => expect(detaches).toHaveLength(1));
        await screen.findByText(tAttached('empty.title'));
        await waitFor(() => expect(screen.getByRole('button', { name: 'Sentinel' })).toHaveFocus());
      },
    );
  });
});
