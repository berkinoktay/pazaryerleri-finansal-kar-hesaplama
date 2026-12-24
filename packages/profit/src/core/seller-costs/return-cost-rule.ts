import { ProfitRule } from '@pazarsync/db/enums';

import { profitRuleInForceAt, type ProfitRuleCutovers } from './purchase-cost-rule';

/**
 * True when an accepted return of an order whose cost decision time is `at` takes back only
 * the purchase cost.
 *
 * Under this rule the extra expenses of the returned units stay spent, with their input
 * VAT. It applies to orders whose Istanbul business day starts at or after its stored
 * cutover, whatever day the return is accepted on; a return of an order of an earlier day,
 * or in a database without the cutover row, takes back every cost line of the returned
 * units.
 *
 * `at` is the order's cost decision time (`costDecisionTime(orderDate)`), never the day of
 * the return.
 */
export function returnTakesBackOnlyPurchaseCost(cutovers: ProfitRuleCutovers, at: Date): boolean {
  return profitRuleInForceAt(cutovers, ProfitRule.RETURN_PURCHASE_COST_ONLY, at);
}
