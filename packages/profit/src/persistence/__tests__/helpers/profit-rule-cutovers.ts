import { prisma } from '@pazarsync/db';
import { ProfitRule } from '@pazarsync/db/enums';
import { getBusinessDayRange } from '@pazarsync/utils';

/**
 * Profit rule cutovers for the persistence tests (the profit package does not import
 * the API test helpers). `truncateAll` empties `profit_rule_cutovers`, so every test
 * starts with no rule in force (the old rules) and a test of a rule opts in here,
 * after `truncateAll`.
 */

/** Stores `effectiveFrom` as the cutover of `rule`, inserting the row or moving it. */
export async function setProfitRuleCutover(rule: ProfitRule, effectiveFrom: Date): Promise<void> {
  await prisma.profitRuleCutover.upsert({
    where: { rule },
    create: { rule, effectiveFrom },
    update: { effectiveFrom },
  });
}

/**
 * Puts the purchase cost rule in force from the Istanbul start of the business day
 * that contains `businessDate`: orders of that day and later follow it, orders of
 * earlier days keep the old rule.
 */
export async function purchaseCostRuleFrom(businessDate: Date): Promise<void> {
  await setProfitRuleCutover(
    ProfitRule.PURCHASE_COST_REQUIRED,
    getBusinessDayRange(businessDate).start,
  );
}

/**
 * Puts the per-order expense rule in force from the Istanbul start of the business day
 * that contains `businessDate`: orders of that day and later are charged once for an extra
 * expense whose version is per order, orders of earlier days for every unit.
 */
export async function perOrderExpenseRuleFrom(businessDate: Date): Promise<void> {
  await setProfitRuleCutover(ProfitRule.PER_ORDER_EXPENSE, getBusinessDayRange(businessDate).start);
}

/**
 * Puts the return cost rule in force from the Istanbul start of the business day that
 * contains `businessDate`: an accepted return of an order of that day or later takes back
 * only the purchase cost, a return of an order of an earlier day every cost line.
 */
export async function returnRuleFrom(businessDate: Date): Promise<void> {
  await setProfitRuleCutover(
    ProfitRule.RETURN_PURCHASE_COST_ONLY,
    getBusinessDayRange(businessDate).start,
  );
}
