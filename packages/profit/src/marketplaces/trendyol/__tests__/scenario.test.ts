import { Decimal } from 'decimal.js';
import {
  BaremTier,
  CostChargeBasis,
  CostProfileType,
  ProfitLineType,
  ProfitStatus,
  ShippingTariffSource,
} from '@pazarsync/db/enums';
import { getBusinessDayRange, type ResolvedProfitSettings } from '@pazarsync/utils';
import { describe, expect, it } from 'vitest';

import {
  NO_PROFIT_RULE_CUTOVERS,
  perOrderExpenseCutoversFrom,
} from '../../../__tests__/fixtures/profit-rule-cutovers';
import { arasmpScenarioReference } from '../../../__tests__/fixtures/trendyol-reference';
import { type ProfitLine } from '../../../core/profit-line';
import { type ItemCostProfileInput } from '../../../core/seller-costs/build-seller-cost-lines';
import { type ProfitRuleCutovers } from '../../../core/seller-costs/purchase-cost-rule';
import {
  buildTrendyolScenarioParcel,
  evaluateTrendyolScenario,
  solveTrendyolScenarioPrice,
  trendyolScenarioBreakpoints,
  TRENDYOL_SCENARIO_ITEM_ID,
  TRENDYOL_SCENARIO_PARCEL_ID,
  type TrendyolScenarioBase,
  type TrendyolScenarioInput,
  type TrendyolScenarioProduct,
} from '../scenario';
import { type TrendyolReferenceData } from '../trendyol-inputs';

/**
 * Trendyol scenario tests. The scenario is a hypothetical one-item parcel run through
 * the Phase 2A module and the Phase 1 statement, so every expected value below is the
 * same kurus an identical real order would produce. The reference is the audit
 * fixture `arasmpScenarioReference` (ARASMP carrier, Barem 42.91 / 73.74, desi '2' 83.93).
 */

const SCENARIO_DATE = new Date('2026-10-29T09:00:00Z');
const INCLUDE_NEGATIVE: ResolvedProfitSettings = {
  includeStopaj: true,
  includeNegativeNetVat: true,
};
const CLAMP_NEGATIVE: ResolvedProfitSettings = {
  includeStopaj: true,
  includeNegativeNetVat: false,
};

/** The default scenario product: sale VAT 20, desi 2, physical, category 369, no synced rate. */
function scenarioProduct(
  overrides: Partial<TrendyolScenarioProduct> = {},
): TrendyolScenarioProduct {
  return {
    variantId: 'variant-scenario',
    barcode: 'bc-scenario',
    saleVatRatePct: new Decimal('20'),
    unitDesi: new Decimal('2'),
    isDigital: false,
    categoryId: '369',
    brandId: null,
    syncedCommissionRatePct: null,
    ...overrides,
  };
}

/** One COGS profile, 20% VAT by default, effective well before the scenario date. */
function cogsProfiles(amountGross: string, vatRatePct = '20'): ItemCostProfileInput[] {
  return [
    {
      profileId: 'cogs-scenario',
      linkQuantity: 1,
      versions: [
        {
          id: 'version-1',
          quickAmount: false,
          type: CostProfileType.COGS,
          chargeBasis: CostChargeBasis.PER_UNIT,
          effectiveFrom: new Date('2026-01-01T00:00:00Z'),
          versionNumber: 1,
          amountGross: new Decimal(amountGross),
          vatRatePct: new Decimal(vatRatePct),
          archivedAt: null,
        },
      ],
    },
  ];
}

interface ScenarioOverrides {
  readonly product?: Partial<TrendyolScenarioProduct>;
  readonly quantity?: number;
  readonly commissionRatePctOverride?: Decimal | null;
  readonly fastDelivery?: boolean;
  readonly isExportSale?: boolean;
  readonly settings?: ResolvedProfitSettings;
  readonly costs?: readonly ItemCostProfileInput[];
  readonly reference?: TrendyolReferenceData;
  readonly cutovers?: ProfitRuleCutovers;
}

/** The default scenario input at a given unit price, with per-field overrides. */
function scenarioInput(
  unitPrice: string,
  overrides: ScenarioOverrides = {},
): TrendyolScenarioInput {
  return {
    product: scenarioProduct(overrides.product),
    unitPrice: new Decimal(unitPrice),
    quantity: overrides.quantity ?? 1,
    commissionRatePctOverride: overrides.commissionRatePctOverride ?? null,
    scenarioDate: SCENARIO_DATE,
    fastDelivery: overrides.fastDelivery ?? true,
    isExportSale: overrides.isExportSale ?? false,
    reference: overrides.reference ?? arasmpScenarioReference(),
    costs: overrides.costs ?? cogsProfiles('130'),
    settings: overrides.settings ?? INCLUDE_NEGATIVE,
    cutovers: overrides.cutovers ?? NO_PROFIT_RULE_CUTOVERS,
  };
}

/** The scenario base (no unit price); the breakpoints depend only on these fields. */
function scenarioBase(overrides: ScenarioOverrides = {}): TrendyolScenarioBase {
  return scenarioInput('1.00', overrides);
}

/** Finds the single line of a type; the one-item scenario has at most one per type. */
function requireLine(lines: readonly ProfitLine[], type: ProfitLineType): ProfitLine {
  const line = lines.find((candidate) => candidate.type === type);
  if (line === undefined) {
    throw new Error(`missing ${type} line`);
  }
  return line;
}

function breakpointsToFixed(breakpoints: readonly Decimal[]): string[] {
  return breakpoints.map((value) => value.toFixed(2));
}

/**
 * The audit reference on a two-tier tariff version (10 August 2026 onward). Table 1
 * keeps the audit bands ([0, 199.99] 42.91, [200, 349.99] 73.74); table 2 has its own
 * bounds ([0, 149.99] 60.00, [150, 299.99] 80.00), so a breakpoint or a price read
 * from the wrong table shows.
 */
function twoTierScenarioReference(): TrendyolReferenceData {
  const reference = arasmpScenarioReference();
  return {
    ...reference,
    shipping: {
      ...reference.shipping,
      baremBands: [
        ...reference.shipping.baremBands,
        {
          tier: BaremTier.TABLE_2,
          minOrderAmount: new Decimal('0'),
          maxOrderAmount: new Decimal('149.99'),
          priceNet: new Decimal('60.00'),
        },
        {
          tier: BaremTier.TABLE_2,
          minOrderAmount: new Decimal('150'),
          maxOrderAmount: new Decimal('299.99'),
          priceNet: new Decimal('80.00'),
        },
      ],
    },
  };
}

describe('buildTrendyolScenarioParcel', () => {
  it('builds a one-item scenario parcel at the asked price', () => {
    const parcel = buildTrendyolScenarioParcel(scenarioInput('150.00', { quantity: 2 }));

    expect(parcel.snapshot.parcelId).toBe(TRENDYOL_SCENARIO_PARCEL_ID);
    expect(parcel.snapshot.items).toHaveLength(1);
    const [item] = parcel.snapshot.items;
    expect(item?.orderItemId).toBe(TRENDYOL_SCENARIO_ITEM_ID);
    expect(item?.listGross.toFixed(2)).toBe('300.00');
    expect(item?.saleGross.toFixed(2)).toBe('300.00');
    expect(item?.sellerDiscountGross.toFixed(2)).toBe('0.00');
  });

  it('rejects a negative unit price', () => {
    // A zero price is a valid scenario (a free item); only a negative price and a
    // price with more than two decimals are rejected.
    expect(() => buildTrendyolScenarioParcel(scenarioInput('-1.00'))).toThrow(RangeError);
    expect(() => buildTrendyolScenarioParcel(scenarioInput('10.001'))).toThrow(RangeError);
    expect(() => buildTrendyolScenarioParcel(scenarioInput('0'))).not.toThrow();
  });
});

describe('evaluateTrendyolScenario', () => {
  it('prices Barem from the asked price', () => {
    const barem = evaluateTrendyolScenario(scenarioInput('299.00'));
    const baremShipping = requireLine(barem.estimate.lines, ProfitLineType.SHIPPING);
    expect(baremShipping.amount.gross.toFixed(2)).toBe('88.49');
    expect(baremShipping.amount.vat.toFixed(2)).toBe('14.75');
    expect(baremShipping.inputs.tariffKind).toBe('BAREM');

    const desi = evaluateTrendyolScenario(scenarioInput('380.00'));
    const desiShipping = requireLine(desi.estimate.lines, ProfitLineType.SHIPPING);
    expect(desiShipping.amount.gross.toFixed(2)).toBe('100.72');
    expect(desiShipping.amount.vat.toFixed(2)).toBe('16.79');
    expect(desiShipping.inputs.tariffKind).toBe('DESI');
  });

  it('evaluates the audit sale at 299', () => {
    const result = evaluateTrendyolScenario(scenarioInput('299.00'));
    const lines = result.estimate.lines;

    const sale = requireLine(lines, ProfitLineType.SALE);
    expect(sale.amount.gross.toFixed(2)).toBe('299.00');
    expect(sale.amount.vat.toFixed(2)).toBe('49.83');

    const commission = requireLine(lines, ProfitLineType.COMMISSION);
    expect(commission.amount.gross.toFixed(2)).toBe('59.80');
    expect(commission.amount.vat.toFixed(2)).toBe('9.97');

    const cost = requireLine(lines, ProfitLineType.COST_COGS);
    expect(cost.amount.gross.toFixed(2)).toBe('130.00');
    expect(cost.amount.vat.toFixed(2)).toBe('21.67');

    const stoppage = requireLine(lines, ProfitLineType.STOPPAGE);
    expect(stoppage.amount.gross.toFixed(2)).toBe('2.49');

    const serviceFee = requireLine(lines, ProfitLineType.SERVICE_FEE);
    expect(serviceFee.amount.gross.toFixed(2)).toBe('13.19');
    expect(serviceFee.amount.vat.toFixed(2)).toBe('2.20');

    expect(result.statement.netProfit?.toFixed(2)).toBe('3.79');
    expect(result.statement.status).toBe(ProfitStatus.ESTIMATED);
  });

  it('applies the store settings like an order', () => {
    const withNegative = evaluateTrendyolScenario(
      scenarioInput('190.00', { costs: cogsProfiles('150') }),
    );
    expect(withNegative.statement.netProfit?.toFixed(2)).toBe('-53.82');

    const clamped = evaluateTrendyolScenario(
      scenarioInput('190.00', { costs: cogsProfiles('150'), settings: CLAMP_NEGATIVE }),
    );
    expect(clamped.statement.netProfit?.toFixed(2)).toBe('-64.26');
  });

  it('accepts a zero unit price and leaves the margins empty', () => {
    // A free item: the sale is zero, but the cost and every fee are still deducted,
    // so the net profit is negative. A margin over a zero sale is undefined (null),
    // and nothing divides by zero or throws walking the whole estimate path.
    const result = evaluateTrendyolScenario(scenarioInput('0', { costs: cogsProfiles('130') }));

    expect(result.statement.saleGross.toFixed(2)).toBe('0.00');
    expect(result.statement.netProfit).not.toBeNull();
    expect(result.statement.netProfit?.lt(0)).toBe(true);
    expect(result.statement.saleMarginPct).toBeNull();
  });

  it('reports the commission the estimate used', () => {
    // The scenario reads its rate from the estimate's single resolution, so the reported
    // commission always agrees with the line the estimate wrote. With no override the
    // chain resolves the category rule (tariff bands are never consulted); a zero-rate
    // override nets no line yet still reports its rate and source so a screen can show
    // the commission the seller chose; and an unresolvable rate (the
    // MISSING_COMMISSION_RATE case) reports null.
    const resolved = evaluateTrendyolScenario(scenarioInput('280.00'));
    const resolvedLine = requireLine(resolved.estimate.lines, ProfitLineType.COMMISSION);
    expect(resolved.commission).not.toBeNull();
    expect(resolved.commission?.source).toBe('CATEGORY');
    expect(resolved.commission?.ratePct.toString()).toBe(resolvedLine.inputs.ratePct);

    const zeroOverride = evaluateTrendyolScenario(
      scenarioInput('280.00', { commissionRatePctOverride: new Decimal('0') }),
    );
    const zeroLine = zeroOverride.estimate.lines.find(
      (line) => line.type === ProfitLineType.COMMISSION,
    );
    expect(zeroLine).toBeUndefined();
    expect(zeroOverride.commission?.ratePct.toString()).toBe('0');
    expect(zeroOverride.commission?.source).toBe('OVERRIDE');

    const unresolvable = evaluateTrendyolScenario(
      scenarioInput('280.00', { product: { categoryId: null, brandId: null } }),
    );
    expect(unresolvable.commission).toBeNull();
  });

  it('uses the resolved category rate, or the override', () => {
    // No override: the category rule (20%) prices 280.00 * 20% = 56.00.
    const resolved = evaluateTrendyolScenario(scenarioInput('280.00'));
    const resolvedCommission = requireLine(resolved.estimate.lines, ProfitLineType.COMMISSION);
    expect(resolvedCommission.amount.gross.toFixed(2)).toBe('56.00');

    const overridden = evaluateTrendyolScenario(
      scenarioInput('280.00', { commissionRatePctOverride: new Decimal('19') }),
    );
    const overriddenCommission = requireLine(overridden.estimate.lines, ProfitLineType.COMMISSION);
    expect(overriddenCommission.amount.gross.toFixed(2)).toBe('53.20');
  });
});

describe('evaluateTrendyolScenario with an extra expense charged once per order', () => {
  const SCENARIO_DAY = getBusinessDayRange(SCENARIO_DATE);

  /** A purchase cost of 130.00 and a bag of 4.00 charged once per order. */
  function costsWithBag(): ItemCostProfileInput[] {
    return [
      ...cogsProfiles('130'),
      {
        profileId: 'bag',
        linkQuantity: 1,
        versions: [
          {
            id: 'version-1',
            quickAmount: false,
            type: CostProfileType.OTHER,
            chargeBasis: CostChargeBasis.PER_ORDER,
            effectiveFrom: new Date('2026-01-01T00:00:00Z'),
            versionNumber: 1,
            amountGross: new Decimal('4.00'),
            vatRatePct: new Decimal('20'),
            archivedAt: null,
          },
        ],
      },
    ];
  }

  it.each([
    { name: 'one unit', quantity: 1, costGross: '134.00' },
    { name: 'a basket of three', quantity: 3, costGross: '394.00' },
  ])('$name carries 4.00 once', ({ quantity, costGross }) => {
    const { estimate, statement } = evaluateTrendyolScenario(
      scenarioInput('299.00', {
        quantity,
        costs: costsWithBag(),
        cutovers: perOrderExpenseCutoversFrom(SCENARIO_DAY.start),
      }),
    );

    const bag = estimate.lines.filter((line) => line.inputs.profileId === 'bag');
    expect(bag.map((line) => line.type)).toEqual([ProfitLineType.SELLER_ORDER_EXPENSE]);
    expect(bag[0]?.amount.gross.toFixed(2)).toBe('4.00');
    expect(bag[0]?.amount.vat.toFixed(2)).toBe('0.67');
    expect(statement.costGross.toFixed(2)).toBe(costGross);
  });

  it('a basket of three before the cutover carries it for every unit', () => {
    const { estimate, statement } = evaluateTrendyolScenario(
      scenarioInput('299.00', {
        quantity: 3,
        costs: costsWithBag(),
        cutovers: perOrderExpenseCutoversFrom(SCENARIO_DAY.end),
      }),
    );

    const bag = estimate.lines.filter((line) => line.inputs.profileId === 'bag');
    expect(bag.map((line) => line.type)).toEqual([ProfitLineType.COST_OTHER]);
    expect(bag[0]?.amount.gross.toFixed(2)).toBe('12.00');
    expect(statement.costGross.toFixed(2)).toBe('402.00');
  });
});

describe('trendyolScenarioBreakpoints', () => {
  it('lists Barem breakpoints for one unit', () => {
    expect(breakpointsToFixed(trendyolScenarioBreakpoints(scenarioBase()))).toEqual([
      '200.00',
      '350.00',
    ]);
  });

  it('scales Barem breakpoints by quantity', () => {
    expect(breakpointsToFixed(trendyolScenarioBreakpoints(scenarioBase({ quantity: 2 })))).toEqual([
      '100.00',
      '175.00',
    ]);
  });

  it('lists no commission breakpoints -- the commission regime is price-independent', () => {
    // An order never uses tariff bands and a campaign screen's rate is a fixed override,
    // so commission never changes on the price axis: with Barem off, there is no
    // breakpoint at all.
    const base = scenarioBase({ fastDelivery: false });
    expect(trendyolScenarioBreakpoints(base)).toEqual([]);

    const overridden = scenarioBase({
      fastDelivery: false,
      commissionRatePctOverride: new Decimal('19'),
    });
    expect(trendyolScenarioBreakpoints(overridden)).toEqual([]);
  });

  it('lists no Barem breakpoints without eligibility, for digital items or own contracts', () => {
    expect(trendyolScenarioBreakpoints(scenarioBase({ fastDelivery: false }))).toEqual([]);
    expect(trendyolScenarioBreakpoints(scenarioBase({ product: { isDigital: true } }))).toEqual([]);

    const reference = arasmpScenarioReference();
    const ownContractReference: TrendyolReferenceData = {
      ...reference,
      shipping: { ...reference.shipping, source: ShippingTariffSource.OWN_CONTRACT },
    };
    expect(trendyolScenarioBreakpoints(scenarioBase({ reference: ownContractReference }))).toEqual(
      [],
    );
  });
});

describe('Barem table of a scenario', () => {
  it('prices a fast-delivery scenario at table 1 and breaks at the table 1 bounds on a two-tier version', () => {
    const reference = twoTierScenarioReference();

    const low = evaluateTrendyolScenario(scenarioInput('170.00', { reference }));
    const lowShipping = requireLine(low.estimate.lines, ProfitLineType.SHIPPING);
    // Table 1 [0, 199.99] 42.91 net -> 51.49 gross.
    expect(lowShipping.amount.gross.toFixed(2)).toBe('51.49');
    expect(lowShipping.inputs).toMatchObject({ tariffKind: 'BAREM', baremTier: BaremTier.TABLE_1 });

    const high = evaluateTrendyolScenario(scenarioInput('320.00', { reference }));
    const highShipping = requireLine(high.estimate.lines, ProfitLineType.SHIPPING);
    // Table 1 [200, 349.99] 73.74 net -> 88.49 gross.
    expect(highShipping.amount.gross.toFixed(2)).toBe('88.49');
    expect(highShipping.inputs).toMatchObject({
      tariffKind: 'BAREM',
      baremTier: BaremTier.TABLE_1,
    });

    expect(breakpointsToFixed(trendyolScenarioBreakpoints(scenarioBase({ reference })))).toEqual([
      '200.00',
      '350.00',
    ]);
  });

  it('prices a scenario without fast delivery at table 2 and breaks at the table 2 bounds on a two-tier version', () => {
    const reference = twoTierScenarioReference();

    const inBand = evaluateTrendyolScenario(
      scenarioInput('170.00', { reference, fastDelivery: false }),
    );
    const inBandShipping = requireLine(inBand.estimate.lines, ProfitLineType.SHIPPING);
    // Table 2 [150, 299.99] 80.00 net -> 96.00 gross (table 1 would be 51.49).
    expect(inBandShipping.amount.gross.toFixed(2)).toBe('96.00');
    expect(inBandShipping.inputs).toMatchObject({
      tariffKind: 'BAREM',
      baremTier: BaremTier.TABLE_2,
    });

    // 320 is inside a table 1 band but above every table 2 band: the desi tariff.
    const aboveBands = evaluateTrendyolScenario(
      scenarioInput('320.00', { reference, fastDelivery: false }),
    );
    const aboveShipping = requireLine(aboveBands.estimate.lines, ProfitLineType.SHIPPING);
    // Desi '2' 83.93 net -> 100.72 gross.
    expect(aboveShipping.amount.gross.toFixed(2)).toBe('100.72');
    expect(aboveShipping.inputs).toMatchObject({ tariffKind: 'DESI' });

    expect(
      breakpointsToFixed(
        trendyolScenarioBreakpoints(scenarioBase({ reference, fastDelivery: false })),
      ),
    ).toEqual(['150.00', '300.00']);
  });

  it('prices a scenario without fast delivery at the desi tariff with no breakpoint on a single-tier version', () => {
    const result = evaluateTrendyolScenario(scenarioInput('170.00', { fastDelivery: false }));
    const shipping = requireLine(result.estimate.lines, ProfitLineType.SHIPPING);
    // Desi '2' 83.93 net -> 100.72 gross; the single-tier table 1 band is not read.
    expect(shipping.amount.gross.toFixed(2)).toBe('100.72');
    expect(shipping.inputs).toMatchObject({ tariffKind: 'DESI' });

    expect(trendyolScenarioBreakpoints(scenarioBase({ fastDelivery: false }))).toEqual([]);
  });
});

describe('solveTrendyolScenarioPrice', () => {
  it('solves through the scenario with its own breakpoints', () => {
    const result = solveTrendyolScenarioPrice({
      base: scenarioBase({ costs: cogsProfiles('150') }),
      target: { kind: 'MARGIN', pct: new Decimal('20') },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error(`expected a solved price, got ${result.reason}`);
    }
    expect(result.unitPrice.toFixed(2)).toBe('479.83');
    expect(result.statement.netProfit?.toFixed(2)).toBe('95.97');
  });

  it('solves a basket of two units', () => {
    // unitDesi 1 keeps the basket's total desi (2) within the fixture's desi tariff tier.
    const base = scenarioBase({
      quantity: 2,
      costs: cogsProfiles('150'),
      product: { unitDesi: new Decimal('1') },
    });
    const result = solveTrendyolScenarioPrice({
      base,
      target: { kind: 'MARGIN', pct: new Decimal('20') },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error(`expected a solved price, got ${result.reason}`);
    }
    expect(result.statement.saleMarginPct?.gte(20)).toBe(true);
    const below = evaluateTrendyolScenario({
      ...base,
      unitPrice: result.unitPrice.sub(new Decimal('0.01')),
    });
    expect(below.statement.saleMarginPct?.lt(20)).toBe(true);
  });

  it('respects the maximum unit price', () => {
    const result = solveTrendyolScenarioPrice({
      base: scenarioBase({ costs: cogsProfiles('150') }),
      target: { kind: 'MARGIN', pct: new Decimal('20') },
      maxUnitPrice: new Decimal('450.00'),
    });

    expect(result.ok).toBe(false);
    if (result.ok) {
      throw new Error('expected no solved price');
    }
    expect(result.reason).toBe('UNREACHABLE_TARGET');
  });

  it('solves through the net VAT kink of a clamped store', () => {
    const base = scenarioBase({ costs: cogsProfiles('1200.00'), settings: CLAMP_NEGATIVE });
    const result = solveTrendyolScenarioPrice({
      base,
      target: { kind: 'MARGIN', pct: new Decimal('20') },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error(`expected a solved price, got ${result.reason}`);
    }
    expect(result.statement.saleMarginPct?.gte(20)).toBe(true);
    const below = evaluateTrendyolScenario({
      ...base,
      unitPrice: result.unitPrice.sub(new Decimal('0.01')),
    });
    expect(below.statement.saleMarginPct?.lt(20)).toBe(true);
  });
});
