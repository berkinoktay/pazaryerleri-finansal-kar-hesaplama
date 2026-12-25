import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';

import type { components } from '@pazarsync/api-client';
import { formatCurrency } from '@pazarsync/utils';

import { OrderProfitSummary } from '@/features/orders/components/order-profit-summary';

import trMessages from '../../../../messages/tr.json';
import { makeCostComponents, makeOrderItem } from '../../../helpers/order-item-fixtures';
import { render, screen } from '../../../helpers/render';

type ProfitBreakdownData = NonNullable<components['schemas']['ProfitBreakdown']>;

const pb = trMessages.profitBreakdown;
const { barcode: barcodeLabel, unknownVariant } = trMessages.orderDetail.items;

/** The sign `SignedAmount` prints before a deduction. */
const MINUS = '\u2212';

/** A product of the order that costs `totalGross`; null when its cost is not known. */
function makeCostedItem(
  id: string,
  productName: string,
  totalGross: string | null,
  barcode = '8690000000000',
): ReturnType<typeof makeOrderItem> {
  return makeOrderItem({
    id,
    costComponents: makeCostComponents({ returned: null, totalGross }),
    variant: {
      id: `v-${id}`,
      barcode,
      productName,
      productImageUrl: null,
      marketplaceProductCode: null,
    },
  });
}

// A consistent 2-item order breakdown (backend-served): the four groups
// (cost + marketplace + taxes + profit) close to saleGross.
function makeBreakdown(overrides: Partial<ProfitBreakdownData> = {}): ProfitBreakdownData {
  return {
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
    ...overrides,
  };
}

describe('OrderProfitSummary', () => {
  it('shows the unavailable copy when there is no breakdown', () => {
    render(<OrderProfitSummary breakdown={null} />);
    expect(screen.getByText(pb.unavailable)).toBeInTheDocument();
  });

  it('renders the four allocation groups, the income buildup, an insight and a tip', () => {
    render(<OrderProfitSummary breakdown={makeBreakdown()} promotionDisplays={null} />);

    // Grouped "satış nereye gitti" — every group header is always visible.
    expect(screen.getByText(pb.groups.costWithExpenses)).toBeInTheDocument();
    expect(screen.getByText(pb.groups.marketplace)).toBeInTheDocument();
    expect(screen.getByText(pb.groups.taxes)).toBeInTheDocument();
    expect(screen.getByText(pb.groups.profit)).toBeInTheDocument();

    // Income transparency (list → discount → net sale).
    expect(screen.getByText(pb.netSale)).toBeInTheDocument();
    expect(screen.getByText(pb.listPrice)).toBeInTheDocument();
  });

  it('surfaces the micro-export VAT exemption note', () => {
    render(
      <OrderProfitSummary
        breakdown={makeBreakdown({
          platformServiceGross: '0.00',
          internationalServiceGross: '60.00',
        })}
        isExportSale
      />,
    );
    expect(screen.getByText(pb.exportVatExemption)).toBeInTheDocument();
  });

  it('splits shipping into outbound + return when the order has a return', async () => {
    render(
      <OrderProfitSummary
        breakdown={makeBreakdown({
          returnShippingGross: '39.90',
          returnShippingVat: '6.65',
          shippingGross: '94.89',
          shippingVat: '15.81',
        })}
      />,
    );

    // The split lives inside the (collapsed) marketplace group — expand it first.
    const user = userEvent.setup();
    await user.click(screen.getByRole('button', { name: new RegExp(pb.groups.marketplace) }));

    expect(await screen.findByText(pb.outboundShipping)).toBeInTheDocument();
    expect(screen.getByText(pb.returnShipping)).toBeInTheDocument();
  });

  it('lists each product with its total under the cost group', async () => {
    const { user } = render(
      <OrderProfitSummary
        breakdown={makeBreakdown()}
        items={[
          makeCostedItem('i1', 'Flag set', '300.00'),
          makeCostedItem('i2', 'Table flag', '107.00'),
        ]}
      />,
    );

    const group = screen.getByRole('button', { name: new RegExp(pb.groups.costWithExpenses) });
    expect(group).toHaveAttribute('aria-expanded', 'false');
    expect(group).toHaveTextContent(formatCurrency('407.00'));
    expect(screen.queryByText('Flag set')).not.toBeInTheDocument();

    await user.click(group);
    expect(screen.getByText('Flag set').parentElement?.textContent).toBe(
      `Flag set${MINUS}${formatCurrency('300.00')}`,
    );
    expect(screen.getByText('Table flag').parentElement?.textContent).toBe(
      `Table flag${MINUS}${formatCurrency('107.00')}`,
    );
  });

  it("takes the amount of the cost group from the breakdown, not from the products' totals", async () => {
    const { user } = render(
      <OrderProfitSummary
        breakdown={makeBreakdown()}
        items={[
          makeCostedItem('i1', 'Flag set', '300.00'),
          makeCostedItem('i2', 'Table flag', '100.00'),
        ]}
      />,
    );

    const group = screen.getByRole('button', { name: new RegExp(pb.groups.costWithExpenses) });
    expect(group).toHaveTextContent(formatCurrency('407.00'));

    await user.click(group);
    expect(screen.getByText('Table flag')).toBeInTheDocument();
    expect(screen.queryByText(formatCurrency('400.00'))).not.toBeInTheDocument();
  });

  it('tells products with the same name apart by barcode', async () => {
    const { user } = render(
      <OrderProfitSummary
        breakdown={makeBreakdown()}
        items={[
          makeCostedItem('i1', 'Flag set', '200.00', '8690000000001'),
          makeCostedItem('i2', 'Flag set', '107.00', '8690000000002'),
          makeCostedItem('i3', 'Table flag', '100.00', '8690000000003'),
        ]}
      />,
    );

    await user.click(screen.getByRole('button', { name: new RegExp(pb.groups.costWithExpenses) }));
    expect(screen.getAllByText('Flag set').map((name) => name.parentElement?.textContent)).toEqual([
      `Flag set${barcodeLabel}: 8690000000001${MINUS}${formatCurrency('200.00')}`,
      `Flag set${barcodeLabel}: 8690000000002${MINUS}${formatCurrency('107.00')}`,
    ]);
    // A name that occurs once needs no barcode.
    expect(screen.getByText('Table flag').parentElement?.textContent).toBe(
      `Table flag${MINUS}${formatCurrency('100.00')}`,
    );
  });

  it("tells products without a matched variant apart by the order line's barcode", async () => {
    const { user } = render(
      <OrderProfitSummary
        breakdown={makeBreakdown()}
        items={[
          {
            ...makeCostedItem('i1', 'Flag set', '300.00'),
            variant: null,
            barcode: '8690000000001',
          },
          { ...makeCostedItem('i2', 'Flag set', '107.00'), variant: null, barcode: null },
        ]}
      />,
    );

    await user.click(screen.getByRole('button', { name: new RegExp(pb.groups.costWithExpenses) }));
    const names = screen.getAllByText(unknownVariant);
    expect(names.map((name) => name.parentElement?.textContent)).toEqual([
      `${unknownVariant}${barcodeLabel}: 8690000000001${MINUS}${formatCurrency('300.00')}`,
      `${unknownVariant}${MINUS}${formatCurrency('107.00')}`,
    ]);
  });

  it('names a product without a matched variant in the cost group', async () => {
    const { user } = render(
      <OrderProfitSummary
        breakdown={makeBreakdown()}
        items={[{ ...makeCostedItem('i1', 'Flag set', '407.00'), variant: null }]}
      />,
    );

    await user.click(screen.getByRole('button', { name: new RegExp(pb.groups.costWithExpenses) }));
    expect(screen.getByText(unknownVariant)).toBeInTheDocument();
  });

  it.each([
    {
      name: 'the total of a product is null',
      items: [makeCostedItem('i1', 'Flag set', '300.00'), makeCostedItem('i2', 'Table flag', null)],
    },
    {
      name: 'a product has no cost breakdown',
      items: [
        makeCostedItem('i1', 'Flag set', '300.00'),
        makeOrderItem({ id: 'i2', costComponents: null }),
      ],
    },
    { name: 'the order has no products', items: [] },
  ])('keeps the cost group a single row when $name', ({ items }) => {
    render(<OrderProfitSummary breakdown={makeBreakdown()} items={items} />);

    expect(screen.getByText(pb.groups.costWithExpenses)).toBeInTheDocument();
    expect(screen.getByText(formatCurrency('407.00'))).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: new RegExp(pb.groups.costWithExpenses) }),
    ).not.toBeInTheDocument();
  });

  it('names the extra expenses in the cost VAT row', async () => {
    const { user } = render(<OrderProfitSummary breakdown={makeBreakdown()} />);

    await user.click(screen.getByRole('button', { name: new RegExp(pb.groups.taxes) }));
    expect(screen.getByText(pb.costWithExpensesVat).parentElement?.textContent).toBe(
      `${pb.costWithExpensesVat}${MINUS}${formatCurrency('67.83')}`,
    );
    expect(screen.queryByText(pb.costVat)).not.toBeInTheDocument();
  });
});
