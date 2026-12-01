import { Decimal } from 'decimal.js';
import {
  BaremTier,
  ProfitIssueCode,
  ProfitLineCertainty,
  ProfitLineLevel,
  ProfitLineSource,
  ProfitLineType,
  ShippingTariffSource,
} from '@pazarsync/db/enums';
import { describe, expect, it } from 'vitest';

import { InvalidParcelSnapshotError } from '../../../core/parcel-snapshot';
import { type ProfitLine } from '../../../core/profit-line';
import { type OwnTariffVersionInput } from '../../../core/shipping/own-tariff-version';
import { makeItem, makeParcel } from '../../../__tests__/fixtures/parcel-builders';
import {
  makeOwnTariffVersion,
  trendyolReference,
  twoTierBaremBands,
} from '../../../__tests__/fixtures/trendyol-reference';
import { makeLine } from '../../../__tests__/helpers/make-profit-line';
import { CARRIER_NOT_RECOGNIZED_REASON } from '../estimate-shipping';
import { estimateReturnLines } from '../estimate-returns';

function lineOfType(lines: readonly ProfitLine[], type: ProfitLineType): ProfitLine | undefined {
  return lines.find((line) => line.type === type);
}

describe('estimateReturnLines', () => {
  it('estimates the full domestic return legs', () => {
    const snapshot = makeParcel({
      items: [
        makeItem({ orderItemId: 'a', listGross: '491.28', saleVatRatePct: '10', unitDesi: '1' }),
      ],
    });

    const { lines, issues, returnedItems } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [
        makeLine({
          type: ProfitLineType.COMMISSION,
          gross: '93.34',
          vat: '15.56',
          orderItemId: 'a',
        }),
      ],
      costLines: [
        makeLine({
          type: ProfitLineType.COST_COGS,
          gross: '233.00',
          vat: '21.18',
          orderItemId: 'a',
        }),
      ],
      reference: trendyolReference(),
    });

    expect(issues).toEqual([]);
    expect(lines.map((line) => line.type)).toEqual([
      ProfitLineType.SALE_RETURN,
      ProfitLineType.COMMISSION_REFUND,
      ProfitLineType.COST_RETURN,
      ProfitLineType.STOPPAGE_REFUND,
      ProfitLineType.RETURN_SHIPPING,
    ]);

    const saleReturn = lineOfType(lines, ProfitLineType.SALE_RETURN);
    expect(saleReturn?.level).toBe(ProfitLineLevel.ITEM);
    expect(saleReturn?.orderItemId).toBe('a');
    expect(saleReturn?.certainty).toBe(ProfitLineCertainty.ESTIMATE);
    expect(saleReturn?.source).toBe(ProfitLineSource.RULE);
    expect(saleReturn?.amount.gross.toFixed(2)).toBe('491.28');
    expect(saleReturn?.amount.vat.toFixed(2)).toBe('44.66');
    expect(saleReturn?.vatRatePct?.toString()).toBe('10');

    const commissionRefund = lineOfType(lines, ProfitLineType.COMMISSION_REFUND);
    expect(commissionRefund?.amount.gross.toFixed(2)).toBe('93.34');
    expect(commissionRefund?.amount.vat.toFixed(2)).toBe('15.56');

    const costReturn = lineOfType(lines, ProfitLineType.COST_RETURN);
    expect(costReturn?.amount.gross.toFixed(2)).toBe('233.00');
    expect(costReturn?.amount.vat.toFixed(2)).toBe('21.18');

    const stoppageRefund = lineOfType(lines, ProfitLineType.STOPPAGE_REFUND);
    expect(stoppageRefund?.orderItemId).toBe('a');
    expect(stoppageRefund?.amount.gross.toFixed(2)).toBe('4.47');
    expect(stoppageRefund?.amount.vat.toFixed(2)).toBe('0.00');

    const returnShipping = lineOfType(lines, ProfitLineType.RETURN_SHIPPING);
    expect(returnShipping?.level).toBe(ProfitLineLevel.PARCEL);
    expect(returnShipping?.orderItemId).toBeNull();
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('93.05');
    expect(returnShipping?.amount.vat.toFixed(2)).toBe('15.51');
    expect(returnShipping?.inputs).toEqual({
      desi: '1',
      tariffKind: 'DESI',
      carrierCode: 'TEXMP',
      baremTier: null,
    });

    expect(returnedItems).toHaveLength(1);
    expect(returnedItems[0]?.orderItemId).toBe('a');
    expect(returnedItems[0]?.saleGross.toFixed(2)).toBe('491.28');
    expect(returnedItems[0]?.standaloneAmount?.toFixed(2)).toBe('93.05');
  });

  it('does not apply Barem to the return shipping even for a fast-delivery basket', () => {
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '150.00', unitDesi: '2' })],
    });

    const { lines } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference(),
    });

    // desi 2 -> key '2' -> net 77.54 -> gross 93.05, NOT the in-band Barem price.
    const returnShipping = lineOfType(lines, ProfitLineType.RETURN_SHIPPING);
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('93.05');
    expect(returnShipping?.inputs.tariffKind).toBe('DESI');
  });

  it('writes no return shipping and a blocking return issue for a not-recognized Trendyol-agreement carrier', () => {
    // Consistent with the forward leg: a not-recognized carrier on an order shipped under
    // Trendyol's agreement cannot be priced, so the return leg writes no line (never a zero
    // that reads as a known cost) and records why, under the return prefix so a return
    // cargo invoice lifts it in the best-known view.
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '150.00', unitDesi: '2' })],
    });

    const { lines, issues } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference({
        shipping: {
          carrier: null,
          orderCarrierOutcome: { kind: 'not-recognized', providerName: 'Yeni Kargo' },
        },
      }),
    });

    expect(lineOfType(lines, ProfitLineType.RETURN_SHIPPING)).toBeUndefined();
    expect(issues).toEqual([
      {
        code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
        orderItemId: null,
        detail: 'RETURN_CARRIER_NOT_RECOGNIZED',
      },
    ]);
  });

  it('keeps the zero return-shipping estimate of a seller-cargo-agreement order with a not-recognized carrier', () => {
    // Design 6.13: a seller-cargo-agreement order is exempt from the not-recognized carrier
    // rule, so until its own tariff prices it (PR-6) the return keeps a zero line recording
    // why, and no issue.
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '150.00', unitDesi: '2' })],
    });

    const { lines, issues } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: true,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference({
        shipping: {
          carrier: null,
          orderCarrierOutcome: { kind: 'not-recognized', providerName: 'Alternative Delivery' },
        },
      }),
    });

    expect(issues).toEqual([]);
    const returnShipping = lineOfType(lines, ProfitLineType.RETURN_SHIPPING);
    expect(returnShipping?.level).toBe(ProfitLineLevel.PARCEL);
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('0.00');
    expect(returnShipping?.inputs).toEqual({
      reason: CARRIER_NOT_RECOGNIZED_REASON,
      providerName: 'Alternative Delivery',
    });
  });

  it('still blocks on a not-recognized Trendyol-agreement carrier while the return shipping VAT is unknown', () => {
    // The carrier check runs before the unknown-VAT check: a missing SHIPPING definition
    // (recorded by the loader) must not hide the return leg's own blocking cause.
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '150.00', unitDesi: '2' })],
    });

    const { lines, issues } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference({
        fees: { returnShippingVatRatePct: null },
        shipping: {
          carrier: null,
          orderCarrierOutcome: { kind: 'not-recognized', providerName: 'Yeni Kargo' },
        },
      }),
    });

    expect(lineOfType(lines, ProfitLineType.RETURN_SHIPPING)).toBeUndefined();
    expect(issues).toEqual([
      {
        code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
        orderItemId: null,
        detail: 'RETURN_CARRIER_NOT_RECOGNIZED',
      },
    ]);
  });

  it('writes neither a line nor an issue for a seller-cargo-agreement order with a not-recognized carrier while the return shipping VAT is unknown', () => {
    // The exempt order keeps no zero line without a VAT rate to write it with, and gets no
    // issue of its own: the loader already recorded the missing SHIPPING definition.
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '150.00', unitDesi: '2' })],
    });

    const { lines, issues } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: true,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference({
        fees: { returnShippingVatRatePct: null },
        shipping: {
          carrier: null,
          orderCarrierOutcome: { kind: 'not-recognized', providerName: 'Alternative Delivery' },
        },
      }),
    });

    expect(lineOfType(lines, ProfitLineType.RETURN_SHIPPING)).toBeUndefined();
    expect(issues).toEqual([]);
  });

  it('prices the return of a not-recognized carrier on an own-contract store from its own tariff', () => {
    // An own-contract store never consults the carrier: the return is priced from the
    // seller's own desi tariff, with no issue.
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '150.00', unitDesi: '2' })],
    });

    const { lines, issues } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference({
        shipping: {
          source: ShippingTariffSource.OWN_CONTRACT,
          carrier: null,
          ownTariff: { candidates: [makeOwnTariffVersion({ rows: { '2': '50.00' } })] },
          orderCarrierOutcome: { kind: 'not-recognized', providerName: 'Yeni Kargo' },
        },
      }),
    });

    expect(issues).toEqual([]);
    const returnShipping = lineOfType(lines, ProfitLineType.RETURN_SHIPPING);
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('60.00');
    expect(returnShipping?.inputs.tariffKind).toBe('OWN');
  });

  it('reports RETURN_NO_TARIFF_VERSION when the carrier has no version in force', () => {
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '150.00', unitDesi: '2' })],
    });

    const { lines, issues } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference({
        shipping: {
          carrier: {
            code: 'TEXMP',
            supportsBarem: false,
            maxBaremDesi: new Decimal('0'),
            baremAppliesToReturns: false,
          },
          desiTariffNet: new Map(),
          baremBands: [],
          tariffVersionMissing: true,
        },
      }),
    });

    expect(lineOfType(lines, ProfitLineType.RETURN_SHIPPING)).toBeUndefined();
    expect(issues).toEqual([
      {
        code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
        orderItemId: null,
        detail: 'RETURN_NO_TARIFF_VERSION',
      },
    ]);
  });

  it('prorates a partial return', () => {
    // Review focus 4: the return legs scale by the accepted quantity ratio.
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1', quantity: 2 })],
    });

    const { lines } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference(),
    });

    const saleReturn = lineOfType(lines, ProfitLineType.SALE_RETURN);
    expect(saleReturn?.amount.gross.toFixed(2)).toBe('100.00');
  });

  it('refunds only the accepted share of the effective commission', () => {
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1', quantity: 2 })],
    });

    const { lines } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [
        makeLine({
          type: ProfitLineType.COMMISSION,
          gross: '40.00',
          vat: '6.67',
          orderItemId: 'a',
        }),
      ],
      costLines: [],
      reference: trendyolReference(),
    });

    const commissionRefund = lineOfType(lines, ProfitLineType.COMMISSION_REFUND);
    expect(commissionRefund?.amount.gross.toFixed(2)).toBe('20.00');
    expect(commissionRefund?.inputs.ratio).toBe('0.5');
  });

  it('lists only the returned items for return-leg allocation', () => {
    const snapshot = makeParcel({
      items: [
        makeItem({ orderItemId: 'a', listGross: '491.28', saleVatRatePct: '10', unitDesi: '1' }),
        makeItem({ orderItemId: 'b', listGross: '380.47', saleVatRatePct: '10', unitDesi: '3' }),
      ],
    });

    const { lines, returnedItems } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference(),
    });

    expect(returnedItems).toHaveLength(1);
    expect(returnedItems[0]?.orderItemId).toBe('a');
    expect(returnedItems[0]?.saleGross.toFixed(2)).toBe('491.28');
    expect(returnedItems[0]?.standaloneAmount?.toFixed(2)).toBe('93.05');

    const returnShipping = lineOfType(lines, ProfitLineType.RETURN_SHIPPING);
    expect(returnShipping?.inputs.desi).toBe('1');
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('93.05');
  });

  it('charges the overseas return operation fee instead on an export parcel', () => {
    const snapshot = makeParcel({
      isExportSale: true,
      items: [
        makeItem({ orderItemId: 'a', listGross: '1000.00', saleVatRatePct: '20' }),
        makeItem({ orderItemId: 'b', listGross: '2500.00', saleVatRatePct: '20' }),
      ],
    });

    const { lines, returnedItems } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [
        { orderItemId: 'a', acceptedQuantity: 1 },
        { orderItemId: 'b', acceptedQuantity: 1 },
      ],
      commissionLines: [
        makeLine({ type: ProfitLineType.COMMISSION, gross: '190.00', orderItemId: 'a' }),
        makeLine({ type: ProfitLineType.COMMISSION, gross: '475.00', orderItemId: 'b' }),
      ],
      costLines: [],
      reference: trendyolReference(),
    });

    expect(lines.map((line) => line.type)).toEqual([
      ProfitLineType.INTERNATIONAL_OPERATION_FEE,
      ProfitLineType.INTERNATIONAL_OPERATION_FEE,
    ]);

    const first = lines[0];
    expect(first?.level).toBe(ProfitLineLevel.ITEM);
    expect(first?.orderItemId).toBe('a');
    expect(first?.certainty).toBe(ProfitLineCertainty.ESTIMATE);
    expect(first?.source).toBe(ProfitLineSource.RULE);
    expect(first?.amount.gross.toFixed(2)).toBe('283.50');
    expect(first?.amount.vat.toFixed(2)).toBe('0.00');
    expect(first?.vatRatePct?.toString()).toBe('0');
    expect(first?.inputs).toEqual({ ratePct: '35', vatAssumption: 'ZERO' });

    const second = lines[1];
    expect(second?.orderItemId).toBe('b');
    expect(second?.amount.gross.toFixed(2)).toBe('607.50');
    expect(second?.inputs).toEqual({ ratePct: '30', vatAssumption: 'ZERO' });

    expect(returnedItems).toHaveLength(2);
    expect(returnedItems[0]?.saleGross.toFixed(2)).toBe('1000.00');
    expect(returnedItems[0]?.standaloneAmount).toBeNull();
    expect(returnedItems[1]?.saleGross.toFixed(2)).toBe('2500.00');
    expect(returnedItems[1]?.standaloneAmount).toBeNull();
  });

  it('records missing reference data instead of throwing when no overseas return tier matches', () => {
    // Only item 'b' falls outside every tier: it gets no operation fee line and a blocking
    // REFERENCE_DATA_MISSING issue, while item 'a' is still priced and both stay in the
    // returned-item set for allocation.
    const snapshot = makeParcel({
      isExportSale: true,
      items: [
        makeItem({ orderItemId: 'a', listGross: '1000.00', saleVatRatePct: '20' }),
        makeItem({ orderItemId: 'b', listGross: '2500.00', saleVatRatePct: '20' }),
      ],
    });

    const { lines, issues, returnedItems } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [
        { orderItemId: 'a', acceptedQuantity: 1 },
        { orderItemId: 'b', acceptedQuantity: 1 },
      ],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference({
        fees: {
          overseasReturnTiers: [
            {
              minUnitSaleGross: new Decimal('0.00'),
              maxUnitSaleGross: new Decimal('2000.00'),
              ratePct: new Decimal('35'),
            },
          ],
        },
      }),
    });

    expect(lines.map((line) => line.orderItemId)).toEqual(['a']);
    expect(issues).toEqual([
      {
        code: ProfitIssueCode.REFERENCE_DATA_MISSING,
        orderItemId: 'b',
        detail: 'EXPORT_RETURN_TIER',
      },
    ]);
    expect(returnedItems.map((item) => item.orderItemId)).toEqual(['a', 'b']);
  });

  it('writes no overseas return fee while the commission VAT is unknown', () => {
    // A missing COMMISSION_INVOICE definition (the loader recorded REFERENCE_DATA_MISSING)
    // leaves the order without a commission line, so the fee base (sale minus commission)
    // cannot be known; reading the absent commission as zero would overstate the fee.
    const snapshot = makeParcel({
      isExportSale: true,
      items: [
        makeItem({ orderItemId: 'a', listGross: '1000.00', saleVatRatePct: '20' }),
        makeItem({ orderItemId: 'b', listGross: '2500.00', saleVatRatePct: '20' }),
      ],
    });

    const { lines, issues, returnedItems } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [
        { orderItemId: 'a', acceptedQuantity: 1 },
        { orderItemId: 'b', acceptedQuantity: 1 },
      ],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference({ fees: { commissionVatRatePct: null } }),
    });

    expect(lines).toEqual([]);
    expect(issues).toEqual([]);
    expect(returnedItems.map((item) => item.orderItemId)).toEqual(['a', 'b']);
  });

  it('rounds the unit sale before the tier lookup', () => {
    const snapshot = makeParcel({
      isExportSale: true,
      items: [
        makeItem({ orderItemId: 'a', listGross: '4000.01', saleVatRatePct: '20', quantity: 2 }),
      ],
    });

    const { lines } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 2 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference(),
    });

    // unit = roundMoney(4000.01 / 2) = 2000.01 -> the 30% tier, no throw.
    const fee = lineOfType(lines, ProfitLineType.INTERNATIONAL_OPERATION_FEE);
    expect(fee?.inputs.ratePct).toBe('30');
    expect(fee?.amount.gross.toFixed(2)).toBe('1200.00');
  });

  it('rounds the overseas return fee per item', () => {
    // Plan decision 11: the overseas return operation fee is rounded per item, since
    // the tier rate can differ by item.
    const snapshot = makeParcel({
      isExportSale: true,
      items: [
        makeItem({ orderItemId: 'a', listGross: '333.33', saleVatRatePct: '20' }),
        makeItem({ orderItemId: 'b', listGross: '333.33', saleVatRatePct: '20' }),
      ],
    });

    const { lines } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [
        { orderItemId: 'a', acceptedQuantity: 1 },
        { orderItemId: 'b', acceptedQuantity: 1 },
      ],
      commissionLines: [
        makeLine({ type: ProfitLineType.COMMISSION, gross: '33.33', orderItemId: 'a' }),
        makeLine({ type: ProfitLineType.COMMISSION, gross: '33.33', orderItemId: 'b' }),
      ],
      costLines: [],
      reference: trendyolReference(),
    });

    // Each item: roundMoney((333.33 - 33.33) * 35%) = roundMoney(300.00 * 0.35) = 105.00.
    const fees = lines.filter((line) => line.type === ProfitLineType.INTERNATIONAL_OPERATION_FEE);
    expect(fees).toHaveLength(2);
    expect(fees[0]?.orderItemId).toBe('a');
    expect(fees[0]?.amount.gross.toFixed(2)).toBe('105.00');
    expect(fees[1]?.orderItemId).toBe('b');
    expect(fees[1]?.amount.gross.toFixed(2)).toBe('105.00');

    // A fractional base rounds each item to the kurus on its own:
    // roundMoney((100.01 - 10.00) * 35%) = roundMoney(90.01 * 0.35) = roundMoney(31.5035) = 31.50.
    const fractional = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot: makeParcel({
        isExportSale: true,
        items: [makeItem({ orderItemId: 'a', listGross: '100.01', saleVatRatePct: '20' })],
      }),
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [
        makeLine({ type: ProfitLineType.COMMISSION, gross: '10.00', orderItemId: 'a' }),
      ],
      costLines: [],
      reference: trendyolReference(),
    });

    const fee = lineOfType(fractional.lines, ProfitLineType.INTERNATIONAL_OPERATION_FEE);
    expect(fee?.amount.gross.toFixed(2)).toBe('31.50');
  });

  it('reports an unknown return desi', () => {
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '100.00', unitDesi: null })],
    });

    const { lines, issues, returnedItems } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference(),
    });

    expect(lineOfType(lines, ProfitLineType.RETURN_SHIPPING)).toBeUndefined();
    expect(lineOfType(lines, ProfitLineType.SALE_RETURN)?.amount.gross.toFixed(2)).toBe('100.00');
    expect(issues).toEqual([
      {
        code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
        orderItemId: null,
        detail: 'RETURN_UNKNOWN_DESI',
      },
    ]);
    expect(returnedItems[0]?.standaloneAmount).toBeNull();
  });

  it('writes no return shipping when only digital items are returned', () => {
    // Plan decision 11b: digital items do not ship, so an all-digital return has no
    // return shipping line and no unknown-desi issue.
    const snapshot = makeParcel({
      items: [
        makeItem({ orderItemId: 'a', listGross: '100.00', isDigital: true, unitDesi: null }),
        makeItem({ orderItemId: 'b', listGross: '50.00', isDigital: true, unitDesi: '2' }),
      ],
    });

    const { lines, issues, returnedItems } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [
        { orderItemId: 'a', acceptedQuantity: 1 },
        { orderItemId: 'b', acceptedQuantity: 1 },
      ],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference(),
    });

    expect(lineOfType(lines, ProfitLineType.RETURN_SHIPPING)).toBeUndefined();
    expect(issues).toEqual([]);
    expect(returnedItems[0]?.standaloneAmount?.toFixed(2)).toBe('0.00');
    expect(returnedItems[1]?.standaloneAmount?.toFixed(2)).toBe('0.00');
  });

  it('leaves returned digital items out of the return desi', () => {
    // Plan decision 11b: a returned digital item does not add to the return desi and
    // its unknown desi does not block the return shipping; its standalone is zero.
    const snapshot = makeParcel({
      items: [
        makeItem({ orderItemId: 'a', listGross: '491.28', saleVatRatePct: '10', unitDesi: '1' }),
        makeItem({ orderItemId: 'b', listGross: '100.00', isDigital: true, unitDesi: null }),
      ],
    });

    const { lines, issues, returnedItems } = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [
        { orderItemId: 'a', acceptedQuantity: 1 },
        { orderItemId: 'b', acceptedQuantity: 1 },
      ],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference(),
    });

    expect(issues).toEqual([]);
    // Only item a counts: desi 1 -> key '1' -> 77.54 net -> 93.05 gross.
    const returnShipping = lineOfType(lines, ProfitLineType.RETURN_SHIPPING);
    expect(returnShipping?.inputs.desi).toBe('1');
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('93.05');

    const physical = returnedItems.find((entry) => entry.orderItemId === 'a');
    expect(physical?.standaloneAmount?.toFixed(2)).toBe('93.05');
    const digital = returnedItems.find((entry) => entry.orderItemId === 'b');
    expect(digital?.standaloneAmount?.toFixed(2)).toBe('0.00');
  });

  it('returns nothing when no return is accepted', () => {
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '100.00', unitDesi: '1' })],
    });

    const result = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference(),
    });

    expect(result).toEqual({
      lines: [],
      issues: [],
      returnedItems: [],
      pricedFromOwnTariff: false,
    });
  });

  it('rejects an accepted quantity above the item quantity', () => {
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '100.00', unitDesi: '1', quantity: 1 })],
    });

    expect(() =>
      estimateReturnLines({
        outboundBaremTier: null,
        usesSellerCargoAgreement: false,
        snapshot,
        accepted: [{ orderItemId: 'a', acceptedQuantity: 2 }],
        commissionLines: [],
        costLines: [],
        reference: trendyolReference(),
      }),
    ).toThrow(InvalidParcelSnapshotError);
  });
});

describe('estimateReturnLines Barem returns', () => {
  function twoTierReference(params: {
    readonly baremAppliesToReturns: boolean;
    readonly maxBaremDesi?: string;
  }) {
    return trendyolReference({
      shipping: {
        carrier: {
          code: 'TEXMP',
          supportsBarem: true,
          maxBaremDesi: new Decimal(params.maxBaremDesi ?? '10'),
          baremAppliesToReturns: params.baremAppliesToReturns,
        },
        baremBands: twoTierBaremBands(),
      },
    });
  }

  function returnShippingOf(params: {
    readonly listGross: string;
    readonly unitDesi: string;
    readonly quantity?: number;
    readonly acceptedQuantity?: number;
    readonly outboundBaremTier: BaremTier | null;
    readonly baremAppliesToReturns: boolean;
    readonly maxBaremDesi?: string;
  }) {
    const snapshot = makeParcel({
      items: [
        makeItem({
          orderItemId: 'a',
          listGross: params.listGross,
          unitDesi: params.unitDesi,
          quantity: params.quantity ?? 1,
        }),
      ],
    });
    const { lines, returnedItems } = estimateReturnLines({
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: params.acceptedQuantity ?? 1 }],
      commissionLines: [],
      costLines: [],
      reference: twoTierReference({
        baremAppliesToReturns: params.baremAppliesToReturns,
        ...(params.maxBaremDesi !== undefined && { maxBaremDesi: params.maxBaremDesi }),
      }),
      outboundBaremTier: params.outboundBaremTier,
      usesSellerCargoAgreement: false,
    });
    return {
      line: lineOfType(lines, ProfitLineType.RETURN_SHIPPING),
      standalone: returnedItems[0]?.standaloneAmount ?? null,
    };
  }

  it('prices the return at table 1 when the version says so and the order went out at table 1', () => {
    const { line, standalone } = returnShippingOf({
      listGross: '150.00',
      unitDesi: '2',
      outboundBaremTier: BaremTier.TABLE_1,
      baremAppliesToReturns: true,
    });

    // Table 1 band [0, 199.99] -> 38.74 net -> 46.49 gross.
    expect(line?.amount.gross.toFixed(2)).toBe('46.49');
    expect(line?.inputs).toMatchObject({ tariffKind: 'BAREM', baremTier: BaremTier.TABLE_1 });
    expect(standalone?.toFixed(2)).toBe('46.49');
  });

  it('picks the return band by the returned sale on a partial return', () => {
    // Two units of 150 went out in band [200, 349.99]; one unit comes back, so the
    // returned sale 150 falls in band [0, 199.99].
    const { line } = returnShippingOf({
      listGross: '300.00',
      unitDesi: '1',
      quantity: 2,
      acceptedQuantity: 1,
      outboundBaremTier: BaremTier.TABLE_1,
      baremAppliesToReturns: true,
    });

    expect(line?.amount.gross.toFixed(2)).toBe('46.49');
    expect(line?.inputs).toMatchObject({ tariffKind: 'BAREM', baremTier: BaremTier.TABLE_1 });
  });

  it('uses the desi tariff for a return whose order went out at table 2', () => {
    const { line, standalone } = returnShippingOf({
      listGross: '150.00',
      unitDesi: '2',
      outboundBaremTier: BaremTier.TABLE_2,
      baremAppliesToReturns: true,
    });

    // Desi tariff key '2' -> 77.54 net -> 93.05 gross.
    expect(line?.amount.gross.toFixed(2)).toBe('93.05');
    expect(line?.inputs).toMatchObject({ tariffKind: 'DESI', baremTier: null });
    expect(standalone?.toFixed(2)).toBe('93.05');
  });

  it('uses the desi tariff for a return whose order was not priced at Barem', () => {
    const { line } = returnShippingOf({
      listGross: '150.00',
      unitDesi: '2',
      outboundBaremTier: null,
      baremAppliesToReturns: true,
    });

    expect(line?.amount.gross.toFixed(2)).toBe('93.05');
    expect(line?.inputs).toMatchObject({ tariffKind: 'DESI', baremTier: null });
  });

  it('uses the desi tariff when the version does not price Barem returns', () => {
    const { line } = returnShippingOf({
      listGross: '150.00',
      unitDesi: '2',
      outboundBaremTier: BaremTier.TABLE_1,
      baremAppliesToReturns: false,
    });

    expect(line?.amount.gross.toFixed(2)).toBe('93.05');
    expect(line?.inputs).toMatchObject({ tariffKind: 'DESI', baremTier: null });
  });

  it('uses the desi tariff when the return desi exceeds the Barem limit', () => {
    const { line } = returnShippingOf({
      listGross: '150.00',
      unitDesi: '3',
      outboundBaremTier: BaremTier.TABLE_1,
      baremAppliesToReturns: true,
      maxBaremDesi: '2',
    });

    // desi 3 > maxBaremDesi 2 -> desi tariff key '3' -> 93.63 net -> 112.36 gross.
    expect(line?.amount.gross.toFixed(2)).toBe('112.36');
    expect(line?.inputs).toMatchObject({ tariffKind: 'DESI', baremTier: null });
  });

  it('uses the desi tariff when the returned sale is in no band of table 1', () => {
    const { line } = returnShippingOf({
      listGross: '400.00',
      unitDesi: '2',
      outboundBaremTier: BaremTier.TABLE_1,
      baremAppliesToReturns: true,
    });

    expect(line?.amount.gross.toFixed(2)).toBe('93.05');
    expect(line?.inputs).toMatchObject({ tariffKind: 'DESI', baremTier: null });
  });
});

describe('estimateReturnLines own tariff versions', () => {
  /** An own-contract reference whose candidates are given in the order they are tried. */
  function ownReference(
    candidates: readonly OwnTariffVersionInput[],
  ): ReturnType<typeof trendyolReference> {
    return trendyolReference({
      shipping: { source: ShippingTariffSource.OWN_CONTRACT, ownTariff: { candidates } },
    });
  }

  it('prices a partial return from the day-end version and records it', () => {
    // Two 1-desi units went out (key '2'); one comes back (key '1'). Version 1, in force
    // at the day end, has '1'; the later version 2 also has it and is ignored.
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1', quantity: 2 })],
    });

    const result = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: ownReference([
        makeOwnTariffVersion({ version: 1, rows: { '1': '30.00', '2': '45.00' } }),
        makeOwnTariffVersion({ version: 2, rows: { '1': '80.00' } }),
      ]),
    });

    expect(result.issues).toEqual([]);
    expect(result.pricedFromOwnTariff).toBe(true);
    const returnShipping = lineOfType(result.lines, ProfitLineType.RETURN_SHIPPING);
    // 30.00 net x 1.20 = 36.00 gross, from version 1.
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('36.00');
    expect(returnShipping?.inputs).toEqual({
      desi: '1',
      tariffKind: 'OWN',
      carrierCode: null,
      baremTier: null,
      ownTariffVersionId: 'own-v1',
      ownTariffVersion: '1',
      desiKey: '1',
      priceNet: '30.00',
    });
    expect(result.returnedItems[0]?.standaloneAmount?.toFixed(2)).toBe('36.00');
  });

  it('fills the return leg from a later version than the outbound leg', () => {
    // Version 1 priced the outbound key '2' but has no '1'; version 2 adds '1'.
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '200.00', unitDesi: '1', quantity: 2 })],
    });

    const result = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: ownReference([
        makeOwnTariffVersion({ version: 1, rows: { '2': '45.00' } }),
        makeOwnTariffVersion({ version: 2, rows: { '1': '25.00' } }),
      ]),
    });

    expect(result.issues).toEqual([]);
    expect(result.pricedFromOwnTariff).toBe(true);
    const returnShipping = lineOfType(result.lines, ProfitLineType.RETURN_SHIPPING);
    // 25.00 net x 1.20 = 30.00 gross, from version 2.
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('30.00');
    expect(returnShipping?.inputs.ownTariffVersion).toBe('2');
  });

  it('weights the returned items only from the version that priced the return leg', () => {
    // Return key '3' (1 + 2 desi) is missing from version 1, so version 2 prices the
    // return; each returned item's standalone key comes from version 2 too.
    const snapshot = makeParcel({
      items: [
        makeItem({ orderItemId: 'a', listGross: '300.00', unitDesi: '1' }),
        makeItem({ orderItemId: 'b', listGross: '200.00', unitDesi: '2' }),
      ],
    });

    const result = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [
        { orderItemId: 'a', acceptedQuantity: 1 },
        { orderItemId: 'b', acceptedQuantity: 1 },
      ],
      commissionLines: [],
      costLines: [],
      reference: ownReference([
        makeOwnTariffVersion({ version: 1, rows: { '1': '30.00' } }),
        makeOwnTariffVersion({ version: 2, rows: { '1': '20.00', '2': '35.00', '3': '60.00' } }),
      ]),
    });

    const returnShipping = lineOfType(result.lines, ProfitLineType.RETURN_SHIPPING);
    expect(returnShipping?.amount.gross.toFixed(2)).toBe('72.00');
    // a: 20.00 x 1.20 = 24.00; b: 35.00 x 1.20 = 42.00; both from version 2.
    expect(result.returnedItems.map((item) => item.standaloneAmount?.toFixed(2))).toEqual([
      '24.00',
      '42.00',
    ]);
  });

  it('reports a Trendyol tariff return as not priced from the own tariff', () => {
    const snapshot = makeParcel({
      items: [makeItem({ orderItemId: 'a', listGross: '150.00', unitDesi: '2' })],
    });

    const result = estimateReturnLines({
      outboundBaremTier: null,
      usesSellerCargoAgreement: false,
      snapshot,
      accepted: [{ orderItemId: 'a', acceptedQuantity: 1 }],
      commissionLines: [],
      costLines: [],
      reference: trendyolReference(),
    });

    expect(lineOfType(result.lines, ProfitLineType.RETURN_SHIPPING)?.inputs.tariffKind).toBe(
      'DESI',
    );
    expect(result.pricedFromOwnTariff).toBe(false);
  });
});
