import { describe, expect, it } from 'vitest';

import { formatCurrency } from '@pazarsync/utils';

import { OrderItemsList } from '@/features/orders/components/order-items-list';
import { EM_DASH } from '@/lib/format-percent';

import trMessages from '../../../../messages/tr.json';
import { makeCostComponents, makeOrderItem } from '../../../helpers/order-item-fixtures';
import { render, screen, within } from '../../../helpers/render';

// Turkish copy referenced through the catalog so this source file stays ASCII.
const itemsCopy = trMessages.orderDetail.items;
const commissionAmountLabel = itemsCopy.meta.commissionAmount;
const commissionRateLabel = itemsCopy.meta.commissionRate;
const unitCostLabel = itemsCopy.meta.cost;
const breakdownCopy = itemsCopy.costBreakdown;

/** The meta cell (label + value) that carries the given label. */
function metaCell(label: string): HTMLElement {
  const cell = screen.getByText(label).parentElement;
  if (cell === null) throw new Error(`No meta cell for label: ${label}`);
  return cell;
}

describe('OrderItemsList', () => {
  it('renders the served commission amount', () => {
    render(<OrderItemsList items={[makeOrderItem()]} />);
    expect(
      within(metaCell(commissionAmountLabel)).getByText(formatCurrency('12.00')),
    ).toBeInTheDocument();
  });

  it('shows an em dash, not a zero, when the profit part is empty (null commission)', () => {
    render(
      <OrderItemsList
        items={[
          makeOrderItem({
            commissionGross: null,
            commissionRate: null,
            commissionVatRate: null,
            refundedCommissionGross: null,
          }),
        ]}
      />,
    );
    expect(within(metaCell(commissionAmountLabel)).getByText(EM_DASH)).toBeInTheDocument();
    expect(within(metaCell(commissionRateLabel)).getByText(EM_DASH)).toBeInTheDocument();
    expect(screen.queryByText(formatCurrency('0.00'))).not.toBeInTheDocument();
  });

  it('keeps the unit cost and says in the breakdown what it leaves out', () => {
    render(
      <OrderItemsList
        items={[
          makeOrderItem({
            quantity: 2,
            unitCostSnapshotGross: '46.00',
            costComponents: makeCostComponents(),
          }),
        ]}
      />,
    );

    expect(within(metaCell(unitCostLabel)).getByText(formatCurrency('46.00'))).toBeInTheDocument();
    expect(screen.getByText(breakdownCopy.unitCostNote)).toBeInTheDocument();
  });

  it('gives each product its own breakdown', () => {
    render(
      <OrderItemsList
        items={[
          makeOrderItem({ id: 'i1', costComponents: makeCostComponents() }),
          makeOrderItem({
            id: 'i2',
            costComponents: makeCostComponents({ returned: null, totalGross: '94.00' }),
          }),
          makeOrderItem({ id: 'i3', costComponents: null }),
        ]}
      />,
    );

    const [first, second, third] = screen.getAllByRole('listitem');
    if (first === undefined || second === undefined || third === undefined) {
      throw new Error('Expected one list item per product');
    }
    expect(within(first).getByText(formatCurrency('49.00'))).toBeInTheDocument();
    expect(within(second).getByText(formatCurrency('94.00'))).toBeInTheDocument();
    expect(within(third).getByText(breakdownCopy.unavailable)).toBeInTheDocument();
  });

  it.each([
    { profitExcluded: false, label: EM_DASH },
    { profitExcluded: true, label: itemsCopy.costFrozen },
  ])(
    'does not call the unit cost missing when the cost could not be read (excluded: $profitExcluded)',
    ({ profitExcluded, label }) => {
      render(
        <OrderItemsList
          items={[makeOrderItem({ unitCostSnapshotGross: null, costComponents: null })]}
          profitExcluded={profitExcluded}
        />,
      );

      expect(within(metaCell(unitCostLabel)).getByText(label)).toBeInTheDocument();
      expect(screen.getByText(breakdownCopy.unavailable)).toBeInTheDocument();
      expect(screen.queryByText(itemsCopy.costMissing)).not.toBeInTheDocument();
    },
  );

  it.each([
    { profitExcluded: false, label: itemsCopy.costMissing },
    { profitExcluded: true, label: itemsCopy.costFrozen },
  ])(
    'reads a missing purchase cost the same in the unit cost and in the total (excluded: $profitExcluded)',
    ({ profitExcluded, label }) => {
      render(
        <OrderItemsList
          items={[
            makeOrderItem({
              costComponents: makeCostComponents({
                purchase: [],
                returned: null,
                totalGross: null,
              }),
            }),
          ]}
          profitExcluded={profitExcluded}
        />,
      );

      expect(within(metaCell(unitCostLabel)).getByText(label)).toBeInTheDocument();
      expect(within(metaCell(breakdownCopy.total)).getByText(label)).toBeInTheDocument();
    },
  );
});
