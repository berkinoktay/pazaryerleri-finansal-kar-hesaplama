import type { components } from '@pazarsync/api-client';

import type { OrderItemDetail } from '@/features/orders/api/get-order.api';

type CostComponents = NonNullable<OrderItemDetail['costComponents']>;
type CostComponent = components['schemas']['OrderItemCostComponent'];
type PerOrderCostComponent = components['schemas']['OrderItemPerOrderCostComponent'];

// Shared builders for the products of an order detail response. The default item has no
// cost breakdown (the profit part of the order is empty); spread one of the builders below
// into `costComponents` to give it one. Every amount is a string the API would send.

/** One of two items sold at a time: 10 flags at 4.50 each, so 90.00 for the two. */
export function makeCostComponent(overrides: Partial<CostComponent> = {}): CostComponent {
  return {
    name: 'Bayrak Alpaka',
    versionId: '33333333-3333-3333-3333-333333333331',
    quickAmount: false,
    unitAmountGross: '4.50',
    linkQuantity: 10,
    vatRatePct: '20.00',
    totalGross: '90.00',
    returnedGross: '0.00',
    ...overrides,
  };
}

/** A bag bought once per order at 4.00 and shared by two products. */
export function makePerOrderCost(
  overrides: Partial<PerOrderCostComponent> = {},
): PerOrderCostComponent {
  return {
    name: 'Kargo zarfi',
    versionId: '33333333-3333-3333-3333-333333333339',
    orderAmountGross: '4.00',
    vatRatePct: '20.00',
    shareGross: '2.00',
    sharedByItemCount: 2,
    ...overrides,
  };
}

/**
 * Two flags sold, one returned: the purchase cost, two extras for every unit (one of them
 * free), a share of the bag and the purchase cost the return took back. It costs 49.00.
 */
export function makeCostComponents(overrides: Partial<CostComponents> = {}): CostComponents {
  return {
    purchase: [makeCostComponent({ returnedGross: '45.00' })],
    perUnitExtras: [
      makeCostComponent({
        name: 'Hediye karti',
        versionId: '33333333-3333-3333-3333-333333333332',
        unitAmountGross: '1.00',
        linkQuantity: 1,
        totalGross: '2.00',
      }),
      makeCostComponent({
        name: 'Anahtarlik',
        versionId: '33333333-3333-3333-3333-333333333333',
        unitAmountGross: '0.00',
        linkQuantity: 1,
        totalGross: '0.00',
      }),
    ],
    perOrderExpenses: [makePerOrderCost()],
    returned: { gross: '45.00', purchaseCostOnly: true, quantity: 1 },
    totalGross: '49.00',
    ...overrides,
  };
}

export function makeOrderItem(overrides: Partial<OrderItemDetail> = {}): OrderItemDetail {
  return {
    id: 'i1',
    quantity: 1,
    lineSaleGross: '120.00',
    saleVatRate: '20.00',
    lineSellerDiscountGross: '0.00',
    commissionGross: '12.00',
    commissionRate: '20.00',
    commissionVatRate: '20.00',
    refundedCommissionGross: '0.00',
    estimatedCommissionGross: '12.00',
    settledCommissionGross: null,
    unitCostSnapshotGross: null,
    unitCostSnapshotVatRate: null,
    costComponents: null,
    barcode: null,
    vendorMissing: false,
    variant: {
      id: 'v1',
      barcode: '8690000000000',
      productName: 'Test product',
      productImageUrl: null,
      marketplaceProductCode: 'SKU-1',
    },
    ...overrides,
  };
}
