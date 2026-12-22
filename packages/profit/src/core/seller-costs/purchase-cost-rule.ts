import { ProfitRule, type CostProfileType } from '@pazarsync/db/enums';
import { getBusinessDayRange, isPurchaseCostType } from '@pazarsync/utils';

/**
 * The purchase cost rule: a line is costed only by a purchase cost (the quick amount or
 * a product cost profile, a zero amount included); an extra expense alone leaves the
 * item without a cost. The rule applies to orders whose Istanbul business day starts at
 * or after a stored cutover instant (`profit_rule_cutovers`); orders of earlier days
 * keep the role-blind rule they were computed with. Which links count and which version
 * prices them is `cost-profile-in-force.ts`; this module only decides whether the
 * chosen version's role counts.
 */

/** The instant each profit rule takes effect, or null while the rule is not in force. */
export type ProfitRuleCutovers = Readonly<Record<ProfitRule, Date | null>>;

/** No rule in force: the state of a database without cutover rows, and the fixture default. */
export const NO_PROFIT_RULE_CUTOVERS: ProfitRuleCutovers = {
  [ProfitRule.PURCHASE_COST_REQUIRED]: null,
};

/**
 * True when the purchase cost rule applies to an order whose cost decision time (its
 * Istanbul business-day end, `costDecisionTime(orderDate)`) is `at`. The cutover is a day
 * start, so a day end strictly after it belongs to a business day that started at or
 * after the cutover. Without a row the rule is not in force.
 */
export function purchaseCostRequiredAt(cutovers: ProfitRuleCutovers, at: Date): boolean {
  const from = cutovers[ProfitRule.PURCHASE_COST_REQUIRED];
  return from !== null && at.getTime() > from.getTime();
}

/** True when the version counts as a purchase cost for an order under `required`. */
export function isCostingVersion(required: boolean, type: CostProfileType): boolean {
  return !required || isPurchaseCostType(type);
}

/** Why a cutover must not be stored: either way an already closed day would change its rule. */
export type CutoverWriteRefusal = 'TARGET_BEFORE_TODAY' | 'CURRENT_GOVERNS_CLOSED_DAYS';

/**
 * Null when `target` may be stored as a cutover, else the refusal. `todayStart` is the
 * Istanbul start of the current business day by the database clock. A closed day keeps the
 * rule it was computed with, so a target before today is refused, and so is moving a
 * cutover that already governs closed days: they would fall back to the old rule. A cutover
 * of today or later has closed no day yet and moves freely in both directions.
 *
 * `afterRollback` allows the second case: the days since `current` were recomputed under
 * the old rule by the rolled-back code and have to keep it.
 */
export function cutoverWriteRefusal(args: {
  readonly target: Date;
  readonly current: Date | null;
  readonly todayStart: Date;
  readonly afterRollback: boolean;
}): CutoverWriteRefusal | null {
  const today = args.todayStart.getTime();
  if (args.target.getTime() < today) return 'TARGET_BEFORE_TODAY';
  if (args.current !== null && args.current.getTime() < today && !args.afterRollback) {
    return 'CURRENT_GOVERNS_CLOSED_DAYS';
  }
  return null;
}

/** The day-close window opens this long before the Istanbul midnight (23:50). */
const DAY_CLOSE_WINDOW_BEFORE_MIDNIGHT_MS = 10 * 60 * 1000;
/** The day-close window closes this long after the Istanbul midnight (00:15). */
const DAY_CLOSE_WINDOW_AFTER_MIDNIGHT_MS = 15 * 60 * 1000;

/**
 * True from 23:50 Istanbul up to (not including) 00:15 Istanbul, while the day close
 * finalises the day that just ended. A release step that changes how orders are judged
 * (writing a cutover) refuses to run inside it, so no order is finalised halfway through
 * the change. `now` is the database clock.
 */
export function isInDayCloseWindow(now: Date): boolean {
  const { start, end } = getBusinessDayRange(now);
  return (
    now.getTime() >= end.getTime() - DAY_CLOSE_WINDOW_BEFORE_MIDNIGHT_MS ||
    now.getTime() < start.getTime() + DAY_CLOSE_WINDOW_AFTER_MIDNIGHT_MS
  );
}
