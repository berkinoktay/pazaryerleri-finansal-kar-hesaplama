import { CostChargeBasis, ProfitRule } from '@pazarsync/db/enums';

import { profitRuleInForceAt, type ProfitRuleCutovers } from './purchase-cost-rule';

/**
 * The per-order expense rule: an extra expense whose version is charged once per order is
 * written once for the whole parcel, whatever the number of items and units, instead of
 * once for every unit. The rule applies to orders whose Istanbul business day starts at or
 * after its stored cutover; an order of an earlier day, or a database without the cutover
 * row, charges such a version for every unit.
 *
 * `at` is the order's cost decision time (`costDecisionTime(orderDate)`) and `basis` is
 * read from the version chosen for the order, never from the profile row.
 */
export function chargedOncePerOrder(
  cutovers: ProfitRuleCutovers,
  at: Date,
  basis: CostChargeBasis,
): boolean {
  return (
    basis === CostChargeBasis.PER_ORDER &&
    profitRuleInForceAt(cutovers, ProfitRule.PER_ORDER_EXPENSE, at)
  );
}
