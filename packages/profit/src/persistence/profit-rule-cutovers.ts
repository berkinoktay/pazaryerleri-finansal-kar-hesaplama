import type { Prisma } from '@pazarsync/db';
import { ProfitRule } from '@pazarsync/db/enums';

import { type ProfitRuleCutovers } from '../core/seller-costs/purchase-cost-rule';

/**
 * The stored cutover of every profit rule; a rule without a row maps to null (not in
 * force). Global reference data, like the fee definitions: one row per rule for every
 * seller, so the read has no organization filter (public query). The record is built
 * member by member, so a new `ProfitRule` member is a compile error here until it is
 * read.
 */
export async function loadProfitRuleCutovers(
  db: Prisma.TransactionClient,
): Promise<ProfitRuleCutovers> {
  const rows = await db.profitRuleCutover.findMany({
    select: { rule: true, effectiveFrom: true },
  });
  const effectiveFromOf = (rule: ProfitRule): Date | null =>
    rows.find((row) => row.rule === rule)?.effectiveFrom ?? null;
  return {
    [ProfitRule.PURCHASE_COST_REQUIRED]: effectiveFromOf(ProfitRule.PURCHASE_COST_REQUIRED),
    [ProfitRule.PER_ORDER_EXPENSE]: effectiveFromOf(ProfitRule.PER_ORDER_EXPENSE),
    [ProfitRule.RETURN_PURCHASE_COST_ONLY]: effectiveFromOf(ProfitRule.RETURN_PURCHASE_COST_ONLY),
  };
}
