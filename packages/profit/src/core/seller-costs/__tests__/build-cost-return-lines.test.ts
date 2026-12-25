import { Decimal } from 'decimal.js';
import {
  CostChargeBasis,
  CostProfileType,
  ProfitLineCertainty,
  ProfitLineLevel,
  ProfitLineSource,
  ProfitLineType,
} from '@pazarsync/db/enums';
import { describe, expect, it } from 'vitest';

import { makeLine } from '../../../__tests__/helpers/make-profit-line';
import { type ProfitLine } from '../../profit-line';
import { buildCostReturnLines } from '../build-cost-return-lines';

function ratioMap(entries: readonly (readonly [string, string])[]): ReadonlyMap<string, Decimal> {
  return new Map(entries.map(([orderItemId, ratio]) => [orderItemId, new Decimal(ratio)]));
}

describe('buildCostReturnLines', () => {
  it('returns the accepted share of every cost line', () => {
    const costLines: ProfitLine[] = [
      makeLine({
        type: ProfitLineType.COST_COGS,
        gross: '233.00',
        vat: '21.18',
        orderItemId: 'a',
        certainty: ProfitLineCertainty.ACTUAL,
        source: ProfitLineSource.SELLER_INPUT,
      }),
      makeLine({
        type: ProfitLineType.COST_COGS,
        gross: '200.00',
        vat: '33.33',
        orderItemId: 'b',
        certainty: ProfitLineCertainty.ACTUAL,
        source: ProfitLineSource.SELLER_INPUT,
      }),
    ];

    const { lines } = buildCostReturnLines({
      costLines,
      ratioByItem: ratioMap([
        ['a', '1'],
        ['b', '0.5'],
      ]),
      purchaseCostOnly: false,
    });

    expect(lines).toHaveLength(2);

    const first = lines[0];
    expect(first?.type).toBe(ProfitLineType.COST_RETURN);
    expect(first?.level).toBe(ProfitLineLevel.ITEM);
    expect(first?.orderItemId).toBe('a');
    expect(first?.amount.gross.toFixed(2)).toBe('233.00');
    expect(first?.amount.vat.toFixed(2)).toBe('21.18');
    expect(first?.certainty).toBe(ProfitLineCertainty.ACTUAL);
    expect(first?.source).toBe(ProfitLineSource.SELLER_INPUT);
    expect(first?.inputs).toEqual({ returnOf: ProfitLineType.COST_COGS });

    const second = lines[1];
    expect(second?.orderItemId).toBe('b');
    expect(second?.amount.gross.toFixed(2)).toBe('100.00');
    expect(second?.amount.vat.toFixed(2)).toBe('16.67');
  });

  it('ignores lines that are not seller cost lines', () => {
    const { lines } = buildCostReturnLines({
      costLines: [
        makeLine({
          type: ProfitLineType.COMMISSION,
          gross: '93.34',
          vat: '15.56',
          orderItemId: 'a',
        }),
        makeLine({ type: ProfitLineType.SALE, gross: '491.28', vat: '44.66', orderItemId: 'b' }),
        makeLine({
          type: ProfitLineType.COST_RETURN,
          gross: '100.00',
          vat: '16.67',
          orderItemId: 'c',
        }),
      ],
      ratioByItem: ratioMap([
        ['a', '1'],
        ['b', '1'],
        ['c', '1'],
      ]),
      purchaseCostOnly: false,
    });

    expect(lines).toEqual([]);
  });

  it('skips a return share that rounds to zero', () => {
    const costLines: ProfitLine[] = [
      makeLine({ type: ProfitLineType.COST_COGS, gross: '0.01', vat: '0.00', orderItemId: 'a' }),
    ];

    const { lines } = buildCostReturnLines({
      costLines,
      ratioByItem: ratioMap([['a', '0.4']]),
      purchaseCostOnly: false,
    });

    expect(lines).toEqual([]);
  });

  it('rejects a return ratio above one', () => {
    const costLines: ProfitLine[] = [
      makeLine({ type: ProfitLineType.COST_COGS, gross: '100.00', vat: '16.67', orderItemId: 'a' }),
    ];

    expect(() =>
      buildCostReturnLines({
        costLines,
        ratioByItem: ratioMap([['a', '1.5']]),
        purchaseCostOnly: false,
      }),
    ).toThrow(RangeError);
  });
});

describe('buildCostReturnLines and the extra expenses of the returned units', () => {
  /** A cost line of one item, or of the parcel for a per-order expense. */
  const costLine = (type: ProfitLineType, gross: string, vat: string): ProfitLine =>
    makeLine({
      type,
      gross,
      vat,
      ...(type === ProfitLineType.SELLER_ORDER_EXPENSE ? {} : { orderItemId: 'a' }),
      certainty: ProfitLineCertainty.ACTUAL,
      source: ProfitLineSource.SELLER_INPUT,
    });
  const PURCHASE = costLine(ProfitLineType.COST_COGS, '225.00', '37.50');
  const CARD = costLine(ProfitLineType.COST_OTHER, '5.00', '0.83');

  /** The lines as [item, gross, VAT, the returned line type], and the gross left spent. */
  function returnOf(
    costLines: readonly ProfitLine[],
    params: { readonly ratio: readonly [string, string]; readonly purchaseCostOnly: boolean },
  ): { readonly lines: unknown[][]; readonly keptGross: string } {
    const { lines, keptGross } = buildCostReturnLines({
      costLines,
      ratioByItem: ratioMap([params.ratio]),
      purchaseCostOnly: params.purchaseCostOnly,
    });
    return {
      lines: lines.map((line) => [
        line.orderItemId,
        line.amount.gross.toFixed(2),
        line.amount.vat.toFixed(2),
        line.inputs.returnOf,
      ]),
      keptGross: keptGross.toFixed(2),
    };
  }

  it('under the old rule every cost line is returned and nothing is kept', () => {
    expect(returnOf([PURCHASE, CARD], { ratio: ['a', '0.4'], purchaseCostOnly: false })).toEqual({
      lines: [
        ['a', '90.00', '15.00', ProfitLineType.COST_COGS],
        ['a', '2.00', '0.33', ProfitLineType.COST_OTHER],
      ],
      keptGross: '0.00',
    });
  });

  it('only the purchase cost is taken back', () => {
    expect(returnOf([PURCHASE, CARD], { ratio: ['a', '0.4'], purchaseCostOnly: true })).toEqual({
      lines: [['a', '90.00', '15.00', ProfitLineType.COST_COGS]],
      keptGross: '2.00',
    });
  });

  it('a full return keeps the whole extra expense', () => {
    expect(returnOf([PURCHASE, CARD], { ratio: ['a', '1'], purchaseCostOnly: true })).toEqual({
      lines: [['a', '225.00', '37.50', ProfitLineType.COST_COGS]],
      keptGross: '5.00',
    });
  });

  it('an item without an accepted return gives back nothing and keeps nothing', () => {
    expect(returnOf([PURCHASE, CARD], { ratio: ['b', '1'], purchaseCostOnly: true })).toEqual({
      lines: [],
      keptGross: '0.00',
    });
  });

  it('a parcel line is neither returned nor counted as kept', () => {
    const bag = costLine(ProfitLineType.SELLER_ORDER_EXPENSE, '4.00', '0.67');

    expect(returnOf([PURCHASE, CARD, bag], { ratio: ['a', '1'], purchaseCostOnly: true })).toEqual({
      lines: [['a', '225.00', '37.50', ProfitLineType.COST_COGS]],
      keptGross: '5.00',
    });
  });

  it('a zero purchase cost writes no return line and its extra expense still counts as kept', () => {
    const freePurchase = costLine(ProfitLineType.COST_COGS, '0.00', '0.00');
    const card = costLine(ProfitLineType.COST_OTHER, '1.00', '0.17');

    expect(returnOf([freePurchase, card], { ratio: ['a', '1'], purchaseCostOnly: true })).toEqual({
      lines: [],
      keptGross: '1.00',
    });
  });

  describe('what a cost return line records', () => {
    const purchase: ProfitLine = {
      ...PURCHASE,
      inputs: {
        profileId: 'profile-1',
        profileType: CostProfileType.COGS,
        chargeBasis: CostChargeBasis.PER_UNIT,
        versionEffectiveFrom: '2026-01-01T00:00:00.000Z',
        linkQuantity: '1',
      },
    };
    const inputsOf = (purchaseCostOnly: boolean): unknown =>
      buildCostReturnLines({
        costLines: [purchase],
        ratioByItem: ratioMap([['a', '1']]),
        purchaseCostOnly,
      }).lines.map((line) => line.inputs);

    it('the cost return records the profile and the version of the line it takes back', () => {
      expect(inputsOf(true)).toEqual([
        {
          returnOf: ProfitLineType.COST_COGS,
          profileId: 'profile-1',
          versionEffectiveFrom: '2026-01-01T00:00:00.000Z',
        },
      ]);
    });

    it('under the old rule the inputs are returnOf alone', () => {
      expect(inputsOf(false)).toEqual([{ returnOf: ProfitLineType.COST_COGS }]);
    });
  });
});
