import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';

import { formatCurrency } from '@pazarsync/utils';

import type { OrderItemDetail } from '@/features/orders/api/get-order.api';
import { OrderItemCostBreakdown } from '@/features/orders/components/order-item-cost-breakdown';
import { EM_DASH } from '@/lib/format-percent';

import trMessages from '../../../../messages/tr.json';
import {
  makeCostComponent,
  makeCostComponents,
  makeOrderItem,
  makePerOrderCost,
} from '../../../helpers/order-item-fixtures';
import { render, screen } from '../../../helpers/render';

// Turkish copy referenced through the catalog so this source file stays ASCII.
const itemsCopy = trMessages.orderDetail.items;
const copy = itemsCopy.costBreakdown;
const t = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'orderDetail.items.costBreakdown',
});

/** The sign `SignedAmount` prints before a deduction. */
const MINUS = '\u2212';

/** Two units sold; the cost breakdown is the filled one unless a test gives its own. */
function makeSoldItem(overrides: Partial<OrderItemDetail> = {}): OrderItemDetail {
  return makeOrderItem({
    quantity: 2,
    unitCostSnapshotGross: '46.00',
    unitCostSnapshotVatRate: '20.00',
    costComponents: makeCostComponents(),
    ...overrides,
  });
}

/** The whole text of the row that carries the label: label, detail, then amount. */
function rowText(label: string): string | null {
  const row = screen.getByText(label).parentElement;
  if (row === null) throw new Error(`No row for label: ${label}`);
  return row.textContent;
}

function toggle(productName = 'Test product'): HTMLElement {
  return screen.getByRole('button', { name: `${copy.toggle}: ${productName}` });
}

describe('OrderItemCostBreakdown', () => {
  it('is open and shows the five rows of the example', () => {
    render(<OrderItemCostBreakdown item={makeSoldItem()} />);

    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(copy.groups.purchase)).toBeInTheDocument();
    expect(screen.getByText(copy.groups.perUnit)).toBeInTheDocument();
    expect(screen.getByText(copy.groups.perOrder)).toBeInTheDocument();

    const flagDetail = t('unitDetailWithLink', {
      unitAmount: formatCurrency('4.50'),
      linkQuantity: '10',
      quantity: '2',
    });
    const cardDetail = t('unitDetail', { unitAmount: formatCurrency('1.00'), quantity: '2' });
    const keyringDetail = t('unitDetail', { unitAmount: formatCurrency('0.00'), quantity: '2' });
    const bagDetail = t('perOrderDetail', { itemCount: 2, orderAmount: formatCurrency('4.00') });
    expect(rowText('Bayrak Alpaka')).toBe(`Bayrak Alpaka${flagDetail}${formatCurrency('90.00')}`);
    expect(rowText('Hediye karti')).toBe(`Hediye karti${cardDetail}${formatCurrency('2.00')}`);
    expect(rowText('Anahtarlik')).toBe(`Anahtarlik${keyringDetail}${formatCurrency('0.00')}`);
    expect(rowText('Kargo zarfi')).toBe(`Kargo zarfi${bagDetail}${formatCurrency('2.00')}`);

    const returned = t('returnedPurchaseOnly', { quantity: '1' });
    expect(rowText(returned)).toBe(`${returned}${MINUS}${formatCurrency('45.00')}`);
    expect(rowText(copy.total)).toBe(`${copy.total}${formatCurrency('49.00')}`);
  });

  it('closes and opens again', async () => {
    const { user } = render(<OrderItemCostBreakdown item={makeSoldItem()} />);

    await user.click(toggle());
    expect(toggle()).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByText(copy.total)).not.toBeInTheDocument();

    await user.click(toggle());
    expect(toggle()).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText(copy.total)).toBeInTheDocument();
  });

  it('names a product without a matched variant in the toggle', () => {
    render(<OrderItemCostBreakdown item={makeSoldItem({ variant: null })} />);

    expect(toggle(itemsCopy.unknownVariant)).toBeInTheDocument();
  });

  it('labels a quick amount as a quick purchase cost', () => {
    render(
      <OrderItemCostBreakdown
        item={makeSoldItem({
          costComponents: makeCostComponents({
            purchase: [
              makeCostComponent({
                name: null,
                quickAmount: true,
                unitAmountGross: '30.00',
                linkQuantity: 1,
                totalGross: '60.00',
              }),
            ],
          }),
        })}
      />,
    );

    const detail = t('unitDetail', { unitAmount: formatCurrency('30.00'), quantity: '2' });
    expect(rowText(copy.quickAmountName)).toBe(
      `${copy.quickAmountName}${detail}${formatCurrency('60.00')}`,
    );
  });

  it('shows a cost whose amount is zero', () => {
    render(
      <OrderItemCostBreakdown
        item={makeSoldItem({
          costComponents: makeCostComponents({
            purchase: [makeCostComponent({ unitAmountGross: '0.00', totalGross: '0.00' })],
            perUnitExtras: [],
            perOrderExpenses: [],
            returned: { gross: '0.00', purchaseCostOnly: false, quantity: 1 },
            totalGross: '0.00',
          }),
        })}
      />,
    );

    expect(rowText('Bayrak Alpaka')).toContain(formatCurrency('0.00'));
    // A return that took nothing back is still listed, without a sign.
    const returned = t('returnedAll', { quantity: '1' });
    expect(rowText(returned)).toBe(`${returned}${formatCurrency('0.00')}`);
    expect(rowText(copy.total)).toBe(`${copy.total}${formatCurrency('0.00')}`);
    // A group without a component has no heading.
    expect(screen.queryByText(copy.groups.perUnit)).not.toBeInTheDocument();
    expect(screen.queryByText(copy.groups.perOrder)).not.toBeInTheDocument();
  });

  it('says a return took back every per-unit cost when it was not the purchase cost alone', () => {
    render(
      <OrderItemCostBreakdown
        item={makeSoldItem({
          costComponents: makeCostComponents({
            returned: { gross: '46.00', purchaseCostOnly: false, quantity: 1 },
            totalGross: '48.00',
          }),
        })}
      />,
    );

    const returned = t('returnedAll', { quantity: '1' });
    expect(rowText(returned)).toBe(`${returned}${MINUS}${formatCurrency('46.00')}`);
    expect(
      screen.queryByText(t('returnedPurchaseOnly', { quantity: '1' })),
    ).not.toBeInTheDocument();
  });

  it.each([
    { purchaseCostOnly: true, label: copy.returnedPurchaseOnlyNoCount },
    { purchaseCostOnly: false, label: copy.returnedAllNoCount },
  ])(
    'leaves the count out of a return without one (purchase cost only: $purchaseCostOnly)',
    ({ purchaseCostOnly, label }) => {
      render(
        <OrderItemCostBreakdown
          item={makeSoldItem({
            costComponents: makeCostComponents({
              returned: { gross: '45.00', purchaseCostOnly, quantity: null },
            }),
          })}
        />,
      );

      expect(rowText(label)).toBe(`${label}${MINUS}${formatCurrency('45.00')}`);
    },
  );

  it('says nothing about splitting a per-order expense of a one-product order', () => {
    render(
      <OrderItemCostBreakdown
        item={makeSoldItem({
          costComponents: makeCostComponents({
            perOrderExpenses: [makePerOrderCost({ shareGross: '4.00', sharedByItemCount: 1 })],
          }),
        })}
      />,
    );

    const detail = t('perOrderDetail', { itemCount: 1, orderAmount: formatCurrency('4.00') });
    expect(rowText('Kargo zarfi')).toBe(`Kargo zarfi${detail}${formatCurrency('4.00')}`);
    expect(detail).not.toBe(
      t('perOrderDetail', { itemCount: 2, orderAmount: formatCurrency('4.00') }),
    );
  });

  it('shows an em dash for an unknown share and for the total it leaves unknown', () => {
    render(
      <OrderItemCostBreakdown
        item={makeSoldItem({
          costComponents: makeCostComponents({
            perOrderExpenses: [makePerOrderCost({ shareGross: null, sharedByItemCount: null })],
            totalGross: null,
          }),
        })}
      />,
    );

    // The amount of the whole order is known; over how many products it is split is not.
    const detail = t('perOrderDetail', { itemCount: 1, orderAmount: formatCurrency('4.00') });
    expect(rowText('Kargo zarfi')).toBe(`Kargo zarfi${detail}${EM_DASH}`);
    expect(rowText(copy.total)).toBe(`${copy.total}${EM_DASH}`);
  });

  it('shows the plain label and no detail for a component without a name', () => {
    const unnamed = {
      name: null,
      versionId: null,
      unitAmountGross: null,
      linkQuantity: null,
      returnedGross: null,
    };
    render(
      <OrderItemCostBreakdown
        item={makeSoldItem({
          costComponents: makeCostComponents({
            purchase: [makeCostComponent(unnamed)],
            perUnitExtras: [makeCostComponent({ ...unnamed, totalGross: '2.00' })],
          }),
        })}
      />,
    );

    // The group heading and the plain purchase label read the same; the row is the second.
    const purchaseRow = screen.getAllByText(copy.plainPurchaseName)[1]?.parentElement;
    expect(purchaseRow?.textContent).toBe(`${copy.plainPurchaseName}${formatCurrency('90.00')}`);
    expect(rowText(copy.plainExtraName)).toBe(`${copy.plainExtraName}${formatCurrency('2.00')}`);
  });

  it('shows the unavailable line and no toggle when there is no breakdown', () => {
    render(<OrderItemCostBreakdown item={makeSoldItem({ costComponents: null })} />);

    expect(screen.getByText(copy.unavailable)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByText(copy.total)).not.toBeInTheDocument();
  });

  it('says no cost was written for a product of a cancelled order', () => {
    render(
      <OrderItemCostBreakdown
        item={makeSoldItem({
          unitCostSnapshotGross: '0.00',
          unitCostSnapshotVatRate: null,
          costComponents: makeCostComponents({
            purchase: [],
            perUnitExtras: [],
            perOrderExpenses: [],
            returned: null,
            totalGross: '0.00',
          }),
        })}
      />,
    );

    expect(screen.getByText(copy.empty)).toBeInTheDocument();
    expect(screen.queryByText(copy.total)).not.toBeInTheDocument();
  });

  it.each([
    { profitExcluded: false, label: itemsCopy.costMissing },
    { profitExcluded: true, label: itemsCopy.costFrozen },
  ])(
    'lists the components without a total when the purchase cost is missing (excluded: $profitExcluded)',
    ({ profitExcluded, label }) => {
      render(
        <OrderItemCostBreakdown
          item={makeSoldItem({
            unitCostSnapshotGross: null,
            unitCostSnapshotVatRate: null,
            costComponents: makeCostComponents({ purchase: [], returned: null, totalGross: null }),
          })}
          profitExcluded={profitExcluded}
        />,
      );

      expect(rowText('Hediye karti')).toContain(formatCurrency('2.00'));
      expect(rowText('Kargo zarfi')).toContain(formatCurrency('2.00'));
      expect(rowText(copy.total)).toBe(`${copy.total}${label}`);
    },
  );

  it('explains the unit cost only when there are amounts to compare it with', () => {
    const { rerender } = render(<OrderItemCostBreakdown item={makeSoldItem()} />);
    expect(screen.getByText(copy.unitCostNote)).toBeInTheDocument();

    rerender(
      <OrderItemCostBreakdown
        item={makeSoldItem({
          unitCostSnapshotGross: null,
          costComponents: makeCostComponents({
            purchase: [],
            perUnitExtras: [],
            perOrderExpenses: [],
            returned: null,
            totalGross: null,
          }),
        })}
      />,
    );
    expect(rowText(copy.total)).toBe(`${copy.total}${itemsCopy.costMissing}`);
    expect(screen.queryByText(copy.unitCostNote)).not.toBeInTheDocument();
  });
});
