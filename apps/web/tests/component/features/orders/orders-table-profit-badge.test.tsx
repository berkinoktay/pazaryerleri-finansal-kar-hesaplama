import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import type { OrderListItem } from '@/features/orders/api/list-orders.api';
import { OrdersTable, type OrdersTableProps } from '@/features/orders/components/orders-table';

import { render, screen } from '../../../helpers/render';
import trMessages from '../../../../messages/tr.json';

vi.mock('next/navigation', () => ({ useRouter: vi.fn(() => ({ push: vi.fn() })) }));

const OPEN_LABEL = trMessages.profitBadge.open;
const BADGE_LABEL = trMessages.profitBlockers.badge;
// The not-computable chip announces its status before the open hint.
const BLOCKED_NAME = `${BADGE_LABEL}, ${OPEN_LABEL}`;
// Reason sentences rendered from the catalog (no Turkish literals in source).
const tBlockers = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'profitBlockers',
});

function makeRow(overrides: Partial<OrderListItem> = {}): OrderListItem {
  return {
    id: 'o1',
    platformOrderId: '900',
    platformOrderNumber: 'ON-1',
    orderDate: '2026-04-15T14:30:00.000Z',
    status: 'DELIVERED',
    reconciliationStatus: 'NOT_SETTLED',
    saleGross: '240.00',
    saleVat: '40.00',
    listGross: '240.00',
    estimatedNetProfit: '60.00',
    settledNetProfit: null,
    saleMarginPct: '15.5',
    costMarkupPct: '38.4',
    promotionDisplays: null,
    fastDelivery: false,
    deliveredOnTime: null,
    isExportSale: false,
    itemCount: 2,
    profitExcludedAt: null,
    profitExclusionReason: null,
    profitBlockers: [],
    ...overrides,
  };
}

function renderTable(props: Partial<OrdersTableProps> = {}) {
  const onRowOpen = vi.fn();
  const result = render(
    <OrdersTable
      rows={[makeRow()]}
      pagination={{ page: 1, perPage: 25, total: 1, totalPages: 1 }}
      filters={{
        q: '',
        status: null,
        reconciliationStatus: null,
        lossOnly: false,
        from: '',
        to: '',
      }}
      costStatus="calculated"
      sort="-orderDate"
      counts={{ calculated: 1, excluded: 0 }}
      onCostStatusChange={vi.fn()}
      onFiltersChange={vi.fn()}
      onPaginationChange={vi.fn()}
      onSortChange={vi.fn()}
      onRowOpen={onRowOpen}
      {...props}
    />,
  );
  return { onRowOpen, ...result };
}

describe('OrdersTable — Tahmini kâr profit badge', () => {
  it('renders the estimated profit as a clickable badge that opens the detail modal', async () => {
    const { onRowOpen, user } = renderTable();
    const badge = screen.getByRole('button', { name: OPEN_LABEL });
    // tr-TR: '60.00' → '60,00 ₺' (comma decimal); the badge carries the amount.
    expect(badge).toHaveTextContent(/60,00/);
    await user.click(badge);
    expect(onRowOpen).toHaveBeenCalledWith('o1');
  });

  it('does NOT open the modal when the row body (not the badge) is clicked in the calculated tab', async () => {
    const { onRowOpen, user } = renderTable();
    // Click a plain, non-interactive cell — the order number text.
    await user.click(screen.getByText('ON-1'));
    expect(onRowOpen).not.toHaveBeenCalled();
  });

  describe('not-computable profit (API blockers)', () => {
    // A carrier no tariff knows. Not "Alternative Delivery": a seller-agreement order
    // shipped that way is priced from the own tariff and never reads the carrier.
    const UNKNOWN_CARRIER_NAME = 'Yeni Kargo Marketplace';
    const BLOCKED_ROW = makeRow({
      estimatedNetProfit: null,
      saleMarginPct: null,
      costMarkupPct: null,
      profitBlockers: [
        { code: 'MISSING_COST', detail: null },
        { code: 'CARRIER_NOT_RECOGNIZED', detail: UNKNOWN_CARRIER_NAME },
      ],
    });

    it('shows the warning badge instead of the em-dash and names every reason on hover', async () => {
      renderTable({ rows: [BLOCKED_ROW] });
      const badge = screen.getByRole('button', { name: BLOCKED_NAME });
      expect(badge).toHaveTextContent(BADGE_LABEL);
      expect(badge).not.toHaveTextContent('—');

      badge.focus();
      const tip = await screen.findByRole('tooltip');
      expect(tip).toHaveTextContent(tBlockers('reasons.MISSING_COST'));
      expect(tip).toHaveTextContent(
        tBlockers('reasons.CARRIER_NOT_RECOGNIZED', { providerName: UNKNOWN_CARRIER_NAME }),
      );
    });

    it('names an own tariff blocker in the tooltip without a link (the detail carries it)', async () => {
      // A tooltip is a hover/focus hint a keyboard never enters, so the shipping settings
      // link lives in the detail alert the badge click opens.
      renderTable({
        rows: [
          makeRow({
            estimatedNetProfit: null,
            saleMarginPct: null,
            costMarkupPct: null,
            profitBlockers: [
              { code: 'SHIPPING_ESTIMATE_UNAVAILABLE', detail: 'RETURN_OWN_CONTRACT_EMPTY' },
            ],
          }),
        ],
      });
      screen.getByRole('button', { name: BLOCKED_NAME }).focus();

      const tip = await screen.findByRole('tooltip');
      expect(tip).toHaveTextContent(
        tBlockers('reasons.SHIPPING_ESTIMATE_UNAVAILABLE.RETURN_OWN_CONTRACT_EMPTY'),
      );
      expect(screen.queryByRole('link')).toBeNull();
    });

    it('still opens the profit detail when the badge is clicked (the touch path)', async () => {
      const { onRowOpen, user } = renderTable({ rows: [BLOCKED_ROW] });
      await user.click(screen.getByRole('button', { name: BLOCKED_NAME }));
      expect(onRowOpen).toHaveBeenCalledWith('o1');
    });

    it('lets a screen reader hear the not-computable status, not only the open hint', () => {
      renderTable({ rows: [BLOCKED_ROW] });
      const badge = screen.getByRole('button', { name: new RegExp(BADGE_LABEL) });
      expect(badge).toHaveAccessibleName(BLOCKED_NAME);
    });

    it('keeps the neutral em-dash badge for a null profit without blockers', () => {
      renderTable({
        rows: [makeRow({ estimatedNetProfit: null, saleMarginPct: null, profitBlockers: [] })],
      });
      const badge = screen.getByRole('button', { name: OPEN_LABEL });
      expect(badge).toHaveTextContent('—');
      expect(badge).not.toHaveTextContent(BADGE_LABEL);
    });
  });

  it('opens nothing in the profit-excluded tab — no badge, row not clickable', async () => {
    const { onRowOpen, user } = renderTable({
      costStatus: 'excluded',
      rows: [makeRow({ estimatedNetProfit: null, saleMarginPct: null })],
      counts: { calculated: 0, excluded: 1 },
    });
    // Excluded orders have no profit breakdown → no profit badge. The row is also
    // NOT clickable: opening an empty sheet is pointless (the exclusion reason is
    // shown inline in its own column).
    expect(screen.queryByRole('button', { name: OPEN_LABEL })).toBeNull();
    await user.click(screen.getByText('ON-1'));
    expect(onRowOpen).not.toHaveBeenCalled();
  });
});
