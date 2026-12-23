import { Decimal } from 'decimal.js';
import {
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
} from '../../../__tests__/fixtures/profit-rule-cutovers';
import { type ParcelSnapshot } from '../../parcel-snapshot';
import {
  buildSellerCostLines,
  type CostProfileVersionInput,
  type ItemCostInput,
  type ItemCostProfileInput,
} from '../build-seller-cost-lines';
import { type ProfitRuleCutovers } from '../purchase-cost-rule';

interface MakeVersionParams {
  readonly type?: CostProfileType;
  readonly effectiveFrom: string;
  readonly versionNumber?: number;
  readonly amountGross: string;
  readonly vatRatePct?: string;
  readonly archivedAt?: string | null;
}

function makeVersion(params: MakeVersionParams): CostProfileVersionInput {
  return {
    type: params.type ?? CostProfileType.COGS,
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
      versionEffectiveFrom: new Date('2026-10-01T00:00:00Z').toISOString(),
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

  it('treats a zero-amount profile as costed without a line', () => {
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

    expect(lines).toEqual([]);
    expect(issues).toEqual([]);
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
      versionEffectiveFrom: new Date('2026-10-01T00:00:00Z').toISOString(),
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
    expect(
      lines.map((line) => [line.type, line.amount.gross.toFixed(2), line.amount.vat.toFixed(2)]),
    ).toEqual([
      [ProfitLineType.COST_COGS, '90.00', '15.00'],
      [ProfitLineType.COST_OTHER, '6.00', '1.00'],
    ]);
  });

  it.each([0, -1, 1.5, Number.NaN])('link quantity %s throws RangeError', (linkQuantity) => {
    expect(() => buildWithLinkQuantity({ amountGross: '4.50', linkQuantity, ordered: 1 })).toThrow(
      RangeError,
    );
  });

  it('a zero amount times 10 still writes no line and still counts as costed', () => {
    const { lines, issues } = buildWithLinkQuantity({
      amountGross: '0',
      linkQuantity: 10,
      ordered: 2,
    });

    expect(lines).toEqual([]);
    expect(issues).toEqual([]);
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

  it('a zero-amount product cost next to an extra expense is costed: no COST_COGS line, one COST_OTHER line, no issue', () => {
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
    expect(lines.map((line) => line.type)).toEqual([ProfitLineType.COST_OTHER]);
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
    // The engine does not know profile scopes: a quick amount reaches it as a
    // one-version COGS profile like any product cost, so it makes the item costed.
    const { lines, issues } = build({
      snapshot,
      costs: [
        makeCost('a', [
          makeProfile('quick-amount', [
            makeVersion({ effectiveFrom: '2026-10-01T00:00:00Z', amountGross: '45.00' }),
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
