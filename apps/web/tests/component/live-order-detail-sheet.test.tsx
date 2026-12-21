import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { LiveOrderDetailSheet } from '@/features/live-performance/components/live-order-detail-sheet';
import type { LiveOrderRow } from '@/features/live-performance/api/get-live-orders.api';

import { TestScope } from '../helpers/current-scope';
import { http, HttpResponse, server } from '../helpers/msw';
import { render, screen } from '../helpers/render';

// `CurrentScopeProvider` (mounted through `TestScope`) imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

// The order detail's profit blockers alert links through the locale-aware Link, whose
// module needs the Next.js router; a plain anchor is enough here.
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const ORG = '11111111-1111-1111-1111-111111111111';
const STORE = '22222222-2222-2222-2222-222222222222';
const TEST_API_BASE = 'http://localhost:3001';

const bufferRow: LiveOrderRow = {
  source: 'buffer',
  platformOrderId: 'p1',
  platformOrderNumber: 'TY-1',
  orderDate: '2026-06-05T08:00:00.000Z',
  status: 'PENDING',
  revenue: '200.00',
  profit: null,
  margin: null,
  promotionDisplays: null,
  orderId: null,
  bufferId: 'buf-1',
};

describe('LiveOrderDetailSheet', () => {
  it('renders buffer detail for a buffer row', async () => {
    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG}/stores/${STORE}/live-performance/buffer/buf-1`,
        () =>
          HttpResponse.json({
            platformOrderNumber: 'TY-1',
            orderDate: '2026-06-05T08:00:00.000Z',
            status: 'PENDING',
            saleGross: '240.00',
            lines: [
              {
                barcode: 'BC-1',
                productName: 'Tisort',
                thumbUrl: null,
                variantId: null,
                stockCode: null,
                quantity: 2,
                lineSaleGross: '240.00',
                isCostMissing: true,
                dimensionalWeight: null,
                syncedDimensionalWeight: null,
                isDimensionalWeightOverridden: false,
                isDimensionalWeightMissing: false,
                vendorMissing: false,
              },
            ],
          }),
      ),
    );
    // The buffer lines gate their cost and desi inputs on the member's role.
    render(
      <TestScope orgId={ORG} storeId={STORE}>
        <LiveOrderDetailSheet orgId={ORG} storeId={STORE} selected={bufferRow} onClose={() => {}} />
      </TestScope>,
    );
    expect(await screen.findByText('Tisort')).toBeInTheDocument();
  });

  it('renders nothing when selected is null', () => {
    const { container } = render(
      <LiveOrderDetailSheet orgId={ORG} storeId={STORE} selected={null} onClose={() => {}} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
