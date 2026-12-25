import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import type { OrderDetail } from '@/features/orders/api/get-order.api';
import { OrderDetailClient } from '@/features/orders/components/order-detail-client';

import trMessages from '../../../../messages/tr.json';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { makeCostComponents, makeOrderItem } from '../../../helpers/order-item-fixtures';
import { render, screen } from '../../../helpers/render';

// `refresh` and the two server actions are for `TestScope` (the real
// `CurrentScopeProvider`, which the role-gated shipping settings link reads).
vi.mock('next/navigation', () => ({
  useRouter: vi.fn(() => ({ push: vi.fn(), refresh: vi.fn() })),
}));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));
// The own tariff blockers link to the shipping settings through the locale-aware Link,
// which needs the Next.js router; a plain anchor is enough here.
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const ORG = '11111111-1111-1111-1111-111111111111';
const STORE = '22222222-2222-2222-2222-222222222222';
const API = 'http://localhost:3001';

// Turkish copy referenced through the catalog so this source file stays ASCII.
const BLOCKERS_TITLE = trMessages.profitBlockers.title;
const UNAVAILABLE = trMessages.profitBreakdown.unavailable;
const BREAKDOWN_TITLE = trMessages.profitBreakdown.title;
const MICRO_EXPORT = trMessages.profitBreakdown.microExport;
// Rendered only by the profit hero (the summary card never prints it).
const HERO_LABEL = trMessages.profitBreakdown.estimatedProfit;
const COST_GROUP = trMessages.profitBreakdown.groups.costWithExpenses;
const COST_BREAKDOWN_TOGGLE = trMessages.orderDetail.items.costBreakdown.toggle;
const OWN_TARIFF_CTA = trMessages.profitBlockers.ownTariffCta;
const SHIPPING_SETTINGS_HREF = '/settings/stores/shipping';
// A carrier no tariff knows. Not "Alternative Delivery": a seller-agreement order
// shipped that way is priced from the own tariff and never reads the carrier.
const UNKNOWN_CARRIER_NAME = 'Yeni Kargo Marketplace';
const tBlockers = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'profitBlockers',
});

// A not-computable order: the API sends no breakdown and names the blockers.
const BLOCKED_ORDER: OrderDetail = {
  id: 'ord-1',
  organizationId: ORG,
  storeId: STORE,
  store: { id: STORE, name: 'Test Store', platform: 'TRENDYOL' },
  platformOrderId: 'p-ord-1',
  platformOrderNumber: 'TY-12345',
  orderDate: '2026-06-20T10:00:00.000Z',
  status: 'DELIVERED',
  agreedDeliveryDate: null,
  actualDeliveryDate: null,
  deliveredOnTime: null,
  fastDelivery: false,
  isExportSale: false,
  saleGross: '200.00',
  saleVat: '33.33',
  listGross: '200.00',
  estimatedNetProfit: null,
  settledNetProfit: null,
  profitBreakdown: null,
  profitIssues: [],
  profitBlockers: [
    { code: 'SHIPPING_ESTIMATE_UNAVAILABLE', detail: 'DESI_OVERFLOW' },
    { code: 'CARRIER_NOT_RECOGNIZED', detail: UNKNOWN_CARRIER_NAME },
  ],
  promotionDisplays: null,
  profitExcludedAt: null,
  profitExclusionReason: null,
  reconciliationStatus: 'NOT_SETTLED',
  createdAt: '2026-06-20T10:00:00.000Z',
  updatedAt: '2026-06-20T10:00:00.000Z',
  items: [],
  claims: [],
};

// A consistent backend-served breakdown (the four groups close to saleGross).
const BREAKDOWN: NonNullable<OrderDetail['profitBreakdown']> = {
  listGross: '1159.70',
  sellerDiscountGross: '150.00',
  saleGross: '1009.70',
  saleVat: '168.28',
  costGross: '407.00',
  costVat: '67.83',
  commissionGross: '201.23',
  commissionVat: '33.54',
  shippingGross: '54.99',
  shippingVat: '9.16',
  outboundShippingGross: '54.99',
  outboundShippingVat: '9.16',
  returnShippingGross: '0.00',
  returnShippingVat: '0.00',
  platformServiceGross: '10.19',
  platformServiceVat: '1.70',
  internationalServiceGross: '0.00',
  internationalServiceVat: '0.00',
  overseasReturnOperationGross: '0.00',
  overseasReturnOperationVat: '0.00',
  stoppage: '8.41',
  netVat: '56.05',
  netProfit: '271.83',
  saleMarginPct: '26.92',
  costMarkupPct: '66.79',
  marketplaceFeesGross: '266.41',
  taxesGross: '64.46',
  totalDeductionsGross: '737.87',
};

function serveOrder(order: OrderDetail): void {
  server.use(
    http.get(`${API}/v1/organizations/${ORG}/stores/${STORE}/orders/ord-1`, () =>
      HttpResponse.json(order),
    ),
  );
}

type Role = NonNullable<TestScopeProps['role']>;

/**
 * The detail inside the real scope provider of its org (with `role`) and store. ADMIN by
 * default: the lowest role that may change the shipping settings.
 */
function renderDetail(role: Role = 'ADMIN'): void {
  render(
    <TestScope role={role} orgId={ORG} storeId={STORE}>
      <OrderDetailClient orgId={ORG} storeId={STORE} orderId="ord-1" chrome="modal" />
    </TestScope>,
  );
}

/** A not-computable order whose both shipping legs wait on the own tariff. */
const OWN_TARIFF_BLOCKED_ORDER: OrderDetail = {
  ...BLOCKED_ORDER,
  profitBlockers: [
    { code: 'SHIPPING_ESTIMATE_UNAVAILABLE', detail: 'OWN_CONTRACT_EMPTY' },
    { code: 'SHIPPING_ESTIMATE_UNAVAILABLE', detail: 'RETURN_OWN_CONTRACT_EMPTY' },
  ],
};

describe('OrderDetailClient - not-computable profit', () => {
  it('shows the blocker alert with every reason and drops the generic unavailable text', async () => {
    serveOrder(BLOCKED_ORDER);
    renderDetail();

    const title = await screen.findByText(BLOCKERS_TITLE);
    const alert = title.closest('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert).toHaveTextContent(
      tBlockers('reasons.SHIPPING_ESTIMATE_UNAVAILABLE.DESI_OVERFLOW'),
    );
    expect(alert).toHaveTextContent(
      tBlockers('reasons.CARRIER_NOT_RECOGNIZED', { providerName: UNKNOWN_CARRIER_NAME }),
    );
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    // Not an export order: no empty, header-only breakdown card is left behind.
    expect(screen.queryByText(BREAKDOWN_TITLE)).toBeNull();
    // Neither reason is fixed in the shipping settings: no link there.
    expect(screen.queryByRole('link', { name: OWN_TARIFF_CTA })).toBeNull();
  });

  it('links once to the shipping settings when the own tariff prices neither leg', async () => {
    serveOrder(OWN_TARIFF_BLOCKED_ORDER);
    renderDetail('ADMIN');

    const alert = (await screen.findByText(BLOCKERS_TITLE)).closest('[role="alert"]');
    expect(alert).toHaveTextContent(
      tBlockers('reasons.SHIPPING_ESTIMATE_UNAVAILABLE.OWN_CONTRACT_EMPTY'),
    );
    // The return leg reads its own sentence, not the generic return one.
    expect(alert).toHaveTextContent(
      tBlockers('reasons.SHIPPING_ESTIMATE_UNAVAILABLE.RETURN_OWN_CONTRACT_EMPTY'),
    );
    expect(alert).not.toHaveTextContent(tBlockers('reasons.SHIPPING_ESTIMATE_UNAVAILABLE.RETURN'));
    // Both reasons share one fix, so the alert offers a single link to it.
    const links = screen.getAllByRole('link', { name: OWN_TARIFF_CTA });
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveAttribute('href', SHIPPING_SETTINGS_HREF);
    expect(alert).toContainElement(links[0] ?? null);
  });

  // MEMBER is the highest role without STORES_CONFIGURE: the shipping settings page shows
  // it no write button, so a link there would lead nowhere useful.
  it('keeps the own tariff reasons without the link for a role that cannot change the shipping settings', async () => {
    serveOrder(OWN_TARIFF_BLOCKED_ORDER);
    renderDetail('MEMBER');

    const alert = (await screen.findByText(BLOCKERS_TITLE)).closest('[role="alert"]');
    expect(alert).toHaveTextContent(
      tBlockers('reasons.SHIPPING_ESTIMATE_UNAVAILABLE.OWN_CONTRACT_EMPTY'),
    );
    expect(alert).toHaveTextContent(
      tBlockers('reasons.SHIPPING_ESTIMATE_UNAVAILABLE.RETURN_OWN_CONTRACT_EMPTY'),
    );
    expect(screen.queryByRole('link', { name: OWN_TARIFF_CTA })).toBeNull();
    expect(screen.queryByText(OWN_TARIFF_CTA)).toBeNull();
  });

  it('shows no blocker alert and keeps the unavailable text when there are no blockers', async () => {
    serveOrder({ ...BLOCKED_ORDER, profitBlockers: [] });
    renderDetail();

    expect((await screen.findAllByText(UNAVAILABLE)).length).toBeGreaterThan(0);
    expect(screen.queryByText(BLOCKERS_TITLE)).toBeNull();
  });

  it('keeps the breakdown card header with the micro-export badge for a blocked export order', async () => {
    // A missing export return tier blocks exactly the micro-export orders, so the
    // badge must survive the not-computable state; only the generic text goes.
    serveOrder({
      ...BLOCKED_ORDER,
      isExportSale: true,
      profitBlockers: [{ code: 'REFERENCE_DATA_MISSING', detail: 'EXPORT_RETURN_TIER' }],
    });
    renderDetail();

    const title = await screen.findByText(BLOCKERS_TITLE);
    expect(title.closest('[role="alert"]')).toHaveTextContent(
      tBlockers('reasons.REFERENCE_DATA_MISSING.EXPORT_RETURN_TIER'),
    );
    expect(screen.getByText(BREAKDOWN_TITLE)).toBeInTheDocument();
    expect(screen.getByText(MICRO_EXPORT)).toBeInTheDocument();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
  });

  it('never hides the profit cards when a breakdown arrives alongside blockers', async () => {
    // Defensive: the API should not send both, but a breakdown is always shown.
    serveOrder({
      ...BLOCKED_ORDER,
      estimatedNetProfit: BREAKDOWN.netProfit,
      profitBreakdown: BREAKDOWN,
    });
    renderDetail();

    expect(await screen.findByText(BLOCKERS_TITLE)).toBeInTheDocument();
    expect(screen.getByText(HERO_LABEL)).toBeInTheDocument();
    expect(screen.getByText(BREAKDOWN_TITLE)).toBeInTheDocument();
    expect(screen.getByText(COST_GROUP)).toBeInTheDocument();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
  });
});

describe('OrderDetailClient - cost of the products', () => {
  it('shows the breakdown under each product and lists the products in the cost group', async () => {
    serveOrder({
      ...BLOCKED_ORDER,
      profitBlockers: [],
      estimatedNetProfit: BREAKDOWN.netProfit,
      profitBreakdown: BREAKDOWN,
      items: [
        makeOrderItem({ id: 'i1', costComponents: makeCostComponents({ totalGross: '300.00' }) }),
        makeOrderItem({ id: 'i2', costComponents: makeCostComponents({ totalGross: '107.00' }) }),
      ],
    });
    renderDetail();

    expect(
      await screen.findAllByRole('button', { name: new RegExp(COST_BREAKDOWN_TOGGLE) }),
    ).toHaveLength(2);
    expect(screen.getByRole('button', { name: new RegExp(COST_GROUP) })).toBeInTheDocument();
  });
});
