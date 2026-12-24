import { ProfitRule } from '@pazarsync/db/enums';

import {
  NO_PROFIT_RULE_CUTOVERS,
  type ProfitRuleCutovers,
} from '../../core/seller-costs/purchase-cost-rule';

/**
 * Profit rule cutovers for pure engine inputs. `NO_PROFIT_RULE_CUTOVERS` (no rule in
 * force, the old cost rule) is the default of every builder, so no expected number
 * moves; a test of the purchase cost rule passes `cutoversFrom(dayStart)`, a test of the
 * per-order expense rule `perOrderExpenseCutoversFrom(dayStart)`, a test of the return cost
 * rule `returnRuleCutoversFrom(dayStart)`.
 */
export { NO_PROFIT_RULE_CUTOVERS };

/** The purchase cost rule in force from `from`, an Istanbul business-day start. */
export function cutoversFrom(from: Date): ProfitRuleCutovers {
  return { ...NO_PROFIT_RULE_CUTOVERS, [ProfitRule.PURCHASE_COST_REQUIRED]: from };
}

/**
 * The per-order expense rule in force from `from`, an Istanbul business-day start, on top
 * of `others` (no other rule by default).
 */
export function perOrderExpenseCutoversFrom(
  from: Date,
  others: ProfitRuleCutovers = NO_PROFIT_RULE_CUTOVERS,
): ProfitRuleCutovers {
  return { ...others, [ProfitRule.PER_ORDER_EXPENSE]: from };
}

/**
 * The return cost rule in force from `from`, an Istanbul business-day start, on top of
 * `others` (no other rule by default).
 */
export function returnRuleCutoversFrom(
  from: Date,
  others: ProfitRuleCutovers = NO_PROFIT_RULE_CUTOVERS,
): ProfitRuleCutovers {
  return { ...others, [ProfitRule.RETURN_PURCHASE_COST_ONLY]: from };
}
