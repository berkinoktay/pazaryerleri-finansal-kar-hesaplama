import { ProfitRule } from '@pazarsync/db/enums';

import {
  NO_PROFIT_RULE_CUTOVERS,
  type ProfitRuleCutovers,
} from '../../core/seller-costs/purchase-cost-rule';

/**
 * Profit rule cutovers for pure engine inputs. `NO_PROFIT_RULE_CUTOVERS` (no rule in
 * force, the old cost rule) is the default of every builder, so no expected number
 * moves; a test of the purchase cost rule passes `cutoversFrom(dayStart)`.
 */
export { NO_PROFIT_RULE_CUTOVERS };

/** The purchase cost rule in force from `from`, an Istanbul business-day start. */
export function cutoversFrom(from: Date): ProfitRuleCutovers {
  return { ...NO_PROFIT_RULE_CUTOVERS, [ProfitRule.PURCHASE_COST_REQUIRED]: from };
}
