import { Decimal } from 'decimal.js';
import {
  CostChargeBasis,
  CostProfileType,
  ProfitIssueCode,
  ProfitLineCertainty,
  ProfitLineLevel,
  ProfitLineSource,
  ProfitLineType,
} from '@pazarsync/db/enums';
import { getBusinessDayRangeOfDate } from '@pazarsync/utils';
import { describe, expect, it } from 'vitest';

import { makeItem, makeParcel } from '../../../__tests__/fixtures/parcel-builders';
import {
  cutoversFrom,
  NO_PROFIT_RULE_CUTOVERS,
  perOrderExpenseCutoversFrom,
} from '../../../__tests__/fixtures/profit-rule-cutovers';
import { type ParcelSnapshot } from '../../parcel-snapshot';
import { type ProfitLine } from '../../profit-line';
import {
  buildSellerCostLines,
  type CostProfileVersionInput,
  type ItemCostInput,
  type ItemCostProfileInput,
} from '../build-seller-cost-lines';
import { type ProfitRuleCutovers } from '../purchase-cost-rule';

interface MakeVersionParams {
  readonly id?: string;
  readonly quickAmount?: boolean;
  readonly type?: CostProfileType;
  readonly chargeBasis?: CostChargeBasis;
  readonly effectiveFrom: string;
  readonly versionNumber?: number;
  readonly amountGross: string;
  readonly vatRatePct?: string;
  readonly archivedAt?: string | null;
}

function makeVersion(params: MakeVersionParams): CostProfileVersionInput {
  return {
    id: params.id ?? 'version-1',
    quickAmount: params.quickAmount ?? false,
    type: params.type ?? CostProfileType.COGS,
    chargeBasis: params.chargeBasis ?? CostChargeBasis.PER_UNIT,
    effectiveFrom: new Date(params.effectiveFrom),
    versionNumber: params.versionNumber ?? 1,
    amountGross: new Decimal(params.amountGross),
    vatRatePct: new Decimal(params.vatRatePct ?? '20'),
    archivedAt:
      params.archivedAt === undefined || params.archivedAt === null
        ? null
        : new Date(params.archivedAt),
  };
}

function makeProfile(
  profileId: string,
  versions: readonly CostProfileVersionInput[],
  linkQuantity = 1,
): ItemCostProfileInput {
  return { profileId, linkQuantity, versions };
}

function makeCost(orderItemId: string, profiles: readonly ItemCostProfileInput[]): ItemCostInput {
  return { orderItemId, profiles };
}

/** Runs the cost module under the old cost rule unless a case passes its own cutovers. */
function build(params: {
  readonly snapshot: ParcelSnapshot;
  readonly costs: readonly ItemCostInput[];
  readonly cutovers?: ProfitRuleCutovers;
}): ReturnType<typeof buildSellerCostLines> {
  return buildSellerCostLines({
    snapshot: params.snapshot,
    costs: params.costs,
    cutovers: params.cutovers ?? NO_PROFIT_RULE_CUTOVERS,
  });
}

/** A line as [type, gross, VAT]. */
function typeAndAmount(line: ProfitLine): string[] {
  return [line.type, line.amount.gross.toFixed(2), line.amount.vat.toFixed(2)];
}

describe('buildSellerCostLines', () => {
  it('builds a cost line from the version valid at the order date', () => {
    const snapshot = makeParcel({ items: [makeItem({ orderItemId: 'a', listGross: '500' })] });
    const { lines, issues } = build({
      snapshot,
      costs: [
        makeCost('a', [
          makeProfile('p1', [
            makeVersion({
              effectiveFrom: '2026-10-01T00:00:00Z',
              amountGross: '233.00',
              vatRatePct: '10',
            }),
          ]),
        ]),
      ],
    });

    expect(issues).toEqual([]);
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line?.type).toBe(ProfitLineType.COST_COGS);
    expect(line?.level).toBe(ProfitLineLevel.ITEM);
    expect(line?.orderItemId).toBe('a');
    expect(line?.amount.gross.toFixed(2)).toBe('233.00');
    expect(line?.amount.vat.toFixed(2)).toBe('21.18');
    expect(line?.certainty).toBe(ProfitLineCertainty.ACTUAL);
    expect(line?.source).toBe(ProfitLineSource.SELLER_INPUT);
    expect(line?.inputs).toEqual({
      profileId: 'p1',
      profileType: CostProfileType.COGS,
      chargeBasis: CostChargeBasis.PER_UNIT,
      versionId: 'version-1',
      versionEffectiveFrom: new Date('2026-10-01T00:00:00Z').toISOString(),
      unitAmountGross: '233.00',
      quickAmount: false,
      linkQuantity: '1',
    });
  });

  it('the line type and inputs.profileType come from the chosen version, not from another version of the same profile', () => {
    const versions = [
      makeVersion({
        type: CostProfileType.OTHER,
        effectiveFrom: '2026-10-01T00:00:00Z',
        versionNumber: 1,
        amountGross: '100.00',
      }),
      makeVersion({
        type: CostProfileType.COGS,
        effectiveFrom: '2026-11-01T00:00:00Z',
        versionNumber: 2,
        amountGross: '100.00',
      }),
    ];
    const runAt = (orderDate: string): ReturnType<typeof buildSellerCostLines> =>
      build({
        snapshot: makeParcel({
          orderDate: new Date(orderDate),
          items: [makeItem({ orderItemId: 'a', listGross: '500' })],
        }),
        costs: [makeCost('a', [makeProfile('p1', versions)])],
      });

    const underFirst = runAt('2026-10-15T09:00:00Z');
    expect(underFirst.issues).toEqual([]);
    expect(underFirst.lines).toHaveLength(1);
    expect(underFirst.lines[0]?.type).toBe(ProfitLineType.COST_OTHER);
    expect(underFirst.lines[0]?.inputs).toMatchObject({ profileType: CostProfileType.OTHER });

    const underSecond = runAt('2026-11-15T09:00:00Z');
    expect(underSecond.issues).toEqual([]);
    expect(underSecond.lines).toHaveLength(1);
    expect(underSecond.lines[0]?.type).toBe(ProfitLineType.COST_COGS);
    expect(underSecond.lines[0]?.inputs).toMatchObject({ profileType: CostProfileType.COGS });
  });

  it('picks the version by order date and falls back to the first version', () => {
    const versions = [
      makeVersion({
        effectiveFrom: '2026-10-01T00:00:00Z',
        amountGross: '100.00',
        vatRatePct: '20',
      }),
      makeVersion({
        effectiveFrom: '2026-10-20T00:00:00Z',
        amountGross: '120.00',
        vatRatePct: '20',
      }),
    ];
    const runAt = (orderDate: string): ReturnType<typeof buildSellerCostLines> =>
      build({
        snapshot: makeParcel({
          orderDate: new Date(orderDate),
          items: [makeItem({ orderItemId: 'a', listGross: '500' })],
        }),
        costs: [makeCost('a', [makeProfile('p1', versions)])],
      });

    const onDate = runAt('2026-10-15T09:00:00Z');
    expect(onDate.issues).toEqual([]);
    expect(onDate.lines[0]?.amount.gross.toFixed(2)).toBe('100.00');
    expect(onDate.lines[0]?.amount.vat.toFixed(2)).toBe('16.67');

    const beforeFirst = runAt('2026-09-01T09:00:00Z');
    expect(beforeFirst.lines[0]?.amount.gross.toFixed(2)).toBe('100.00');
    expect(beforeFirst.lines[0]?.amount.vat.toFixed(2)).toBe('16.67');

    const afterSecond = runAt('2026-10-25T09:00:00Z');
    expect(afterSecond.lines[0]?.amount.gross.toFixed(2)).toBe('120.00');
    expect(afterSecond.lines[0]?.amount.vat.toFixed(2)).toBe('20.00');
  });

  it('breaks an effective-date tie with the higher version number', () => {
    const versions = [
      makeVersion({
        effectiveFrom: '2026-10-01T00:00:00Z',
        versionNumber: 1,
        amountGross: '100.00',
        vatRatePct: '20',
      }),
      makeVersion({
        effectiveFrom: '2026-10-01T00:00:00Z',
        versionNumber: 2,
        amountGross: '120.00',
        vatRatePct: '20',
      }),
    ];
    const { lines, issues } = build({
      snapshot: makeParcel({
        orderDate: new Date('2026-10-15T09:00:00Z'),
        items: [makeItem({ orderItemId: 'a', listGross: '500' })],
      }),
      costs: [makeCost('a', [makeProfile('p1', versions)])],
    });

    expect(issues).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.amount.gross.toFixed(2)).toBe('120.00');
  });

  it('falls back to the earliest version, the lower number on a tie', () => {
    const versions = [
      makeVersion({
        effectiveFrom: '2026-10-10T00:00:00Z',
        versionNumber: 2,
        amountGross: '120.00',
        vatRatePct: '20',
      }),
      makeVersion({
        effectiveFrom: '2026-10-10T00:00:00Z',
        versionNumber: 1,
        amountGross: '100.00',
        vatRatePct: '20',
      }),
    ];
    const { lines, issues } = build({
      snapshot: makeParcel({
        orderDate: new Date('2026-09-01T09:00:00Z'),
        items: [makeItem({ orderItemId: 'a', listGross: '500' })],
      }),
      costs: [makeCost('a', [makeProfile('p1', versions)])],
    });

    expect(issues).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.amount.gross.toFixed(2)).toBe('100.00');
  });

  it('reads the archived state from the version valid at the order date', () => {
    const versions = [
      makeVersion({
        effectiveFrom: '2026-10-01T00:00:00Z',
        amountGross: '100.00',
        vatRatePct: '20',
        archivedAt: null,
      }),
      makeVersion({
        effectiveFrom: '2026-10-10T00:00:00Z',
        amountGross: '100.00',
        vatRatePct: '20',
        archivedAt: '2026-10-10T00:00:00Z',
      }),
      makeVersion({
        effectiveFrom: '2026-10-20T00:00:00Z',
        amountGross: '100.00',
        vatRatePct: '20',
        archivedAt: null,
      }),
    ];
    const runAt = (orderDate: string): ReturnType<typeof buildSellerCostLines> =>
      build({
        snapshot: makeParcel({
          orderDate: new Date(orderDate),
          items: [makeItem({ orderItemId: 'a', listGross: '500' })],
        }),
        costs: [makeCost('a', [makeProfile('p1', versions)])],
      });

    const beforeArchive = runAt('2026-10-05T09:00:00Z');
    expect(beforeArchive.issues).toEqual([]);
    expect(beforeArchive.lines).toHaveLength(1);
    expect(beforeArchive.lines[0]?.amount.gross.toFixed(2)).toBe('100.00');

    const duringArchive = runAt('2026-10-15T09:00:00Z');
    expect(duringArchive.lines).toEqual([]);
    expect(duringArchive.issues).toEqual([
      { code: ProfitIssueCode.MISSING_COST, orderItemId: 'a', detail: null },
    ]);

    const afterUnarchive = runAt('2026-10-25T09:00:00Z');
    expect(afterUnarchive.issues).toEqual([]);
    expect(afterUnarchive.lines).toHaveLength(1);
    expect(afterUnarchive.lines[0]?.amount.gross.toFixed(2)).toBe('100.00');
  });

  it('treats a zero-amount profile as costed and writes its line of 0.00', () => {
    const snapshot = makeParcel({ items: [makeItem({ orderItemId: 'a', listGross: '500' })] });
    const { lines, issues } = build({
      snapshot,
      costs: [
        makeCost('a', [
          makeProfile('p1', [
            makeVersion({
              effectiveFrom: '2026-10-01T00:00:00Z',
              amountGross: '0',
              vatRatePct: '20',
            }),
          ]),
        ]),
      ],
    });

    expect(issues).toEqual([]);
    expect(lines.map(typeAndAmount)).toEqual([[ProfitLineType.COST_COGS, '0.00', '0.00']]);
  });

  it('skips cancelled items', () => {
    const snapshot = makeParcel({
      items: [
        makeItem({ orderItemId: 'a', listGross: '500', isCancelled: true }),
        makeItem({ orderItemId: 'b', listGross: '500' }),
      ],
    });
    const { lines, issues } = build({
      snapshot,
      costs: [
        makeCost('a', [
          makeProfile('p1', [
            makeVersion({
              effectiveFrom: '2026-10-01T00:00:00Z',
              amountGross: '233.00',
              vatRatePct: '10',
            }),
          ]),
        ]),
        makeCost('b', [
          makeProfile('p2', [
            makeVersion({
              effectiveFrom: '2026-10-01T00:00:00Z',
              amountGross: '100.00',
              vatRatePct: '20',
            }),
          ]),
        ]),
      ],
    });

    expect(issues).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.orderItemId).toBe('b');
    expect(lines[0]?.amount.gross.toFixed(2)).toBe('100.00');
  });

  it('writes one line per profile when an item has two profiles of the same type', () => {
    const snapshot = makeParcel({ items: [makeItem({ orderItemId: 'a', listGross: '500' })] });
    const { lines, issues } = build({
      snapshot,
      costs: [
        makeCost('a', [
          makeProfile('p1', [
            makeVersion({
              effectiveFrom: '2026-10-01T00:00:00Z',
              amountGross: '100.00',
              vatRatePct: '20',
            }),
          ]),
          makeProfile('p2', [
            makeVersion({
              effectiveFrom: '2026-10-01T00:00:00Z',
              amountGross: '20.00',
              vatRatePct: '20',
            }),
          ]),
        ]),
      ],
    });

    expect(issues).toEqual([]);
    expect(lines).toHaveLength(2);
    expect(lines[0]?.type).toBe(ProfitLineType.COST_COGS);
    expect(lines[0]?.amount.gross.toFixed(2)).toBe('100.00');
    expect(lines[0]?.amount.vat.toFixed(2)).toBe('16.67');
    expect(lines[1]?.type).toBe(ProfitLineType.COST_COGS);
    expect(lines[1]?.amount.gross.toFixed(2)).toBe('20.00');
    expect(lines[1]?.amount.vat.toFixed(2)).toBe('3.33');
  });

  it('throws on a cost entry for an unknown item', () => {
    const snapshot = makeParcel({ items: [makeItem({ orderItemId: 'a', listGross: '500' })] });
    expect(() =>
      build({
        snapshot,
        costs: [
          makeCost('zzz', [
            makeProfile('p1', [
              makeVersion({ effectiveFrom: '2026-10-01T00:00:00Z', amountGross: '100.00' }),
            ]),
          ]),
        ],
      }),
    ).toThrow(RangeError);
  });
});

describe('buildSellerCostLines with a link quantity', () => {
  /** One item ordered `ordered` times, with a purchase cost of `amountGross` linked `linkQuantity` times. */
  function buildWithLinkQuantity(params: {
    readonly amountGross: string;
    readonly linkQuantity: number;
    readonly ordered: number;
  }): ReturnType<typeof buildSellerCostLines> {
    return build({
      snapshot: makeParcel({
        items: [makeItem({ orderItemId: 'a', listGross: '500', quantity: params.ordered })],
      }),
      costs: [
        makeCost('a', [
          makeProfile(
            'p1',
            [
              makeVersion({
                effectiveFrom: '2026-10-01T00:00:00Z',
                amountGross: params.amountGross,
              }),
            ],
            params.linkQuantity,
          ),
        ]),
      ],
    });
  }

  it('link quantity 1 gives the amount of the ordered quantity alone', () => {
    const { lines, issues } = buildWithLinkQuantity({
      amountGross: '4.50',
      linkQuantity: 1,
      ordered: 2,
    });

    expect(issues).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.amount.gross.toFixed(2)).toBe('9.00');
    expect(lines[0]?.amount.vat.toFixed(2)).toBe('1.50');
    expect(lines[0]?.inputs).toMatchObject({ linkQuantity: '1' });
  });

  it('4,50 with link quantity 10 and ordered quantity 2 is 90,00 gross, VAT taken from 90,00', () => {
    const { lines, issues } = buildWithLinkQuantity({
      amountGross: '4.50',
      linkQuantity: 10,
      ordered: 2,
    });

    expect(issues).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.amount.gross.toFixed(2)).toBe('90.00');
    expect(lines[0]?.amount.vat.toFixed(2)).toBe('15.00');
  });

  it('the VAT is rounded once, on the multiplied gross, not per piece', () => {
    // One piece of 1,00 holds 0,17 VAT (0,1666...); 30 pieces hold 5,00, not 30 x 0,17.
    const { lines } = buildWithLinkQuantity({ amountGross: '1.00', linkQuantity: 10, ordered: 3 });

    expect(lines[0]?.amount.gross.toFixed(2)).toBe('30.00');
    expect(lines[0]?.amount.vat.toFixed(2)).toBe('5.00');
  });

  it("the line's inputs carry linkQuantity as the string '10'", () => {
    const { lines } = buildWithLinkQuantity({ amountGross: '4.50', linkQuantity: 10, ordered: 1 });

    expect(lines[0]?.inputs).toEqual({
      profileId: 'p1',
      profileType: CostProfileType.COGS,
      chargeBasis: CostChargeBasis.PER_UNIT,
      versionId: 'version-1',
      versionEffectiveFrom: new Date('2026-10-01T00:00:00Z').toISOString(),
      unitAmountGross: '4.50',
      quickAmount: false,
      linkQuantity: '10',
    });
  });

  it('an extra expense with link quantity 1 next to it is unchanged', () => {
    const { lines, issues } = build({
      snapshot: makeParcel({
        items: [makeItem({ orderItemId: 'a', listGross: '500', quantity: 2 })],
      }),
      costs: [
        makeCost('a', [
          makeProfile(
            'purchase',
            [makeVersion({ effectiveFrom: '2026-10-01T00:00:00Z', amountGross: '4.50' })],
            10,
          ),
          makeProfile('extra', [
            makeVersion({
              type: CostProfileType.OTHER,
              effectiveFrom: '2026-10-01T00:00:00Z',
              amountGross: '3.00',
            }),
          ]),
        ]),
      ],
    });

    expect(issues).toEqual([]);
    expect(lines.map(typeAndAmount)).toEqual([
      [ProfitLineType.COST_COGS, '90.00', '15.00'],
      [ProfitLineType.COST_OTHER, '6.00', '1.00'],
    ]);
  });

  it.each([0, -1, 1.5, Number.NaN])('link quantity %s throws RangeError', (linkQuantity) => {
    expect(() => buildWithLinkQuantity({ amountGross: '4.50', linkQuantity, ordered: 1 })).toThrow(
      RangeError,
    );
  });

  it('a zero amount times 10 writes a line of 0.00 and still counts as costed', () => {
    const { lines, issues } = buildWithLinkQuantity({
      amountGross: '0',
      linkQuantity: 10,
      ordered: 2,
    });

    expect(issues).toEqual([]);
    expect(lines.map(typeAndAmount)).toEqual([[ProfitLineType.COST_COGS, '0.00', '0.00']]);
  });
});

describe('buildSellerCostLines under the purchase cost rule', () => {
  // makeParcel's default order date (2026-10-28T09:00:00Z) is on the Istanbul business
  // day 2026-10-28. A cutover at that day's start puts the order under the rule; a
  // cutover at the next day's start (the order's own day end) leaves it on the old rule.
  const RULE_IN_FORCE = cutoversFrom(getBusinessDayRangeOfDate('2026-10-28').start);
  const RULE_FROM_NEXT_DAY = cutoversFrom(getBusinessDayRangeOfDate('2026-10-29').start);

  const snapshot = makeParcel({ items: [makeItem({ orderItemId: 'a', listGross: '500' })] });

  function extraExpense(profileId: string, amountGross = '12.00'): ItemCostProfileInput {
    return makeProfile(profileId, [
      makeVersion({
        type: CostProfileType.OTHER,
        effectiveFrom: '2026-10-01T00:00:00Z',
        amountGross,
      }),
    ]);
  }

  it('an item whose only version is an extra expense raises MISSING_COST and still writes its COST_OTHER line', () => {
    const { lines, issues } = build({
      snapshot,
      costs: [makeCost('a', [extraExpense('extra')])],
      cutovers: RULE_IN_FORCE,
    });

    expect(issues).toEqual([
      { code: ProfitIssueCode.MISSING_COST, orderItemId: 'a', detail: null },
    ]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.type).toBe(ProfitLineType.COST_OTHER);
    expect(lines[0]?.amount.gross.toFixed(2)).toBe('12.00');
  });

  it('before the cutover the same item is costed with one COST_OTHER line and no issue', () => {
    const { lines, issues } = build({
      snapshot,
      costs: [makeCost('a', [extraExpense('extra')])],
      cutovers: RULE_FROM_NEXT_DAY,
    });

    expect(issues).toEqual([]);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.type).toBe(ProfitLineType.COST_OTHER);
    expect(lines[0]?.amount.gross.toFixed(2)).toBe('12.00');
  });

  it('a zero-amount product cost next to an extra expense is costed: a COST_COGS line and a COST_OTHER line, no issue', () => {
    const { lines, issues } = build({
      snapshot,
      costs: [
        makeCost('a', [
          makeProfile('zero-purchase', [
            makeVersion({ effectiveFrom: '2026-10-01T00:00:00Z', amountGross: '0' }),
          ]),
          extraExpense('extra'),
        ]),
      ],
      cutovers: RULE_IN_FORCE,
    });

    expect(issues).toEqual([]);
    expect(lines.map((line) => line.type)).toEqual([
      ProfitLineType.COST_COGS,
      ProfitLineType.COST_OTHER,
    ]);
  });

  it('an archived product cost next to an active extra expense raises MISSING_COST', () => {
    const { lines, issues } = build({
      snapshot,
      costs: [
        makeCost('a', [
          makeProfile('archived-purchase', [
            makeVersion({
              effectiveFrom: '2026-10-01T00:00:00Z',
              amountGross: '80.00',
              archivedAt: '2026-10-01T00:00:00Z',
            }),
          ]),
          extraExpense('extra'),
        ]),
      ],
      cutovers: RULE_IN_FORCE,
    });

    expect(issues).toEqual([
      { code: ProfitIssueCode.MISSING_COST, orderItemId: 'a', detail: null },
    ]);
    expect(lines.map((line) => line.type)).toEqual([ProfitLineType.COST_OTHER]);
  });

  it("a quick amount's own COGS version counts", () => {
    // The rule reads the version's role alone: a quick amount is a one-version COGS
    // profile like any product cost, so it makes the item costed.
    const { lines, issues } = build({
      snapshot,
      costs: [
        makeCost('a', [
          makeProfile('quick-amount', [
            makeVersion({
              effectiveFrom: '2026-10-01T00:00:00Z',
              amountGross: '45.00',
              quickAmount: true,
            }),
          ]),
          extraExpense('extra'),
        ]),
      ],
      cutovers: RULE_IN_FORCE,
    });

    expect(issues).toEqual([]);
    expect(lines.map((line) => line.type)).toEqual([
      ProfitLineType.COST_COGS,
      ProfitLineType.COST_OTHER,
    ]);
    expect(lines[0]?.amount.gross.toFixed(2)).toBe('45.00');
  });
});

describe('buildSellerCostLines under the per-order expense rule', () => {
  // makeParcel's default order date (2026-10-28T09:00:00Z) is on the Istanbul business
  // day 2026-10-28. A cutover at that day's start puts the order under the rule; a
  // cutover at the next day's start (the order's own day end) leaves it on the old rule.
  const DAY_START = getBusinessDayRangeOfDate('2026-10-28').start;
  const NEXT_DAY_START = getBusinessDayRangeOfDate('2026-10-29').start;
  const RULE_IN_FORCE = perOrderExpenseCutoversFrom(DAY_START);
  const RULE_FROM_NEXT_DAY = perOrderExpenseCutoversFrom(NEXT_DAY_START);

  const FIRST_VERSION_FROM = '2026-10-01T00:00:00Z';
  const SECOND_VERSION_FROM = '2026-10-10T00:00:00Z';

  /** An order of item a (`quantityA` units, 5 by default) and item b (one unit). */
  function twoItems(quantityA = 5): ParcelSnapshot {
    return makeParcel({
      items: [
        makeItem({ orderItemId: 'a', listGross: '500', quantity: quantityA }),
        makeItem({ orderItemId: 'b', listGross: '100', quantity: 1 }),
      ],
    });
  }

  /** An extra expense charged once per order, at 20 % VAT. */
  function perOrder(
    profileId: string,
    amountGross: string,
    version: Partial<MakeVersionParams> = {},
  ): ItemCostProfileInput {
    return makeProfile(profileId, [
      makeVersion({
        type: CostProfileType.OTHER,
        chargeBasis: CostChargeBasis.PER_ORDER,
        effectiveFrom: FIRST_VERSION_FROM,
        amountGross,
        ...version,
      }),
    ]);
  }

  /** An extra expense charged for every unit, at 20 % VAT. */
  function perUnit(profileId: string, amountGross: string): ItemCostProfileInput {
    return perOrder(profileId, amountGross, { chargeBasis: CostChargeBasis.PER_UNIT });
  }

  /** Every field a test of the rule compares: type, level, item, amounts, applied basis. */
  function summaryOf(
    result: ReturnType<typeof buildSellerCostLines>,
  ): (string | boolean | null | undefined)[][] {
    return result.lines.map((line) => [
      line.type,
      line.level,
      line.orderItemId,
      line.amount.gross.toFixed(2),
      line.amount.vat.toFixed(2),
      line.inputs.chargeBasis,
    ]);
  }

  const itemLine = (orderItemId: string, gross: string, vat: string): string[] => [
    ProfitLineType.COST_OTHER,
    ProfitLineLevel.ITEM,
    orderItemId,
    gross,
    vat,
    CostChargeBasis.PER_UNIT,
  ];
  const parcelLine = (gross: string, vat: string): (string | null)[] => [
    ProfitLineType.SELLER_ORDER_EXPENSE,
    ProfitLineLevel.PARCEL,
    null,
    gross,
    vat,
    CostChargeBasis.PER_ORDER,
  ];

  const bagOnBoth: readonly ItemCostInput[] = [
    makeCost('a', [perOrder('bag', '4.00')]),
    makeCost('b', [perOrder('bag', '4.00')]),
  ];

  it('two items that share one profile write one parcel line', () => {
    const { lines, issues } = build({
      snapshot: twoItems(),
      costs: bagOnBoth,
      cutovers: RULE_IN_FORCE,
    });

    expect(issues).toEqual([]);
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line?.type).toBe(ProfitLineType.SELLER_ORDER_EXPENSE);
    expect(line?.level).toBe(ProfitLineLevel.PARCEL);
    expect(line?.orderItemId).toBeNull();
    expect(line?.certainty).toBe(ProfitLineCertainty.ACTUAL);
    expect(line?.source).toBe(ProfitLineSource.SELLER_INPUT);
    expect(line?.amount.gross.toFixed(2)).toBe('4.00');
    expect(line?.amount.vat.toFixed(2)).toBe('0.67');
    expect(line?.vatRatePct?.toFixed()).toBe('20');
    expect(line?.externalRecord).toBeNull();
    expect(line?.inputs).toEqual({
      profileId: 'bag',
      profileType: CostProfileType.OTHER,
      chargeBasis: CostChargeBasis.PER_ORDER,
      versionId: 'version-1',
      versionEffectiveFrom: new Date(FIRST_VERSION_FROM).toISOString(),
      unitAmountGross: '4.00',
      quickAmount: false,
      linkQuantity: '1',
    });
  });

  it('a profile linked to only one of the two items writes the same line', () => {
    const result = build({
      snapshot: twoItems(),
      costs: [makeCost('a', [perOrder('bag', '4.00')]), makeCost('b', [perUnit('card', '1.00')])],
      cutovers: RULE_IN_FORCE,
    });

    expect(summaryOf(result)).toEqual([itemLine('b', '1.00', '0.17'), parcelLine('4.00', '0.67')]);
  });

  it('the ordered quantity does not multiply it', () => {
    const result = build({
      snapshot: twoItems(50),
      costs: bagOnBoth,
      cutovers: RULE_IN_FORCE,
    });

    expect(summaryOf(result)).toEqual([parcelLine('4.00', '0.67')]);
  });

  it('a per-unit extra expense next to it is unchanged', () => {
    const result = build({
      snapshot: twoItems(),
      costs: [
        makeCost('a', [perOrder('bag', '4.00'), perUnit('card', '1.00')]),
        makeCost('b', [perOrder('bag', '4.00'), perUnit('card', '1.00')]),
      ],
      cutovers: RULE_IN_FORCE,
    });

    expect(result.issues).toEqual([]);
    expect(summaryOf(result)).toEqual([
      itemLine('a', '5.00', '0.83'),
      itemLine('b', '1.00', '0.17'),
      parcelLine('4.00', '0.67'),
    ]);
  });

  it('two profiles write two lines in first-seen order', () => {
    const result = build({
      snapshot: twoItems(),
      costs: [
        makeCost('a', [perOrder('bag', '4.00'), perOrder('tape', '2.50')]),
        makeCost('b', [perOrder('tape', '2.50'), perOrder('bag', '4.00')]),
      ],
      cutovers: RULE_IN_FORCE,
    });

    expect(summaryOf(result)).toEqual([parcelLine('4.00', '0.67'), parcelLine('2.50', '0.42')]);
    expect(result.lines.map((line) => line.inputs.profileId)).toEqual(['bag', 'tape']);
  });

  it('a profile linked only to a cancelled item is not charged; one linked to the remaining item is charged in full', () => {
    const result = build({
      snapshot: makeParcel({
        items: [
          makeItem({ orderItemId: 'a', listGross: '500', quantity: 5 }),
          makeItem({ orderItemId: 'b', listGross: '100', isCancelled: true }),
        ],
      }),
      costs: [
        makeCost('a', [perOrder('bag', '4.00')]),
        makeCost('b', [perOrder('bag', '4.00'), perOrder('tape', '2.50')]),
      ],
      cutovers: RULE_IN_FORCE,
    });

    expect(summaryOf(result)).toEqual([parcelLine('4.00', '0.67')]);
    expect(result.lines[0]?.inputs.profileId).toBe('bag');
  });

  it('before the cutover the same profile is charged per unit', () => {
    const result = build({
      snapshot: twoItems(),
      costs: bagOnBoth,
      cutovers: RULE_FROM_NEXT_DAY,
    });

    expect(result.issues).toEqual([]);
    expect(summaryOf(result)).toEqual([
      itemLine('a', '20.00', '3.33'),
      itemLine('b', '4.00', '0.67'),
    ]);
  });

  it('without a cutover row the same profile is charged per unit', () => {
    const result = build({
      snapshot: twoItems(),
      costs: bagOnBoth,
      cutovers: NO_PROFIT_RULE_CUTOVERS,
    });

    expect(result.issues).toEqual([]);
    expect(summaryOf(result)).toEqual([
      itemLine('a', '20.00', '3.33'),
      itemLine('b', '4.00', '0.67'),
    ]);
  });

  it.each([
    { name: 'on the first item', newerOn: 'a' },
    { name: 'on the second item', newerOn: 'b' },
  ])(
    'two per-order versions of one profile write one line at the newer amount: the newer version $name',
    ({ newerOn }) => {
      const older = perOrder('bag', '4.00', { versionNumber: 1 });
      const newer = perOrder('bag', '6.00', {
        versionNumber: 2,
        effectiveFrom: SECOND_VERSION_FROM,
      });
      const result = build({
        snapshot: twoItems(),
        costs: [
          makeCost('a', [newerOn === 'a' ? newer : older]),
          makeCost('b', [newerOn === 'b' ? newer : older]),
        ],
        cutovers: RULE_IN_FORCE,
      });

      expect(summaryOf(result)).toEqual([parcelLine('6.00', '1.00')]);
      expect(result.lines[0]?.inputs.versionEffectiveFrom).toBe(
        new Date(SECOND_VERSION_FROM).toISOString(),
      );
    },
  );

  it('a per-unit version next to a per-order version of the same profile writes one item line and one parcel line', () => {
    const result = build({
      snapshot: twoItems(),
      costs: [
        makeCost('a', [perUnit('bag', '4.00')]),
        makeCost('b', [
          perOrder('bag', '4.00', { versionNumber: 2, effectiveFrom: SECOND_VERSION_FROM }),
        ]),
      ],
      cutovers: RULE_IN_FORCE,
    });

    expect(summaryOf(result)).toEqual([itemLine('a', '20.00', '3.33'), parcelLine('4.00', '0.67')]);
  });

  it('an archived version writes no line', () => {
    const result = build({
      snapshot: twoItems(),
      costs: [
        makeCost('a', [
          perOrder('archived-bag', '4.00', { archivedAt: FIRST_VERSION_FROM }),
          perUnit('card', '1.00'),
        ]),
        makeCost('b', [perUnit('card', '1.00')]),
      ],
      cutovers: RULE_IN_FORCE,
    });

    expect(summaryOf(result)).toEqual([
      itemLine('a', '5.00', '0.83'),
      itemLine('b', '1.00', '0.17'),
    ]);
    expect(result.issues).toEqual([]);
  });

  it('a zero amount writes one parcel line of 0.00', () => {
    const result = build({
      snapshot: twoItems(),
      costs: [
        makeCost('a', [perOrder('free-bag', '0')]),
        makeCost('b', [perOrder('free-bag', '0')]),
      ],
      cutovers: RULE_IN_FORCE,
    });

    expect(summaryOf(result)).toEqual([parcelLine('0.00', '0.00')]);
    // The zero amount makes both items costed under the role-blind rule.
    expect(result.issues).toEqual([]);
  });

  it('an item with only a per-order expense raises MISSING_COST and the parcel line is still written', () => {
    const purchase = makeProfile('purchase', [
      makeVersion({ effectiveFrom: FIRST_VERSION_FROM, amountGross: '45.00' }),
    ]);
    const result = build({
      snapshot: twoItems(),
      costs: [
        makeCost('a', [purchase, perOrder('bag', '4.00')]),
        makeCost('b', [perOrder('bag', '4.00')]),
      ],
      cutovers: perOrderExpenseCutoversFrom(DAY_START, cutoversFrom(DAY_START)),
    });

    expect(result.issues).toEqual([
      { code: ProfitIssueCode.MISSING_COST, orderItemId: 'b', detail: null },
    ]);
    expect(summaryOf(result)).toEqual([
      [
        ProfitLineType.COST_COGS,
        ProfitLineLevel.ITEM,
        'a',
        '225.00',
        '37.50',
        CostChargeBasis.PER_UNIT,
      ],
      parcelLine('4.00', '0.67'),
    ]);
  });
});

describe('buildSellerCostLines records the components of a cost', () => {
  // makeParcel's default order date is on the Istanbul business day 2026-10-28.
  const DAY_START = getBusinessDayRangeOfDate('2026-10-28').start;
  const RULES_IN_FORCE = perOrderExpenseCutoversFrom(DAY_START, cutoversFrom(DAY_START));
  const EFFECTIVE_FROM = '2026-10-01T00:00:00Z';

  const version = (params: Partial<MakeVersionParams>): CostProfileVersionInput =>
    makeVersion({ effectiveFrom: EFFECTIVE_FROM, amountGross: '0', ...params });

  const flag = makeProfile('flag', [version({ id: 'flag-v3', amountGross: '4.50' })], 10);
  const card = makeProfile('card', [
    version({ id: 'card-v1', type: CostProfileType.OTHER, amountGross: '1.00' }),
  ]);
  const freeKeychain = makeProfile('keychain', [
    version({ id: 'keychain-v1', type: CostProfileType.OTHER, amountGross: '0' }),
  ]);
  const bagOf = (amountGross: string): ItemCostProfileInput =>
    makeProfile('bag', [
      version({
        id: 'bag-v2',
        type: CostProfileType.OTHER,
        chargeBasis: CostChargeBasis.PER_ORDER,
        amountGross,
      }),
    ]);
  const quickAmountOf = (amountGross: string): ItemCostProfileInput =>
    makeProfile('own-b', [version({ id: 'own-b-v1', quickAmount: true, amountGross })]);

  /** Item a (2 units: flag, card, free keychain, bag) and item b (1 unit: quick amount, card, bag). */
  function buildOrder(
    amounts: { readonly bag?: string; readonly quickAmount?: string } = {},
  ): ReturnType<typeof buildSellerCostLines> {
    const bag = bagOf(amounts.bag ?? '4.00');
    return build({
      snapshot: makeParcel({
        items: [
          makeItem({ orderItemId: 'a', listGross: '500', quantity: 2 }),
          makeItem({ orderItemId: 'b', listGross: '100', quantity: 1 }),
        ],
      }),
      costs: [
        makeCost('a', [flag, card, freeKeychain, bag]),
        makeCost('b', [quickAmountOf(amounts.quickAmount ?? '30.00'), card, bag]),
      ],
      cutovers: RULES_IN_FORCE,
    });
  }

  /** The one line a profile writes for an item, or for the parcel when `orderItemId` is null. */
  function lineOf(
    result: ReturnType<typeof buildSellerCostLines>,
    profileId: string,
    orderItemId: string | null,
  ): ProfitLine {
    const found = result.lines.filter(
      (line) => line.inputs.profileId === profileId && line.orderItemId === orderItemId,
    );
    const line = found[0];
    if (line === undefined || found.length !== 1) {
      throw new Error(`expected one line of '${profileId}', got ${String(found.length)}`);
    }
    return line;
  }

  it('a cost line records the version, the unit amount and the link quantity', () => {
    const line = lineOf(buildOrder(), 'flag', 'a');

    expect(typeAndAmount(line)).toEqual([ProfitLineType.COST_COGS, '90.00', '15.00']);
    expect(line.inputs).toEqual({
      profileId: 'flag',
      profileType: CostProfileType.COGS,
      chargeBasis: CostChargeBasis.PER_UNIT,
      versionId: 'flag-v3',
      versionEffectiveFrom: new Date(EFFECTIVE_FROM).toISOString(),
      unitAmountGross: '4.50',
      quickAmount: false,
      linkQuantity: '10',
    });
  });

  it('a zero amount writes a line of 0.00 with its inputs', () => {
    const line = lineOf(buildOrder(), 'keychain', 'a');

    expect(typeAndAmount(line)).toEqual([ProfitLineType.COST_OTHER, '0.00', '0.00']);
    expect(line.vatRatePct?.toFixed()).toBe('20');
    expect(line.inputs).toEqual({
      profileId: 'keychain',
      profileType: CostProfileType.OTHER,
      chargeBasis: CostChargeBasis.PER_UNIT,
      versionId: 'keychain-v1',
      versionEffectiveFrom: new Date(EFFECTIVE_FROM).toISOString(),
      unitAmountGross: '0.00',
      quickAmount: false,
      linkQuantity: '1',
    });
  });

  it('a quick amount says so', () => {
    const line = lineOf(buildOrder(), 'own-b', 'b');

    expect(typeAndAmount(line)).toEqual([ProfitLineType.COST_COGS, '30.00', '5.00']);
    expect(line.inputs).toMatchObject({
      versionId: 'own-b-v1',
      unitAmountGross: '30.00',
      quickAmount: true,
    });
  });

  it('a zero quick amount is costed and writes its line', () => {
    const result = buildOrder({ quickAmount: '0' });
    const line = lineOf(result, 'own-b', 'b');

    expect(result.issues).toEqual([]);
    expect(typeAndAmount(line)).toEqual([ProfitLineType.COST_COGS, '0.00', '0.00']);
    expect(line.inputs).toMatchObject({ unitAmountGross: '0.00', quickAmount: true });
  });

  it('the parcel line records the order amount', () => {
    const line = lineOf(buildOrder(), 'bag', null);

    expect(typeAndAmount(line)).toEqual([ProfitLineType.SELLER_ORDER_EXPENSE, '4.00', '0.67']);
    expect(line.inputs).toMatchObject({
      chargeBasis: CostChargeBasis.PER_ORDER,
      versionId: 'bag-v2',
      unitAmountGross: '4.00',
      quickAmount: false,
      linkQuantity: '1',
    });
  });

  it('a zero per-order expense writes its parcel line', () => {
    const line = lineOf(buildOrder({ bag: '0' }), 'bag', null);

    expect(typeAndAmount(line)).toEqual([ProfitLineType.SELLER_ORDER_EXPENSE, '0.00', '0.00']);
    expect(line.level).toBe(ProfitLineLevel.PARCEL);
    expect(line.inputs).toMatchObject({ versionId: 'bag-v2', unitAmountGross: '0.00' });
  });
});
