import { Decimal } from 'decimal.js';
import {
  ProfitIssueCode,
  ProfitLineCertainty,
  ProfitLineSource,
  ProfitLineType,
  ProfitStatus,
  ReconciliationStatus,
} from '@pazarsync/db/enums';
import { describe, expect, it } from 'vitest';

import { makeLine } from '../../__tests__/helpers/make-profit-line';
import { PROFIT_ENGINE_VERSION } from '../engine-version';
import { type ProfitIssue } from '../profit-issue';
import { type ProfitLine } from '../profit-line';
import {
  computeProfitStatement,
  type ProfitStatement,
  type ProfitStatementInput,
} from '../profit-statement';

const SETTINGS = { includeStopaj: true, includeNegativeNetVat: false };
const statementOf = (lines: ProfitLine[], overrides: Partial<ProfitStatementInput> = {}) =>
  computeProfitStatement({
    lines,
    view: 'BEST_KNOWN',
    settings: SETTINGS,
    isExportSale: false,
    isCancelled: false,
    isExcluded: false,
    returnedCostKeptGross: new Decimal(0),
    issues: [],
    ...overrides,
  });
const basic = (): ProfitLine[] => [
  makeLine({ type: ProfitLineType.SALE, gross: '120', vat: '20' }),
  makeLine({
    type: ProfitLineType.COST_COGS,
    gross: '60',
    vat: '10',
    certainty: ProfitLineCertainty.ACTUAL,
    source: ProfitLineSource.SELLER_INPUT,
  }),
  makeLine({ type: ProfitLineType.COMMISSION, gross: '12', vat: '2' }),
  makeLine({ type: ProfitLineType.SHIPPING, gross: '6', vat: '1' }),
  makeLine({ type: ProfitLineType.STOPPAGE, gross: '1' }),
];
const sellerCost = (type: ProfitLineType, gross: string): ProfitLine =>
  makeLine({
    type,
    gross,
    certainty: ProfitLineCertainty.ACTUAL,
    source: ProfitLineSource.SELLER_INPUT,
  });
const includedSum = (s: ProfitStatement) =>
  s.rows
    .filter((r) => r.includedInProfit)
    .reduce((acc, r) => acc.add(r.signedGross), new Decimal(0));

describe('computeProfitStatement', () => {
  it('computes net profit from rows minus effective net VAT', () => {
    const s = statementOf(basic());
    expect(s.rows.map((r) => [r.type, r.signedGross.toFixed(2)])).toEqual([
      ['SALE', '120.00'],
      ['COST_COGS', '-60.00'],
      ['COMMISSION', '-12.00'],
      ['SHIPPING', '-6.00'],
      ['STOPPAGE', '-1.00'],
    ]);
    expect(s.vat.net.toFixed(2)).toBe('7.00');
    expect(s.netProfit?.toFixed(2)).toBe('34.00');
    expect(s.saleMarginPct?.toFixed(2)).toBe('28.33');
    expect(s.costMarkupPct?.toFixed(2)).toBe('56.67');
    expect(s.engineVersion).toBe(PROFIT_ENGINE_VERSION);
  });
  it('keeps the stoppage row but leaves it out of profit when includeStopaj is off', () => {
    const s = statementOf(basic(), {
      settings: { includeStopaj: false, includeNegativeNetVat: false },
    });
    expect(s.rows.find((r) => r.type === 'STOPPAGE')?.includedInProfit).toBe(false);
    expect(s.stoppageGross.toFixed(2)).toBe('1.00');
    expect(s.netProfit?.toFixed(2)).toBe('35.00');
  });
  it('returns null profit and margins when a blocking issue exists', () => {
    const s = statementOf(basic(), {
      issues: [{ code: ProfitIssueCode.MISSING_COST, orderItemId: 'item-1', detail: null }],
    });
    expect(s.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(s.netProfit).toBeNull();
    expect(s.saleMarginPct).toBeNull();
  });
  it('leaves the net profit and the margins empty for an excluded order', () => {
    // An excluded order keeps its full set of cost lines, yet its net profit is
    // permanently kept out of every figure (Berkin 2026-11-03). Only the revenue
    // and the other totals still compute, exactly as for a normal order.
    const s = statementOf(basic(), { isExcluded: true });
    expect(s.status).toBe(ProfitStatus.EXCLUDED);
    expect(s.saleGross.toFixed(2)).toBe('120.00');
    expect(s.costGross.toFixed(2)).toBe('60.00');
    expect(s.vat.output.toFixed(2)).toBe('20.00');
    expect(s.vat.input.toFixed(2)).toBe('13.00');
    expect(s.vat.net.toFixed(2)).toBe('7.00');
    expect(s.vat.effective.toFixed(2)).toBe('7.00');
    expect(s.stoppageGross.toFixed(2)).toBe('1.00');
    expect(s.netProfit).toBeNull();
    expect(s.saleMarginPct).toBeNull();
    expect(s.costMarkupPct).toBeNull();
  });
  it('the ESTIMATE view ignores the cargo invoice actual', () => {
    const lines = [
      ...basic(),
      makeLine({
        type: ProfitLineType.SHIPPING,
        gross: '9',
        vat: '1.50',
        certainty: ProfitLineCertainty.ACTUAL,
        source: ProfitLineSource.CARGO_INVOICE,
      }),
    ];
    expect(statementOf(lines).netProfit?.toFixed(2)).toBe('31.50');
    expect(statementOf(lines, { view: 'ESTIMATE' }).netProfit?.toFixed(2)).toBe('34.00');
  });
  it('keeps the estimate view NOT_SETTLED even when actual lines exist', () => {
    // A settlement-sourced actual lifts the best-known view off NOT_SETTLED, but the
    // estimate view never selects actuals, so it stays NOT_SETTLED on the same lines.
    const lines = [
      ...basic(),
      makeLine({
        type: ProfitLineType.SHIPPING,
        gross: '9',
        vat: '1.50',
        certainty: ProfitLineCertainty.ACTUAL,
        source: ProfitLineSource.CARGO_INVOICE,
      }),
    ];
    expect(statementOf(lines).reconciliationStatus).not.toBe(ReconciliationStatus.NOT_SETTLED);
    expect(statementOf(lines, { view: 'ESTIMATE' }).reconciliationStatus).toBe(
      ReconciliationStatus.NOT_SETTLED,
    );
  });
  it('included rows minus effective VAT always equal net profit', () => {
    for (const s of [
      statementOf(basic()),
      statementOf(basic(), { settings: { includeStopaj: false, includeNegativeNetVat: true } }),
    ]) {
      expect(
        includedSum(s)
          .sub(s.vat.effective)
          .equals(s.netProfit ?? new Decimal(NaN)),
      ).toBe(true);
    }
  });
});

describe('computeProfitStatement with a per-order expense', () => {
  /** Sale 140.00, purchase cost 100.00, per-order expense 12.00, no VAT. */
  const withOrderExpense = (): ProfitLine[] => [
    makeLine({ type: ProfitLineType.SALE, gross: '140' }),
    sellerCost(ProfitLineType.COST_COGS, '100'),
    sellerCost(ProfitLineType.SELLER_ORDER_EXPENSE, '12'),
  ];

  it('the cost total includes the per-order expense', () => {
    const s = statementOf(withOrderExpense());

    expect(s.costGross.toFixed(2)).toBe('112.00');
    expect(s.netProfit?.toFixed(2)).toBe('28.00');
    expect(s.costMarkupPct?.toFixed(2)).toBe('25.00');
  });

  it('a fully returned order keeps its return on cost empty', () => {
    // The expense is not taken back, so the cost total still reports it; a return on cost
    // over the expense alone would be meaningless.
    const s = statementOf([
      ...withOrderExpense(),
      makeLine({ type: ProfitLineType.SALE_RETURN, gross: '140' }),
      sellerCost(ProfitLineType.COST_RETURN, '100'),
    ]);

    expect(s.costGross.toFixed(2)).toBe('12.00');
    expect(s.netProfit?.toFixed(2)).toBe('-12.00');
    expect(s.costMarkupPct).toBeNull();
  });

  it('a partly returned order keeps its return on cost, over what is left of both costs', () => {
    const s = statementOf([
      ...withOrderExpense(),
      makeLine({ type: ProfitLineType.SALE_RETURN, gross: '70' }),
      sellerCost(ProfitLineType.COST_RETURN, '50'),
    ]);

    // 70.00 of sale less 62.00 of cost leaves 8.00: 8 / 62 = 12.90 %.
    expect(s.costGross.toFixed(2)).toBe('62.00');
    expect(s.netProfit?.toFixed(2)).toBe('8.00');
    expect(s.costMarkupPct?.toFixed(2)).toBe('12.90');
  });
});

describe('computeProfitStatement with a cost of zero', () => {
  /** An actual seller cost line with its VAT; a per-order expense belongs to no item. */
  const itemCost = (
    orderItemId: string | null,
    type: ProfitLineType,
    gross: string,
    vat: string,
  ): ProfitLine =>
    makeLine({
      type,
      orderItemId,
      gross,
      vat,
      certainty: ProfitLineCertainty.ACTUAL,
      source: ProfitLineSource.SELLER_INPUT,
    });
  /** Two items with a purchase cost and a gift card each, and one bag for the order. */
  const soldLines = (): ProfitLine[] => [
    makeLine({ type: ProfitLineType.SALE, orderItemId: 'a', gross: '240', vat: '40' }),
    makeLine({ type: ProfitLineType.SALE, orderItemId: 'b', gross: '60', vat: '10' }),
    makeLine({ type: ProfitLineType.COMMISSION, orderItemId: 'a', gross: '24', vat: '4' }),
    makeLine({ type: ProfitLineType.STOPPAGE, orderItemId: 'a', gross: '2.50' }),
    itemCost('a', ProfitLineType.COST_COGS, '90.00', '15.00'),
    itemCost('a', ProfitLineType.COST_OTHER, '2.00', '0.33'),
    itemCost('b', ProfitLineType.COST_COGS, '30.00', '5.00'),
    itemCost('b', ProfitLineType.COST_OTHER, '1.00', '0.17'),
    itemCost(null, ProfitLineType.SELLER_ORDER_EXPENSE, '4.00', '0.67'),
  ];
  const freeKeychain = itemCost('a', ProfitLineType.COST_OTHER, '0.00', '0.00');

  it.each(['BEST_KNOWN', 'ESTIMATE'] as const)(
    'a zero line changes no statement figure in the %s view',
    (view) => {
      const { selectedLines: linesBefore, ...before } = statementOf(soldLines(), { view });
      const { selectedLines: linesAfter, ...after } = statementOf([...soldLines(), freeKeychain], {
        view,
      });

      expect(linesAfter).toHaveLength(linesBefore.length + 1);
      expect(before.costGross.toFixed(2)).toBe('127.00');
      expect(before.vat.input.toFixed(2)).toBe('25.17');
      expect(after).toEqual(before);
    },
  );
});

describe('computeProfitStatement with extra expenses left on returned units', () => {
  const sale = (gross: string): ProfitLine => makeLine({ type: ProfitLineType.SALE, gross });
  const saleReturn = (gross: string): ProfitLine =>
    makeLine({ type: ProfitLineType.SALE_RETURN, gross });
  /** Sale 140.00, purchase cost 100.00, per-unit extra 5.00, per-order expense 12.00, no VAT. */
  const soldLines = (): ProfitLine[] => [
    sale('140'),
    sellerCost(ProfitLineType.COST_COGS, '100'),
    sellerCost(ProfitLineType.COST_OTHER, '5'),
    sellerCost(ProfitLineType.SELLER_ORDER_EXPENSE, '12'),
  ];

  /** The cost total, the net profit and the return on cost, as text. */
  function figuresOf(lines: ProfitLine[], keptGross: string): unknown {
    const s = statementOf(lines, { returnedCostKeptGross: new Decimal(keptGross) });
    return {
      costGross: s.costGross.toFixed(2),
      netProfit: s.netProfit?.toFixed(2) ?? null,
      costMarkupPct: s.costMarkupPct?.toFixed(2) ?? null,
    };
  }

  it('an order without a return reports its return on cost over every cost', () => {
    expect(figuresOf(soldLines(), '0')).toEqual({
      costGross: '117.00',
      netProfit: '23.00',
      costMarkupPct: '19.66',
    });
  });

  it('a full return that keeps the per-unit extra reports no return on cost', () => {
    const lines = [
      ...soldLines(),
      saleReturn('140'),
      sellerCost(ProfitLineType.COST_RETURN, '100'),
    ];

    expect(figuresOf(lines, '5')).toEqual({
      costGross: '17.00',
      netProfit: '-17.00',
      costMarkupPct: null,
    });
  });

  it('a partial return keeps the return on cost', () => {
    const lines = [...soldLines(), saleReturn('70'), sellerCost(ProfitLineType.COST_RETURN, '50')];

    // The whole extra stays in the cost: 50.00 + 5.00 + 12.00.
    expect(figuresOf(lines, '2.50')).toEqual({
      costGross: '67.00',
      netProfit: '3.00',
      costMarkupPct: '4.48',
    });
  });

  it('one item fully returned next to a kept item keeps the return on cost', () => {
    const lines = [
      sale('90'),
      sale('50'),
      sellerCost(ProfitLineType.COST_COGS, '60'),
      sellerCost(ProfitLineType.COST_COGS, '40'),
      sellerCost(ProfitLineType.COST_OTHER, '5'),
      saleReturn('90'),
      sellerCost(ProfitLineType.COST_RETURN, '60'),
    ];

    expect(figuresOf(lines, '5')).toEqual({
      costGross: '45.00',
      netProfit: '5.00',
      costMarkupPct: '11.11',
    });
  });

  it('a zero purchase cost with an extra expense keeps its return on cost', () => {
    const lines = [sale('140'), sellerCost(ProfitLineType.COST_OTHER, '5')];

    expect(figuresOf(lines, '0')).toEqual({
      costGross: '5.00',
      netProfit: '135.00',
      costMarkupPct: '2700.00',
    });
  });

  it('a zero purchase cost with an extra expense loses it when everything came back', () => {
    const lines = [sale('140'), sellerCost(ProfitLineType.COST_OTHER, '5'), saleReturn('140')];

    expect(figuresOf(lines, '5')).toEqual({
      costGross: '5.00',
      netProfit: '-5.00',
      costMarkupPct: null,
    });
  });

  it('a settled sale return without a cost return keeps its return on cost', () => {
    expect(figuresOf([...soldLines(), saleReturn('140')], '0')).toEqual({
      costGross: '117.00',
      netProfit: '-117.00',
      costMarkupPct: '-100.00',
    });
  });
});

describe('computeProfitStatement per-view issues', () => {
  /** basic() without its shipping estimate: the leg the engine could not price. */
  const withoutShippingEstimate = (): ProfitLine[] =>
    basic().filter((line) => line.type !== ProfitLineType.SHIPPING);
  const outboundInvoice = (): ProfitLine =>
    makeLine({
      type: ProfitLineType.SHIPPING,
      gross: '9',
      vat: '1.50',
      certainty: ProfitLineCertainty.ACTUAL,
      source: ProfitLineSource.CARGO_INVOICE,
    });
  const returnInvoice = (): ProfitLine =>
    makeLine({
      type: ProfitLineType.RETURN_SHIPPING,
      gross: '4',
      vat: '0.50',
      certainty: ProfitLineCertainty.ACTUAL,
      source: ProfitLineSource.CARGO_INVOICE,
    });
  const carrierNotRecognized: ProfitIssue = {
    code: ProfitIssueCode.CARRIER_NOT_RECOGNIZED,
    orderItemId: null,
    detail: 'Yeni Kargo Marketplace',
  };

  it('lets an outbound cargo invoice lift a not-recognized carrier in the best-known view', () => {
    const lines = [...withoutShippingEstimate(), outboundInvoice()];
    const issues = [carrierNotRecognized];

    const bestKnown = statementOf(lines, { issues });
    // The sale and commission are still estimates, so the invoice alone settles partially.
    expect(bestKnown.status).toBe(ProfitStatus.PARTIALLY_SETTLED);
    expect(bestKnown.netProfit?.toFixed(2)).toBe('31.50');
    expect(bestKnown.issues).toEqual([]);

    // The estimate view is the order-time estimate: it still cannot price the shipping.
    const estimate = statementOf(lines, { issues, view: 'ESTIMATE' });
    expect(estimate.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(estimate.netProfit).toBeNull();
    expect(estimate.issues).toEqual(issues);
  });

  it('lets an outbound cargo invoice lift an outbound shipping estimate cause', () => {
    const lines = [...withoutShippingEstimate(), outboundInvoice()];
    const issues: ProfitIssue[] = [
      {
        code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
        orderItemId: null,
        detail: 'DESI_OVERFLOW',
      },
    ];

    expect(statementOf(lines, { issues }).status).not.toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(statementOf(lines, { issues, view: 'ESTIMATE' }).status).toBe(
      ProfitStatus.NOT_COMPUTABLE,
    );
  });

  it('lets a return cargo invoice lift only the return shipping cause', () => {
    const returnCause: ProfitIssue = {
      code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
      orderItemId: null,
      detail: 'RETURN_UNKNOWN_DESI',
    };

    const lifted = statementOf([...basic(), returnInvoice()], { issues: [returnCause] });
    expect(lifted.status).not.toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(lifted.issues).toEqual([]);

    // An outbound invoice is not the return leg's invoice.
    const crossLeg = statementOf([...withoutShippingEstimate(), outboundInvoice()], {
      issues: [returnCause],
    });
    expect(crossLeg.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(crossLeg.issues).toEqual([returnCause]);
  });

  it('keeps a cause that is not about the cargo even with both invoices', () => {
    const lines = [...withoutShippingEstimate(), outboundInvoice(), returnInvoice()];
    const issues: ProfitIssue[] = [
      carrierNotRecognized,
      { code: ProfitIssueCode.REFERENCE_DATA_MISSING, orderItemId: null, detail: 'FEE:STOPPAGE' },
    ];

    const bestKnown = statementOf(lines, { issues });
    expect(bestKnown.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(bestKnown.issues).toEqual([issues[1]]);
  });
});
