import { CostChargeBasis, ProfitRule } from '@pazarsync/db/enums';
import { getBusinessDayRangeOfDate } from '@pazarsync/utils';
import { describe, expect, it } from 'vitest';

import { cutoversFrom } from '../../../__tests__/fixtures/profit-rule-cutovers';
import { costDecisionTime } from '../cost-profile-in-force';
import { chargedOncePerOrder } from '../per-order-expense-rule';
import {
  NO_PROFIT_RULE_CUTOVERS,
  profitRuleInForceAt,
  type ProfitRuleCutovers,
} from '../purchase-cost-rule';

const SECOND_MS = 1000;

// The cutover day and the day before it, as Istanbul business days.
const DAY_BEFORE = getBusinessDayRangeOfDate('2026-12-22');
const CUTOVER_DAY = getBusinessDayRangeOfDate('2026-12-23');

const CUTOVERS: ProfitRuleCutovers = {
  ...NO_PROFIT_RULE_CUTOVERS,
  [ProfitRule.PER_ORDER_EXPENSE]: CUTOVER_DAY.start,
};

/** The last second of an Istanbul business day. */
const lastSecondOf = (day: { readonly end: Date }): Date => new Date(day.end.getTime() - SECOND_MS);

describe('chargedOncePerOrder', () => {
  it('no row is not in force', () => {
    expect(
      chargedOncePerOrder(NO_PROFIT_RULE_CUTOVERS, CUTOVER_DAY.end, CostChargeBasis.PER_ORDER),
    ).toBe(false);
  });

  it('a day end after the cutover is in force, the day end equal to the cutover is not', () => {
    const firstOrder = costDecisionTime(CUTOVER_DAY.start);
    const lastOldOrder = costDecisionTime(lastSecondOf(DAY_BEFORE));

    expect(chargedOncePerOrder(CUTOVERS, firstOrder, CostChargeBasis.PER_ORDER)).toBe(true);
    expect(lastOldOrder.getTime()).toBe(CUTOVER_DAY.start.getTime());
    expect(chargedOncePerOrder(CUTOVERS, lastOldOrder, CostChargeBasis.PER_ORDER)).toBe(false);
  });

  it('a per-unit basis is never charged per order', () => {
    expect(chargedOncePerOrder(CUTOVERS, CUTOVER_DAY.end, CostChargeBasis.PER_UNIT)).toBe(false);
    expect(
      chargedOncePerOrder(NO_PROFIT_RULE_CUTOVERS, CUTOVER_DAY.end, CostChargeBasis.PER_UNIT),
    ).toBe(false);
  });

  it('the cutover of another rule does not put it in force', () => {
    const purchaseRuleOnly = cutoversFrom(CUTOVER_DAY.start);

    expect(chargedOncePerOrder(purchaseRuleOnly, CUTOVER_DAY.end, CostChargeBasis.PER_ORDER)).toBe(
      false,
    );
  });
});

describe('profitRuleInForceAt', () => {
  it.each(Object.values(ProfitRule))(
    'judges %s by its own cutover: after it, not at it, never without a row',
    (rule) => {
      const cutovers: ProfitRuleCutovers = {
        ...NO_PROFIT_RULE_CUTOVERS,
        [rule]: CUTOVER_DAY.start,
      };

      expect(profitRuleInForceAt(cutovers, rule, CUTOVER_DAY.end)).toBe(true);
      expect(profitRuleInForceAt(cutovers, rule, CUTOVER_DAY.start)).toBe(false);
      expect(profitRuleInForceAt(NO_PROFIT_RULE_CUTOVERS, rule, CUTOVER_DAY.end)).toBe(false);
      for (const other of Object.values(ProfitRule).filter((candidate) => candidate !== rule)) {
        expect(profitRuleInForceAt(cutovers, other, CUTOVER_DAY.end)).toBe(false);
      }
    },
  );
});
