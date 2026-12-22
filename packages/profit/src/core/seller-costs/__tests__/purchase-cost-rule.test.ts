import { CostProfileType, ProfitRule } from '@pazarsync/db/enums';
import { getBusinessDayRangeOfDate, isPurchaseCostType } from '@pazarsync/utils';
import { describe, expect, it } from 'vitest';

import { costDecisionTime } from '../cost-profile-in-force';
import {
  cutoverWriteRefusal,
  isCostingVersion,
  isInDayCloseWindow,
  NO_PROFIT_RULE_CUTOVERS,
  purchaseCostRequiredAt,
  type ProfitRuleCutovers,
} from '../purchase-cost-rule';

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

// The cutover day and its neighbours, as Istanbul business days.
const DAY_BEFORE = getBusinessDayRangeOfDate('2026-12-22');
const CUTOVER_DAY = getBusinessDayRangeOfDate('2026-12-23');
const DAY_AFTER = getBusinessDayRangeOfDate('2026-12-24');

const CUTOVER = CUTOVER_DAY.start;
const CUTOVERS: ProfitRuleCutovers = {
  ...NO_PROFIT_RULE_CUTOVERS,
  [ProfitRule.PURCHASE_COST_REQUIRED]: CUTOVER,
};

function shift(instant: Date, ms: number): Date {
  return new Date(instant.getTime() + ms);
}

describe('purchaseCostRequiredAt', () => {
  it('keeps the old rule for an order of the day before the cutover, whose day end is the cutover itself', () => {
    const lastSecondBefore = shift(DAY_BEFORE.end, -SECOND_MS);
    const at = costDecisionTime(lastSecondBefore);

    expect(at.getTime()).toBe(CUTOVER.getTime());
    expect(purchaseCostRequiredAt(CUTOVERS, at)).toBe(false);
  });

  it('applies the rule to an order placed at 00:00:00 Istanbul on the cutover day', () => {
    expect(purchaseCostRequiredAt(CUTOVERS, costDecisionTime(CUTOVER_DAY.start))).toBe(true);
  });

  it('applies the rule to an order placed at 23:59:59 Istanbul on the cutover day', () => {
    const lastSecond = shift(CUTOVER_DAY.end, -SECOND_MS);

    expect(purchaseCostRequiredAt(CUTOVERS, costDecisionTime(lastSecond))).toBe(true);
  });

  it('applies the rule to an order of a later day', () => {
    const noon = shift(DAY_AFTER.start, 12 * HOUR_MS);

    expect(purchaseCostRequiredAt(CUTOVERS, costDecisionTime(noon))).toBe(true);
  });

  it('applies the rule to no order while the rule has no cutover row', () => {
    expect(
      purchaseCostRequiredAt(NO_PROFIT_RULE_CUTOVERS, costDecisionTime(CUTOVER_DAY.start)),
    ).toBe(false);
    expect(purchaseCostRequiredAt(NO_PROFIT_RULE_CUTOVERS, costDecisionTime(DAY_AFTER.start))).toBe(
      false,
    );
  });
});

describe('isCostingVersion', () => {
  it('counts every role under the old rule', () => {
    expect(isCostingVersion(false, CostProfileType.OTHER)).toBe(true);
    expect(isCostingVersion(false, CostProfileType.COGS)).toBe(true);
  });

  it('counts only the purchase cost under the purchase cost rule', () => {
    expect(isCostingVersion(true, CostProfileType.OTHER)).toBe(false);
    expect(isCostingVersion(true, CostProfileType.COGS)).toBe(true);
  });

  it.each(Object.values(CostProfileType))(
    'agrees with the shared role predicate for %s under the purchase cost rule',
    (type) => {
      expect(isCostingVersion(true, type)).toBe(isPurchaseCostType(type));
      expect(isCostingVersion(false, type)).toBe(true);
    },
  );
});

describe('cutoverWriteRefusal', () => {
  const base = { current: null, todayStart: CUTOVER_DAY.start, afterRollback: false };

  it('allows today or a later day when no cutover is stored', () => {
    expect(cutoverWriteRefusal({ ...base, target: CUTOVER_DAY.start })).toBeNull();
    expect(cutoverWriteRefusal({ ...base, target: DAY_AFTER.start })).toBeNull();
  });

  it.each([false, true])('refuses a closed day (afterRollback %s)', (afterRollback) => {
    for (const current of [null, DAY_BEFORE.start, DAY_AFTER.start]) {
      expect(
        cutoverWriteRefusal({ ...base, afterRollback, current, target: DAY_BEFORE.start }),
      ).toBe('TARGET_BEFORE_TODAY');
    }
  });

  it('moves a cutover that has closed no day yet in both directions', () => {
    expect(
      cutoverWriteRefusal({ ...base, current: DAY_AFTER.start, target: CUTOVER_DAY.start }),
    ).toBeNull();
    expect(
      cutoverWriteRefusal({ ...base, current: CUTOVER_DAY.start, target: DAY_AFTER.start }),
    ).toBeNull();
    expect(
      cutoverWriteRefusal({ ...base, current: CUTOVER_DAY.start, target: CUTOVER_DAY.start }),
    ).toBeNull();
  });

  it('refuses moving a cutover that governs closed days, except after a rollback', () => {
    const move = { ...base, current: DAY_BEFORE.start, target: CUTOVER_DAY.start };
    expect(cutoverWriteRefusal(move)).toBe('CURRENT_GOVERNS_CLOSED_DAYS');
    expect(cutoverWriteRefusal({ ...move, afterRollback: true })).toBeNull();
  });
});

describe('isInDayCloseWindow', () => {
  const nextDayStart = CUTOVER_DAY.end;

  it('is outside the window until 23:50 Istanbul', () => {
    expect(isInDayCloseWindow(shift(nextDayStart, -10 * MINUTE_MS - SECOND_MS))).toBe(false);
    expect(isInDayCloseWindow(shift(CUTOVER_DAY.start, 12 * HOUR_MS))).toBe(false);
  });

  it('is inside the window from 23:50 Istanbul to midnight', () => {
    expect(isInDayCloseWindow(shift(nextDayStart, -10 * MINUTE_MS))).toBe(true);
    expect(isInDayCloseWindow(shift(nextDayStart, -SECOND_MS))).toBe(true);
  });

  it('is inside the window from midnight until 00:15 Istanbul', () => {
    expect(isInDayCloseWindow(nextDayStart)).toBe(true);
    expect(isInDayCloseWindow(shift(nextDayStart, 15 * MINUTE_MS - SECOND_MS))).toBe(true);
  });

  it('is outside the window from 00:15 Istanbul on', () => {
    expect(isInDayCloseWindow(shift(nextDayStart, 15 * MINUTE_MS))).toBe(false);
  });
});
