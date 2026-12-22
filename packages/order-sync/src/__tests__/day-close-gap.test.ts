import { describe, expect, it } from 'vitest';

import { Prisma } from '@pazarsync/db';
import { CostProfileType, ProfitExclusionReason } from '@pazarsync/db/enums';

import {
  DAY_CLOSE_STAMPS_MISSING_DESI,
  dayCloseGap,
  dayCloseStampedGap,
  type DayCloseLine,
} from '../finalize-seller-inputs';
import { type PastDayGap, pastDayGapReason } from '../past-day-gap';

// The day-close gap of an order's items after their re-derive at the business-day end.
// Owner rule (Berkin 2026-11-23): an order's cost and desi are the values in force at
// the end of its Istanbul business day. Every item needs a cost; a resolved,
// non-digital item also needs a desi; the cost gap wins. Under the purchase cost rule
// the cost must be a purchase cost: an extra expense alone is a cost gap.

/** Orders of a day before the cutover: any pinned version is a cost. */
const OLD_RULE = { requirePurchaseCost: false } as const;
/** Orders of a day that started at or after the cutover. */
const PURCHASE_COST_RULE = { requirePurchaseCost: true } as const;

/** A costed, non-digital item with a desi: no gap. Each case overrides one field. */
function line(over: Partial<DayCloseLine> = {}): DayCloseLine {
  return {
    productVariantId: 'variant-1',
    costVersionTypes: [CostProfileType.COGS],
    unitDesi: new Prisma.Decimal('2'),
    isDigital: false,
    ...over,
  };
}

describe('dayCloseGap', () => {
  it('an item with an empty cost list is a cost gap', () => {
    expect(dayCloseGap([line(), line({ costVersionTypes: [] })], OLD_RULE)).toBe('cost');
    // A null list (the column is nullable in the database) counts as empty.
    expect(dayCloseGap([line({ costVersionTypes: null })], OLD_RULE)).toBe('cost');
  });

  it('an unmatched item is a cost gap', () => {
    expect(
      dayCloseGap(
        [line({ productVariantId: null, costVersionTypes: [], unitDesi: null })],
        OLD_RULE,
      ),
    ).toBe('cost');
  });

  it('a non-empty cost list of any role is costed before the cutover', () => {
    expect(dayCloseGap([line({ costVersionTypes: [CostProfileType.OTHER] })], OLD_RULE)).toBeNull();
    expect(dayCloseGap([line({ costVersionTypes: [CostProfileType.COGS] })], OLD_RULE)).toBeNull();
    expect(
      dayCloseGap(
        [line({ costVersionTypes: [CostProfileType.COGS, CostProfileType.OTHER] })],
        OLD_RULE,
      ),
    ).toBeNull();
  });

  it('a costed non-digital item without desi is a desi gap', () => {
    expect(dayCloseGap([line(), line({ unitDesi: null })], OLD_RULE)).toBe('desi');
  });

  it('cost wins when both are missing', () => {
    // On one item, and on two different items in either order.
    expect(dayCloseGap([line({ costVersionTypes: [], unitDesi: null })], OLD_RULE)).toBe('cost');
    expect(dayCloseGap([line({ unitDesi: null }), line({ costVersionTypes: [] })], OLD_RULE)).toBe(
      'cost',
    );
    expect(dayCloseGap([line({ costVersionTypes: [] }), line({ unitDesi: null })], OLD_RULE)).toBe(
      'cost',
    );
  });

  it('a digital item without desi is no gap', () => {
    expect(dayCloseGap([line({ isDigital: true, unitDesi: null })], OLD_RULE)).toBeNull();
    // Positive control: the same item when not digital is a desi gap.
    expect(dayCloseGap([line({ isDigital: false, unitDesi: null })], OLD_RULE)).toBe('desi');
  });

  it('a desi of 0 is no gap', () => {
    expect(dayCloseGap([line({ unitDesi: new Prisma.Decimal('0') })], OLD_RULE)).toBeNull();
    // Positive control: the same item with no desi at all is a desi gap.
    expect(dayCloseGap([line({ unitDesi: null })], OLD_RULE)).toBe('desi');
  });

  it('no items -> no gap', () => {
    expect(dayCloseGap([], OLD_RULE)).toBeNull();
    expect(dayCloseGap([], PURCHASE_COST_RULE)).toBeNull();
    // Positive control: one uncosted item is a cost gap.
    expect(dayCloseGap([line({ costVersionTypes: [] })], OLD_RULE)).toBe('cost');
  });
});

describe('dayCloseGap under the purchase cost rule', () => {
  it('an item whose only pinned version is an extra expense is a cost gap', () => {
    const extraOnly = line({ costVersionTypes: [CostProfileType.OTHER] });
    expect(dayCloseGap([extraOnly], PURCHASE_COST_RULE)).toBe('cost');
    // Twin: the same item before the cutover is costed.
    expect(dayCloseGap([extraOnly], OLD_RULE)).toBeNull();
    // Two extra expenses are still no purchase cost.
    expect(
      dayCloseGap(
        [line({ costVersionTypes: [CostProfileType.OTHER, CostProfileType.OTHER] })],
        PURCHASE_COST_RULE,
      ),
    ).toBe('cost');
  });

  it('an item with a purchase version is costed, next to an extra expense or alone', () => {
    expect(
      dayCloseGap([line({ costVersionTypes: [CostProfileType.COGS] })], PURCHASE_COST_RULE),
    ).toBeNull();
    expect(
      dayCloseGap(
        [line({ costVersionTypes: [CostProfileType.COGS, CostProfileType.OTHER] })],
        PURCHASE_COST_RULE,
      ),
    ).toBeNull();
    // The list order does not matter.
    expect(
      dayCloseGap(
        [line({ costVersionTypes: [CostProfileType.OTHER, CostProfileType.COGS] })],
        PURCHASE_COST_RULE,
      ),
    ).toBeNull();
  });

  it('an empty or null cost list is a cost gap', () => {
    expect(dayCloseGap([line({ costVersionTypes: [] })], PURCHASE_COST_RULE)).toBe('cost');
    expect(dayCloseGap([line({ costVersionTypes: null })], PURCHASE_COST_RULE)).toBe('cost');
  });

  it('every item needs its own purchase cost', () => {
    expect(
      dayCloseGap(
        [line(), line({ costVersionTypes: [CostProfileType.OTHER] })],
        PURCHASE_COST_RULE,
      ),
    ).toBe('cost');
    // Positive control: two items with a purchase cost each.
    expect(dayCloseGap([line(), line()], PURCHASE_COST_RULE)).toBeNull();
  });

  it('an unresolved item is a cost gap before any desi gap', () => {
    expect(
      dayCloseGap(
        [line({ unitDesi: null }), line({ productVariantId: null, unitDesi: null })],
        PURCHASE_COST_RULE,
      ),
    ).toBe('cost');
  });

  it('the cost gap still wins over a desi gap', () => {
    const extraOnly = line({ costVersionTypes: [CostProfileType.OTHER] });
    const noDesi = line({ unitDesi: null });
    expect(dayCloseGap([noDesi, extraOnly], PURCHASE_COST_RULE)).toBe('cost');
    expect(dayCloseGap([extraOnly, noDesi], PURCHASE_COST_RULE)).toBe('cost');
    // Twin: before the cutover the extra expense is a cost, so the desi gap shows.
    expect(dayCloseGap([noDesi, extraOnly], OLD_RULE)).toBe('desi');
    // A costed item without a desi is a desi gap under the rule too.
    expect(dayCloseGap([noDesi], PURCHASE_COST_RULE)).toBe('desi');
  });
});

describe('dayCloseStampedGap (the B2 switch, ON by amendment C1)', () => {
  it('a desi gap is stamped by default and dropped only when the switch is off', () => {
    expect(DAY_CLOSE_STAMPS_MISSING_DESI).toBe(true);
    expect(dayCloseStampedGap('desi')).toBe('desi');
    expect(dayCloseStampedGap('desi', { stampMissingDesi: true })).toBe('desi');
    expect(dayCloseStampedGap('desi', { stampMissingDesi: false })).toBeNull();
  });

  it('a cost gap and no gap pass whatever the switch', () => {
    expect(dayCloseStampedGap('cost')).toBe('cost');
    expect(dayCloseStampedGap('cost', { stampMissingDesi: true })).toBe('cost');
    expect(dayCloseStampedGap('cost', { stampMissingDesi: false })).toBe('cost');
    expect(dayCloseStampedGap(null)).toBeNull();
    expect(dayCloseStampedGap(null, { stampMissingDesi: false })).toBeNull();
  });
});

/** The permanent reason table: gap, arrival, reason. */
const GAP_REASON_CASES: readonly (readonly [
  PastDayGap,
  'graduated' | 'direct',
  ProfitExclusionReason,
])[] = [
  ['cost', 'graduated', ProfitExclusionReason.COST_DEADLINE_MISSED],
  ['cost', 'direct', ProfitExclusionReason.LATE_UNCOSTED_ARRIVAL],
  ['desi', 'graduated', ProfitExclusionReason.DESI_DEADLINE_MISSED],
  ['desi', 'direct', ProfitExclusionReason.LATE_DESILESS_ARRIVAL],
];

describe('pastDayGapReason', () => {
  it.each(GAP_REASON_CASES)(
    'a %s gap of an order that arrived %s is %s',
    (gap, arrival, reason) => {
      expect(pastDayGapReason(gap, arrival)).toBe(reason);
    },
  );

  it('the four cases give four different reasons', () => {
    const reasons = new Set([
      pastDayGapReason('cost', 'graduated'),
      pastDayGapReason('cost', 'direct'),
      pastDayGapReason('desi', 'graduated'),
      pastDayGapReason('desi', 'direct'),
    ]);
    expect(reasons.size).toBe(4);
  });
});
