import { Decimal } from 'decimal.js';
import {
  BaremTier,
  CostChargeBasis,
  CostProfileType,
  ProfitIssueCode,
  ProfitLineType,
  ProfitStatus,
  ShippingTariffSource,
} from '@pazarsync/db/enums';
import { getBusinessDayRangeOfDate } from '@pazarsync/utils';
import { describe, expect, it } from 'vitest';

import { makeItem, makeParcel } from '../../../__tests__/fixtures/parcel-builders';
import {
  NO_PROFIT_RULE_CUTOVERS,
  perOrderExpenseCutoversFrom,
  returnRuleCutoversFrom,
} from '../../../__tests__/fixtures/profit-rule-cutovers';
import {
  makeOwnTariffVersion,
  makeTrendyolAttributes,
  makeTrendyolItemAttributes,
  trendyolReference,
  twoTierBaremBands,
} from '../../../__tests__/fixtures/trendyol-reference';
import { computeProfitStatement, type ProfitStatement } from '../../../core/profit-statement';
import { selectLines } from '../../../core/select-lines';
import {
  type ItemCostInput,
  type ItemCostProfileInput,
} from '../../../core/seller-costs/build-seller-cost-lines';
import { type ProfitRuleCutovers } from '../../../core/seller-costs/purchase-cost-rule';
import { estimateTrendyolParcel } from '../estimate-parcel';

/** A two-tier Barem version that prices the return of a table 1 order at table 1. */
function baremReturnsReference(): ReturnType<typeof trendyolReference> {
  return trendyolReference({
    shipping: {
      carrier: {
        code: 'TEXMP',
        supportsBarem: true,
        maxBaremDesi: new Decimal('10'),
        baremAppliesToReturns: true,
      },
      baremBands: twoTierBaremBands(),
    },
  });
}

/** A single COGS profile for one item, effective well before any order date. */
function tryCogs(orderItemId: string, amountGross: string): ItemCostInput {
  return {
    orderItemId,
    profiles: [
      {
        profileId: `cogs-${orderItemId}`,
        linkQuantity: 1,
        versions: [
          {
            id: `cogs-${orderItemId}-v1`,
            quickAmount: false,
            type: CostProfileType.COGS,
            chargeBasis: CostChargeBasis.PER_UNIT,
            effectiveFrom: new Date('2026-01-01T00:00:00Z'),
            versionNumber: 1,
            amountGross: new Decimal(amountGross),
            vatRatePct: new Decimal('20'),
            archivedAt: null,
          },
        ],
      },
    ],
  };
}

describe('estimateTrendyolParcel', () => {
  it('returns nothing for a cancelled parcel', () => {
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        isCancelled: true,
        items: [makeItem({ orderItemId: 'a', listGross: '100.00' })],
      }),
      attributes: makeTrendyolAttributes({
        items: [makeTrendyolItemAttributes({ orderItemId: 'a' })],
      }),
      reference: trendyolReference(),
      costs: [],
      acceptedReturns: [],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    expect(result.lines).toEqual([]);
    expect(result.issues).toEqual([]);
    // A cancelled parcel yields no active and no returned items, but still carries
    // every item in allItems so a parcel-level actual line can be allocated.
    expect(result.allocation).toEqual({
      activeItems: [],
      returnedItems: [],
      allItems: [{ orderItemId: 'a', saleGross: new Decimal('100.00'), standaloneAmount: null }],
    });
  });

  it('produces lines in a fixed order and merges issues', () => {
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        items: [
          makeItem({ orderItemId: 'a', listGross: '100.00', unitDesi: '1' }),
          makeItem({ orderItemId: 'b', listGross: '200.00', unitDesi: '1' }),
        ],
      }),
      attributes: makeTrendyolAttributes({
        items: [
          makeTrendyolItemAttributes({ orderItemId: 'a' }),
          // No rate anywhere: null order rate and a category with no rule.
          makeTrendyolItemAttributes({
            orderItemId: 'b',
            orderCommissionRatePct: null,
            categoryId: null,
          }),
        ],
      }),
      reference: trendyolReference(),
      // Only item b is costed, so item a surfaces MISSING_COST.
      costs: [tryCogs('b', '50.00')],
      acceptedReturns: [],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    expect(result.lines.map((line) => line.type)).toEqual([
      ProfitLineType.SALE,
      ProfitLineType.SALE,
      ProfitLineType.COMMISSION,
      ProfitLineType.COST_COGS,
      ProfitLineType.STOPPAGE,
      ProfitLineType.STOPPAGE,
      ProfitLineType.SERVICE_FEE,
      ProfitLineType.SHIPPING,
    ]);
    expect(result.issues).toEqual([
      { code: ProfitIssueCode.MISSING_COMMISSION_RATE, orderItemId: 'b', detail: null },
      { code: ProfitIssueCode.MISSING_COST, orderItemId: 'a', detail: null },
    ]);
  });

  it('leaves cancelled items out of every generator and of allocation', () => {
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        items: [
          makeItem({ orderItemId: 'a', listGross: '100.00', unitDesi: '1' }),
          makeItem({ orderItemId: 'b', listGross: '50.00', isCancelled: true }),
        ],
      }),
      attributes: makeTrendyolAttributes({
        items: [
          makeTrendyolItemAttributes({ orderItemId: 'a' }),
          makeTrendyolItemAttributes({ orderItemId: 'b' }),
        ],
      }),
      reference: trendyolReference(),
      costs: [tryCogs('a', '40.00')],
      acceptedReturns: [],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    expect(result.lines.every((line) => line.orderItemId !== 'b')).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.allocation.activeItems.map((item) => item.orderItemId)).toEqual(['a']);
    expect(result.allocation.returnedItems).toEqual([]);
  });

  it('feeds standalone shipping into the active items and returns into the returned items', () => {
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        items: [
          makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1', quantity: 2 }),
          makeItem({ orderItemId: 'b', listGross: '300.00', unitDesi: '3' }),
        ],
      }),
      attributes: makeTrendyolAttributes({
        items: [
          makeTrendyolItemAttributes({ orderItemId: 'a' }),
          makeTrendyolItemAttributes({ orderItemId: 'b' }),
        ],
      }),
      reference: trendyolReference(),
      costs: [tryCogs('a', '40.00'), tryCogs('b', '60.00')],
      acceptedReturns: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    const active = result.allocation.activeItems;
    expect(active.map((item) => item.orderItemId)).toEqual(['a', 'b']);
    expect(active[0]?.saleGross.toFixed(2)).toBe('200.00');
    expect(active[0]?.standaloneAmount?.toFixed(2)).toBe('93.05'); // desi 1 x 2 -> key '2'
    expect(active[1]?.saleGross.toFixed(2)).toBe('300.00');
    expect(active[1]?.standaloneAmount?.toFixed(2)).toBe('112.36'); // desi 3 -> key '3'

    const returned = result.allocation.returnedItems;
    expect(returned.map((item) => item.orderItemId)).toEqual(['a']);
    expect(returned[0]?.saleGross.toFixed(2)).toBe('100.00'); // half of 200.00
    expect(returned[0]?.standaloneAmount?.toFixed(2)).toBe('93.05'); // desi 1 x accepted 1 -> key '1'
  });

  it('prices the return at Barem table 1 when the order went out at table 1', () => {
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        items: [makeItem({ orderItemId: 'a', listGross: '150.00', unitDesi: '2' })],
      }),
      attributes: makeTrendyolAttributes({
        fastDelivery: true,
        agreedDeliveryDate: new Date('2026-09-10T20:59:00.000Z'),
        actualShipDate: new Date('2026-09-10T09:15:00.000Z'),
        items: [makeTrendyolItemAttributes({ orderItemId: 'a' })],
      }),
      reference: baremReturnsReference(),
      costs: [tryCogs('a', '40.00')],
      acceptedReturns: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    const shipping = result.lines.find((line) => line.type === ProfitLineType.SHIPPING);
    const returnShipping = result.lines.find(
      (line) => line.type === ProfitLineType.RETURN_SHIPPING,
    );
    // Both legs: table 1 band [0, 199.99] -> 38.74 net -> 46.49 gross.
    expect(shipping?.amount.gross.toFixed(2)).toBe('46.49');
    expect(shipping?.inputs.baremTier).toBe(BaremTier.TABLE_1);
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('46.49');
    expect(returnShipping?.inputs.baremTier).toBe(BaremTier.TABLE_1);
  });

  it('prices the return at the desi tariff when the order went out late at table 2', () => {
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        items: [makeItem({ orderItemId: 'a', listGross: '150.00', unitDesi: '2' })],
      }),
      attributes: makeTrendyolAttributes({
        fastDelivery: true,
        agreedDeliveryDate: new Date('2026-09-10T20:59:00.000Z'),
        actualShipDate: new Date('2026-09-11T08:00:00.000Z'),
        items: [makeTrendyolItemAttributes({ orderItemId: 'a' })],
      }),
      reference: baremReturnsReference(),
      costs: [tryCogs('a', '40.00')],
      acceptedReturns: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    const shipping = result.lines.find((line) => line.type === ProfitLineType.SHIPPING);
    const returnShipping = result.lines.find(
      (line) => line.type === ProfitLineType.RETURN_SHIPPING,
    );
    // Forward: table 2 band [0, 199.99] -> 73.33 net -> 88.00 gross.
    expect(shipping?.amount.gross.toFixed(2)).toBe('88.00');
    expect(shipping?.inputs.baremTier).toBe(BaremTier.TABLE_2);
    // Return: desi tariff key '2' -> 77.54 net -> 93.05 gross.
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('93.05');
    expect(returnShipping?.inputs.baremTier).toBeNull();
  });

  it('prices both legs of a seller-cargo-agreement order from its own tariff, never at Barem', () => {
    // The loader prices a seller-agreement order from the seller's own tariff (its
    // carrier's Barem bands are not consulted), so neither leg is priced at Barem even when
    // the order shipped on time with a fast-delivery promise.
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        items: [makeItem({ orderItemId: 'a', listGross: '150.00', unitDesi: '2' })],
      }),
      attributes: makeTrendyolAttributes({
        fastDelivery: true,
        agreedDeliveryDate: new Date('2026-09-10T20:59:00.000Z'),
        actualShipDate: new Date('2026-09-10T09:15:00.000Z'),
        usesSellerCargoAgreement: true,
        items: [makeTrendyolItemAttributes({ orderItemId: 'a' })],
      }),
      reference: trendyolReference({
        shipping: {
          ...baremReturnsReference().shipping,
          source: ShippingTariffSource.OWN_CONTRACT,
          ownTariff: { candidates: [makeOwnTariffVersion({ rows: { '2': '50.00' } })] },
        },
      }),
      costs: [tryCogs('a', '40.00')],
      acceptedReturns: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    const shipping = result.lines.find((line) => line.type === ProfitLineType.SHIPPING);
    const returnShipping = result.lines.find(
      (line) => line.type === ProfitLineType.RETURN_SHIPPING,
    );
    // Both legs: own tariff key '2' -> 50.00 net -> 60.00 gross, no Barem table.
    expect(result.issues).toEqual([]);
    expect(shipping?.amount.gross.toFixed(2)).toBe('60.00');
    expect(shipping?.inputs.tariffKind).toBe('OWN');
    expect(shipping?.inputs.baremTier).toBeNull();
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('60.00');
    expect(returnShipping?.inputs.tariffKind).toBe('OWN');
    expect(returnShipping?.inputs.baremTier).toBeNull();
    expect(result.pricedFromOwnTariff).toEqual({ shipping: true, returnShipping: true });
  });

  it('passes the selection rule without a level conflict', () => {
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        items: [
          makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1', quantity: 2 }),
          makeItem({ orderItemId: 'b', listGross: '150.00', unitDesi: '2' }),
        ],
      }),
      attributes: makeTrendyolAttributes({
        fastDelivery: true,
        items: [
          makeTrendyolItemAttributes({ orderItemId: 'a' }),
          makeTrendyolItemAttributes({ orderItemId: 'b' }),
        ],
      }),
      reference: trendyolReference(),
      costs: [tryCogs('a', '40.00'), tryCogs('b', '50.00')],
      acceptedReturns: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    expect(() => selectLines(result.lines, 'BEST_KNOWN')).not.toThrow();

    const statement = computeProfitStatement({
      lines: result.lines,
      view: 'BEST_KNOWN',
      settings: { includeStopaj: true, includeNegativeNetVat: true },
      isExportSale: false,
      isCancelled: false,
      isExcluded: false,
      returnedCostKeptGross: new Decimal(0),
      issues: result.issues,
    });
    expect(statement.netProfit).not.toBeNull();
  });

  it('leaves out only the service fee when the platform service definition is missing', () => {
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        items: [makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1' })],
      }),
      attributes: makeTrendyolAttributes({
        items: [makeTrendyolItemAttributes({ orderItemId: 'a' })],
      }),
      reference: trendyolReference({
        fees: { psfStandardNet: null, psfSameDayNet: null, psfVatRatePct: null },
      }),
      costs: [tryCogs('a', '40.00')],
      acceptedReturns: [],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    const types = result.lines.map((line) => line.type);
    expect(types).not.toContain(ProfitLineType.SERVICE_FEE);
    expect(types).toContain(ProfitLineType.SALE);
    expect(types).toContain(ProfitLineType.COMMISSION);
    expect(types).toContain(ProfitLineType.STOPPAGE);
    expect(types).toContain(ProfitLineType.SHIPPING);
    expect(result.issues).toEqual([]);
  });

  it('writes no line that needs a missing fee definition and does not throw', () => {
    // An order dated before every fee definition: platform service, stoppage, commission
    // VAT and shipping VAT are all unknown (the loader recorded REFERENCE_DATA_MISSING for
    // each). The sale, the seller cost and their return legs are still written.
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        items: [makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1' })],
      }),
      attributes: makeTrendyolAttributes({
        items: [makeTrendyolItemAttributes({ orderItemId: 'a' })],
      }),
      reference: trendyolReference({
        fees: {
          psfStandardNet: null,
          psfSameDayNet: null,
          psfVatRatePct: null,
          stoppageRatePct: null,
          commissionVatRatePct: null,
          shippingVatRatePct: null,
          returnShippingVatRatePct: null,
        },
      }),
      costs: [tryCogs('a', '40.00')],
      acceptedReturns: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    const types = result.lines.map((line) => line.type);
    for (const missing of [
      ProfitLineType.SERVICE_FEE,
      ProfitLineType.STOPPAGE,
      ProfitLineType.STOPPAGE_REFUND,
      ProfitLineType.COMMISSION,
      ProfitLineType.COMMISSION_REFUND,
      ProfitLineType.SHIPPING,
      ProfitLineType.RETURN_SHIPPING,
    ]) {
      expect(types).not.toContain(missing);
    }
    expect(types).toContain(ProfitLineType.SALE);
    expect(types).toContain(ProfitLineType.SALE_RETURN);
    expect(result.issues).toEqual([]);
    // No shipping VAT, so no standalone shipping weight either.
    expect(result.allocation.activeItems[0]?.standaloneAmount).toBeNull();
    expect(result.allocation.returnedItems[0]?.standaloneAmount).toBeNull();
  });

  it('writes no international service fee when its definition is missing on an export parcel', () => {
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        isExportSale: true,
        items: [makeItem({ orderItemId: 'a', listGross: '1000.00', unitDesi: '1' })],
      }),
      attributes: makeTrendyolAttributes({
        items: [makeTrendyolItemAttributes({ orderItemId: 'a' })],
      }),
      reference: trendyolReference({
        fees: { internationalServiceRatePct: null, internationalServiceVatRatePct: null },
      }),
      costs: [tryCogs('a', '40.00')],
      acceptedReturns: [],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    expect(result.lines.map((line) => line.type)).not.toContain(
      ProfitLineType.INTERNATIONAL_SERVICE_FEE,
    );
  });

  it('makes a not-recognized carrier not computable on both shipping legs with an accepted return', () => {
    // The outbound leg writes no line and the blocking CARRIER_NOT_RECOGNIZED issue; the
    // return leg writes no line either and records its own cause under the return prefix,
    // so each leg's cargo invoice can lift its own cause in the best-known view.
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        items: [makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1' })],
      }),
      attributes: makeTrendyolAttributes({
        items: [makeTrendyolItemAttributes({ orderItemId: 'a' })],
      }),
      reference: trendyolReference({
        shipping: {
          carrier: null,
          orderCarrierOutcome: { kind: 'not-recognized', providerName: 'Alternative Delivery' },
        },
      }),
      costs: [tryCogs('a', '40.00')],
      acceptedReturns: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    expect(result.issues).toEqual([
      {
        code: ProfitIssueCode.CARRIER_NOT_RECOGNIZED,
        orderItemId: null,
        detail: 'Alternative Delivery',
      },
      {
        code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
        orderItemId: null,
        detail: 'RETURN_CARRIER_NOT_RECOGNIZED',
      },
    ]);
    const shippingLegs = result.lines.filter(
      (line) =>
        line.type === ProfitLineType.SHIPPING || line.type === ProfitLineType.RETURN_SHIPPING,
    );
    expect(shippingLegs).toEqual([]);

    const statement = computeProfitStatement({
      lines: result.lines,
      view: 'BEST_KNOWN',
      settings: { includeStopaj: true, includeNegativeNetVat: true },
      isExportSale: false,
      isCancelled: false,
      isExcluded: false,
      returnedCostKeptGross: new Decimal(0),
      issues: result.issues,
    });
    expect(statement.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(statement.netProfit).toBeNull();
  });

  it('computes a seller-cargo order with a not-recognized carrier from its own tariff', () => {
    // Design 6.13: a seller-agreement order (Alternative Delivery included) is priced from
    // the seller's own tariff, which never consults the carrier, so the not-recognized
    // carrier rule never applies: a priced SHIPPING line, no issue, an estimated profit.
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        items: [makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1' })],
      }),
      attributes: makeTrendyolAttributes({
        usesSellerCargoAgreement: true,
        items: [makeTrendyolItemAttributes({ orderItemId: 'a' })],
      }),
      reference: trendyolReference({
        shipping: {
          source: ShippingTariffSource.OWN_CONTRACT,
          ownTariff: { candidates: [makeOwnTariffVersion({ rows: { '1': '40.00' } })] },
          carrier: null,
          orderCarrierOutcome: { kind: 'not-recognized', providerName: 'Alternative Delivery' },
        },
      }),
      costs: [tryCogs('a', '40.00')],
      acceptedReturns: [],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    expect(result.issues).toEqual([]);
    const shipping = result.lines.find((line) => line.type === ProfitLineType.SHIPPING);
    // Own tariff key '1' -> 40.00 net -> 48.00 gross.
    expect(shipping?.amount.gross.toFixed(2)).toBe('48.00');
    expect(shipping?.inputs.tariffKind).toBe('OWN');

    const statement = computeProfitStatement({
      lines: result.lines,
      view: 'BEST_KNOWN',
      settings: { includeStopaj: true, includeNegativeNetVat: true },
      isExportSale: false,
      isCancelled: false,
      isExcluded: false,
      returnedCostKeptGross: new Decimal(0),
      issues: result.issues,
    });
    expect(statement.status).toBe(ProfitStatus.ESTIMATED);
    expect(statement.netProfit).not.toBeNull();
  });

  it('gives an export parcel no service fee and no stoppage but the international service fee', () => {
    const result = estimateTrendyolParcel({
      snapshot: makeParcel({
        isExportSale: true,
        items: [makeItem({ orderItemId: 'a', listGross: '1000.00', unitDesi: '1' })],
      }),
      attributes: makeTrendyolAttributes({
        items: [makeTrendyolItemAttributes({ orderItemId: 'a' })],
      }),
      reference: trendyolReference(),
      costs: [tryCogs('a', '400.00')],
      acceptedReturns: [],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    const types = result.lines.map((line) => line.type);
    expect(types).toContain(ProfitLineType.INTERNATIONAL_SERVICE_FEE);
    expect(types).not.toContain(ProfitLineType.SERVICE_FEE);
    expect(types).not.toContain(ProfitLineType.STOPPAGE);

    const intl = result.lines.find(
      (line) => line.type === ProfitLineType.INTERNATIONAL_SERVICE_FEE,
    );
    expect(intl?.amount.gross.toFixed(2)).toBe('60.00'); // 6% of 1000.00
  });
});

describe('estimateTrendyolParcel own tariff legs', () => {
  function parcelInput(
    reference: ReturnType<typeof trendyolReference>,
  ): Parameters<typeof estimateTrendyolParcel>[0] {
    return {
      snapshot: makeParcel({
        items: [makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1', quantity: 2 })],
      }),
      attributes: makeTrendyolAttributes({
        items: [makeTrendyolItemAttributes({ orderItemId: 'a' })],
      }),
      reference,
      costs: [],
      acceptedReturns: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    };
  }

  it('says per leg whether the own tariff priced it', () => {
    const own = estimateTrendyolParcel(
      parcelInput(
        trendyolReference({
          shipping: {
            source: ShippingTariffSource.OWN_CONTRACT,
            ownTariff: {
              candidates: [makeOwnTariffVersion({ version: 1, rows: { '2': '45.00' } })],
            },
          },
        }),
      ),
    );
    // The outbound key '2' is priced; the return key '1' is not in the table.
    expect(own.pricedFromOwnTariff).toEqual({ shipping: true, returnShipping: false });

    const trendyol = estimateTrendyolParcel(parcelInput(trendyolReference()));
    expect(trendyol.pricedFromOwnTariff).toEqual({ shipping: false, returnShipping: false });
  });
});

describe('estimateTrendyolParcel own tariff pinning', () => {
  it('keeps a priced order identical when a later version clears or replaces the table', () => {
    // Review focus 1 at the pure level: two items, a partial return. Version 1 (in force
    // at the day end) prices every key the order needs, so a later version, cleared or
    // with other prices and extra rows, moves neither the amounts nor the allocation basis.
    const pricing = makeOwnTariffVersion({
      version: 1,
      rows: { '1': '30.00', '2': '40.00', '3': '55.00' },
    });
    const run = (
      candidates: readonly ReturnType<typeof makeOwnTariffVersion>[],
    ): ReturnType<typeof estimateTrendyolParcel> =>
      estimateTrendyolParcel({
        snapshot: makeParcel({
          items: [
            makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1', quantity: 2 }),
            makeItem({ orderItemId: 'b', listGross: '150.00', unitDesi: '1' }),
          ],
        }),
        attributes: makeTrendyolAttributes({
          items: [
            makeTrendyolItemAttributes({ orderItemId: 'a' }),
            makeTrendyolItemAttributes({ orderItemId: 'b' }),
          ],
        }),
        reference: trendyolReference({
          shipping: { source: ShippingTariffSource.OWN_CONTRACT, ownTariff: { candidates } },
        }),
        costs: [],
        acceptedReturns: [{ orderItemId: 'a', acceptedQuantity: 1 }],
        cutovers: NO_PROFIT_RULE_CUTOVERS,
      });

    const alone = run([pricing]);
    const cleared = run([pricing, makeOwnTariffVersion({ version: 2, rows: {} })]);
    const replaced = run([
      pricing,
      makeOwnTariffVersion({
        version: 2,
        rows: { '1': '10.00', '2': '20.00', '3': '25.00', '4': '99.00' },
      }),
    ]);

    expect(alone.pricedFromOwnTariff).toEqual({ shipping: true, returnShipping: true });
    // Outbound key '3' -> 55.00 net -> 66.00 gross; return key '1' -> 30.00 -> 36.00.
    expect(
      alone.lines.find((line) => line.type === ProfitLineType.SHIPPING)?.amount.gross.toFixed(2),
    ).toBe('66.00');
    expect(
      alone.lines
        .find((line) => line.type === ProfitLineType.RETURN_SHIPPING)
        ?.amount.gross.toFixed(2),
    ).toBe('36.00');
    expect(alone.allocation.activeItems.map((item) => item.standaloneAmount?.toFixed(2))).toEqual([
      '48.00',
      '36.00',
    ]);
    for (const other of [cleared, replaced]) {
      expect(other.lines).toEqual(alone.lines);
      expect(other.allocation).toEqual(alone.allocation);
      expect(other.issues).toEqual(alone.issues);
    }
  });
});

describe('estimateTrendyolParcel with an extra expense charged once per order', () => {
  // makeParcel's default order date is on the Istanbul business day 2026-10-28.
  const RULE_IN_FORCE = perOrderExpenseCutoversFrom(getBusinessDayRangeOfDate('2026-10-28').start);
  /** The return cost rule from the same day, on top of the per-order expense rule. */
  const RETURN_RULE_IN_FORCE = returnRuleCutoversFrom(
    getBusinessDayRangeOfDate('2026-10-28').start,
    RULE_IN_FORCE,
  );

  /** An extra expense of `amountGross` with the given basis, at 20 % VAT. */
  function extraExpense(
    profileId: string,
    amountGross: string,
    chargeBasis: CostChargeBasis,
  ): ItemCostProfileInput {
    return {
      profileId,
      linkQuantity: 1,
      versions: [
        {
          id: `${profileId}-v1`,
          quickAmount: false,
          type: CostProfileType.OTHER,
          chargeBasis,
          effectiveFrom: new Date('2026-01-01T00:00:00Z'),
          versionNumber: 1,
          amountGross: new Decimal(amountGross),
          vatRatePct: new Decimal('20'),
          archivedAt: null,
        },
      ],
    };
  }

  /** A purchase cost, a gift card of 1.00 per unit and a bag of 4.00 per order. */
  function costsOf(orderItemId: string, purchaseGross: string): ItemCostInput {
    return {
      orderItemId,
      profiles: [
        ...tryCogs(orderItemId, purchaseGross).profiles,
        extraExpense('card', '1.00', CostChargeBasis.PER_UNIT),
        extraExpense('bag', '4.00', CostChargeBasis.PER_ORDER),
      ],
    };
  }

  /** An order of item a (5 units, 45.00 each) and item b (1 unit, 30.00). */
  function estimate(params: {
    readonly isCancelled?: boolean;
    readonly isExportSale?: boolean;
    readonly orderDate?: Date;
    readonly returned?: { readonly a: number; readonly b: number };
    readonly cutovers?: ProfitRuleCutovers;
  }): ReturnType<typeof estimateTrendyolParcel> {
    const returned = params.returned ?? { a: 0, b: 0 };
    return estimateTrendyolParcel({
      snapshot: makeParcel({
        isCancelled: params.isCancelled ?? false,
        isExportSale: params.isExportSale ?? false,
        orderDate: params.orderDate,
        items: [
          makeItem({ orderItemId: 'a', listGross: '500.00', quantity: 5 }),
          makeItem({ orderItemId: 'b', listGross: '100.00' }),
        ],
      }),
      attributes: makeTrendyolAttributes({
        items: [
          makeTrendyolItemAttributes({ orderItemId: 'a' }),
          makeTrendyolItemAttributes({ orderItemId: 'b' }),
        ],
      }),
      reference: trendyolReference(),
      costs: [costsOf('a', '45.00'), costsOf('b', '30.00')],
      acceptedReturns: [
        { orderItemId: 'a', acceptedQuantity: returned.a },
        { orderItemId: 'b', acceptedQuantity: returned.b },
      ].filter((entry) => entry.acceptedQuantity > 0),
      cutovers: params.cutovers ?? RULE_IN_FORCE,
    });
  }

  /** The best-known statement of an estimate, a negative net VAT included. */
  function statementOf(
    result: ReturnType<typeof estimateTrendyolParcel>,
    isExportSale = false,
  ): ProfitStatement {
    return computeProfitStatement({
      lines: result.lines,
      view: 'BEST_KNOWN',
      settings: { includeStopaj: true, includeNegativeNetVat: true },
      isExportSale,
      isCancelled: false,
      isExcluded: false,
      returnedCostKeptGross: result.returnedCostKeptGross,
      issues: result.issues,
    });
  }

  /** The lines of one type as [item, gross, VAT, the returned line type if any]. */
  function linesOf(
    result: ReturnType<typeof estimateTrendyolParcel>,
    type: ProfitLineType,
  ): unknown[][] {
    return result.lines
      .filter((line) => line.type === type)
      .map((line) => [
        line.orderItemId,
        line.amount.gross.toFixed(2),
        line.amount.vat.toFixed(2),
        line.inputs.returnOf ?? null,
      ]);
  }

  const BAG_LINE = [null, '4.00', '0.67', null];

  it('a cancelled parcel with a per-order profile writes no line', () => {
    expect(estimate({ isCancelled: true }).lines).toEqual([]);
  });

  it('a partial return writes no COST_RETURN for the per-order line', () => {
    const result = estimate({ returned: { a: 2, b: 0 } });

    expect(linesOf(result, ProfitLineType.SELLER_ORDER_EXPENSE)).toEqual([BAG_LINE]);
    expect(linesOf(result, ProfitLineType.COST_RETURN)).toEqual([
      ['a', '90.00', '15.00', ProfitLineType.COST_COGS],
      ['a', '2.00', '0.33', ProfitLineType.COST_OTHER],
    ]);
  });

  it('a full return writes no COST_RETURN for the per-order line', () => {
    const result = estimate({ returned: { a: 5, b: 1 } });

    expect(linesOf(result, ProfitLineType.SELLER_ORDER_EXPENSE)).toEqual([BAG_LINE]);
    expect(linesOf(result, ProfitLineType.COST_RETURN)).toEqual([
      ['a', '225.00', '37.50', ProfitLineType.COST_COGS],
      ['a', '5.00', '0.83', ProfitLineType.COST_OTHER],
      ['b', '30.00', '5.00', ProfitLineType.COST_COGS],
      ['b', '1.00', '0.17', ProfitLineType.COST_OTHER],
    ]);

    // What is left of the cost is the bag alone, and it gives no return on cost.
    const statement = statementOf(result);
    expect(statement.costGross.toFixed(2)).toBe('4.00');
    expect(statement.netProfit).not.toBeNull();
    expect(statement.costMarkupPct).toBeNull();
  });

  describe('under the return cost rule', () => {
    const CARD_LINES = [
      ['a', '5.00', '0.83', null],
      ['b', '1.00', '0.17', null],
    ];

    it('a partial return takes back only the purchase cost', () => {
      const result = estimate({ returned: { a: 2, b: 0 }, cutovers: RETURN_RULE_IN_FORCE });

      expect(linesOf(result, ProfitLineType.COST_RETURN)).toEqual([
        ['a', '90.00', '15.00', ProfitLineType.COST_COGS],
      ]);
      expect(linesOf(result, ProfitLineType.COST_OTHER)).toEqual(CARD_LINES);
      expect(linesOf(result, ProfitLineType.SELLER_ORDER_EXPENSE)).toEqual([BAG_LINE]);
      expect(result.returnedCostKeptGross.toFixed(2)).toBe('2.00');
    });

    it('a full return leaves the per-unit extras and the bag, and no return on cost', () => {
      const result = estimate({ returned: { a: 5, b: 1 }, cutovers: RETURN_RULE_IN_FORCE });

      expect(linesOf(result, ProfitLineType.COST_RETURN)).toEqual([
        ['a', '225.00', '37.50', ProfitLineType.COST_COGS],
        ['b', '30.00', '5.00', ProfitLineType.COST_COGS],
      ]);
      expect(linesOf(result, ProfitLineType.COST_OTHER)).toEqual(CARD_LINES);
      expect(linesOf(result, ProfitLineType.SELLER_ORDER_EXPENSE)).toEqual([BAG_LINE]);
      expect(result.returnedCostKeptGross.toFixed(2)).toBe('6.00');

      const statement = statementOf(result);
      expect(statement.costGross.toFixed(2)).toBe('10.00');
      expect(statement.netProfit).not.toBeNull();
      expect(statement.costMarkupPct).toBeNull();
    });

    it('one item fully returned and the other kept keeps the return on cost', () => {
      const result = estimate({ returned: { a: 5, b: 0 }, cutovers: RETURN_RULE_IN_FORCE });

      expect(linesOf(result, ProfitLineType.COST_RETURN)).toEqual([
        ['a', '225.00', '37.50', ProfitLineType.COST_COGS],
      ]);
      const statement = statementOf(result);
      expect(statement.costGross.toFixed(2)).toBe('40.00');
      expect(statement.costMarkupPct).not.toBeNull();
    });

    it('a link quantity of 3 is returned by the unit', () => {
      const result = estimateTrendyolParcel({
        snapshot: makeParcel({
          items: [makeItem({ orderItemId: 'c', listGross: '200.00', quantity: 2 })],
        }),
        attributes: makeTrendyolAttributes({
          items: [makeTrendyolItemAttributes({ orderItemId: 'c' })],
        }),
        reference: trendyolReference(),
        costs: [
          {
            orderItemId: 'c',
            profiles: [
              ...tryCogs('c', '15.00').profiles.map((profile) => ({ ...profile, linkQuantity: 3 })),
              extraExpense('card', '1.00', CostChargeBasis.PER_UNIT),
            ],
          },
        ],
        acceptedReturns: [{ orderItemId: 'c', acceptedQuantity: 1 }],
        cutovers: RETURN_RULE_IN_FORCE,
      });

      // 15.00 x 3 pieces x 2 units; one of the two units came back.
      expect(linesOf(result, ProfitLineType.COST_COGS)).toEqual([['c', '90.00', '15.00', null]]);
      expect(linesOf(result, ProfitLineType.COST_RETURN)).toEqual([
        ['c', '45.00', '7.50', ProfitLineType.COST_COGS],
      ]);
      expect(linesOf(result, ProfitLineType.COST_OTHER)).toEqual([['c', '2.00', '0.33', null]]);
      expect(result.returnedCostKeptGross.toFixed(2)).toBe('1.00');
    });

    it('a cost return carries the version id of the line it takes back', () => {
      const result = estimateTrendyolParcel({
        snapshot: makeParcel({
          items: [makeItem({ orderItemId: 'c', listGross: '200.00', quantity: 2 })],
        }),
        attributes: makeTrendyolAttributes({
          items: [makeTrendyolItemAttributes({ orderItemId: 'c' })],
        }),
        reference: trendyolReference(),
        costs: [
          {
            orderItemId: 'c',
            profiles: [
              ...tryCogs('c', '4.50').profiles.map((profile) => ({ ...profile, linkQuantity: 10 })),
              extraExpense('card', '1.00', CostChargeBasis.PER_UNIT),
            ],
          },
        ],
        acceptedReturns: [{ orderItemId: 'c', acceptedQuantity: 1 }],
        cutovers: RETURN_RULE_IN_FORCE,
      });

      expect(linesOf(result, ProfitLineType.COST_RETURN)).toEqual([
        ['c', '45.00', '7.50', ProfitLineType.COST_COGS],
      ]);
      const costReturn = result.lines.find((line) => line.type === ProfitLineType.COST_RETURN);
      expect(costReturn?.inputs).toEqual({
        returnOf: ProfitLineType.COST_COGS,
        profileId: 'cogs-c',
        versionId: 'cogs-c-v1',
        versionEffectiveFrom: new Date('2026-01-01T00:00:00Z').toISOString(),
      });
    });

    describe('from the day after the default order day', () => {
      const RETURN_RULE_NEXT_DAY = returnRuleCutoversFrom(
        getBusinessDayRangeOfDate('2026-10-29').start,
        RULE_IN_FORCE,
      );

      it('an order of 23:59:59 the day before keeps the old rule', () => {
        const result = estimate({
          orderDate: new Date('2026-10-28T20:59:59Z'),
          returned: { a: 2, b: 0 },
          cutovers: RETURN_RULE_NEXT_DAY,
        });

        expect(linesOf(result, ProfitLineType.COST_RETURN)).toEqual([
          ['a', '90.00', '15.00', ProfitLineType.COST_COGS],
          ['a', '2.00', '0.33', ProfitLineType.COST_OTHER],
        ]);
        expect(result.returnedCostKeptGross.toFixed(2)).toBe('0.00');
      });

      it('an order of 00:00:00 on the cutover day follows the rule', () => {
        const result = estimate({
          orderDate: new Date('2026-10-28T21:00:00Z'),
          returned: { a: 2, b: 0 },
          cutovers: RETURN_RULE_NEXT_DAY,
        });

        expect(linesOf(result, ProfitLineType.COST_RETURN)).toEqual([
          ['a', '90.00', '15.00', ProfitLineType.COST_COGS],
        ]);
        expect(result.returnedCostKeptGross.toFixed(2)).toBe('2.00');
      });
    });

    it.each([
      ['with the rule in force', RETURN_RULE_IN_FORCE],
      ['without it', RULE_IN_FORCE],
    ])('an export return writes no cost return and keeps nothing, %s', (_label, cutovers) => {
      const result = estimate({ isExportSale: true, returned: { a: 5, b: 1 }, cutovers });

      expect(linesOf(result, ProfitLineType.COST_RETURN)).toEqual([]);
      expect(linesOf(result, ProfitLineType.COST_OTHER)).toEqual(CARD_LINES);
      expect(result.returnedCostKeptGross.toFixed(2)).toBe('0.00');

      // The whole cost is still there, so a full return leaves the return on cost in place.
      const statement = statementOf(result, true);
      expect(statement.costGross.toFixed(2)).toBe('265.00');
      expect(statement.costMarkupPct).not.toBeNull();
    });
  });
});
