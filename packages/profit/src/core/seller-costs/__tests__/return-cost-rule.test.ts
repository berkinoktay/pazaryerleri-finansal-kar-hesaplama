import { getBusinessDayRangeOfDate } from '@pazarsync/utils';
import { describe, expect, it } from 'vitest';

import {
  cutoversFrom,
  perOrderExpenseCutoversFrom,
  returnRuleCutoversFrom,
} from '../../../__tests__/fixtures/profit-rule-cutovers';
import { costDecisionTime } from '../cost-profile-in-force';
import { NO_PROFIT_RULE_CUTOVERS } from '../purchase-cost-rule';
import { returnTakesBackOnlyPurchaseCost } from '../return-cost-rule';

const SECOND_MS = 1000;

// The cutover day and the day before it, as Istanbul business days.
const DAY_BEFORE = getBusinessDayRangeOfDate('2026-12-23');
const CUTOVER_DAY = getBusinessDayRangeOfDate('2026-12-24');

const CUTOVERS = returnRuleCutoversFrom(CUTOVER_DAY.start);

describe('returnTakesBackOnlyPurchaseCost', () => {
  it('no row is not in force', () => {
    expect(returnTakesBackOnlyPurchaseCost(NO_PROFIT_RULE_CUTOVERS, CUTOVER_DAY.end)).toBe(false);
  });

  it('a day end after the cutover is in force, the day end equal to the cutover is not', () => {
    const firstOrder = costDecisionTime(CUTOVER_DAY.start);
    const lastOldOrder = costDecisionTime(new Date(DAY_BEFORE.end.getTime() - SECOND_MS));

    expect(returnTakesBackOnlyPurchaseCost(CUTOVERS, firstOrder)).toBe(true);
    expect(lastOldOrder.getTime()).toBe(CUTOVER_DAY.start.getTime());
    expect(returnTakesBackOnlyPurchaseCost(CUTOVERS, lastOldOrder)).toBe(false);
  });

  it('the cutover of another rule does not put it in force', () => {
    const otherRulesOnly = perOrderExpenseCutoversFrom(
      CUTOVER_DAY.start,
      cutoversFrom(CUTOVER_DAY.start),
    );

    expect(returnTakesBackOnlyPurchaseCost(otherRulesOnly, CUTOVER_DAY.end)).toBe(false);
    expect(
      returnTakesBackOnlyPurchaseCost(
        returnRuleCutoversFrom(CUTOVER_DAY.start, otherRulesOnly),
        CUTOVER_DAY.end,
      ),
    ).toBe(true);
  });
});
