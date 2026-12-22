import { ProfitRule } from '@pazarsync/db/enums';
import { getBusinessDayRangeOfDate } from '@pazarsync/utils';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ensureDbReachable, prisma, truncateAll } from '../../helpers/db';
import { setProfitRuleCutover } from '../../helpers/profit-rule-cutovers';
import { createRlsScopedClient } from '../../helpers/rls-client';

/**
 * profit_rule_cutovers: global reference data, one row per profit rule (the Istanbul
 * day start from which the rule applies). RLS: `USING (true)` SELECT for every
 * authenticated user; no INSERT/UPDATE/DELETE policy, so the client roles are
 * default-denied and only the release script (postgres role) moves a cutover. A
 * client that could write here would move a closed day onto another cost rule.
 */

const STORED_FROM = getBusinessDayRangeOfDate('2026-12-23').start;
const TAMPERED_FROM = getBusinessDayRangeOfDate('2026-01-01').start;

interface ClientResult {
  data: unknown;
  error: { message: string } | null;
}

/** A refused write surfaces as an error, or as a silently filtered write with no rows. */
function expectWriteRefused(result: ClientResult): void {
  if (result.error === null) {
    expect(result.data === null || (Array.isArray(result.data) && result.data.length === 0)).toBe(
      true,
    );
  } else {
    expect(result.error.message.toLowerCase()).toMatch(/row-level security|permission|policy/);
  }
}

describe('RLS: profit_rule_cutovers', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
    await setProfitRuleCutover(ProfitRule.PURCHASE_COST_REQUIRED, STORED_FROM);
  });

  it('an authenticated user reads every cutover (global reference)', async () => {
    const { client } = await createRlsScopedClient();

    const { data, error } = await client.from('profit_rule_cutovers').select('rule');

    expect(error).toBeNull();
    expect(data).toEqual([{ rule: ProfitRule.PURCHASE_COST_REQUIRED }]);
  });

  it('an authenticated user cannot insert, update or delete a cutover (default-deny)', async () => {
    const { client } = await createRlsScopedClient();

    // The one enum member already has its row, so the insert also proves no second
    // row appears; the update and the delete prove the stored row does not move.
    expectWriteRefused(
      await client
        .from('profit_rule_cutovers')
        .insert({
          rule: ProfitRule.PURCHASE_COST_REQUIRED,
          effective_from: TAMPERED_FROM.toISOString(),
          updated_at: new Date().toISOString(),
        })
        .select(),
    );
    expectWriteRefused(
      await client
        .from('profit_rule_cutovers')
        .update({ effective_from: TAMPERED_FROM.toISOString() })
        .eq('rule', ProfitRule.PURCHASE_COST_REQUIRED)
        .select(),
    );
    expectWriteRefused(
      await client
        .from('profit_rule_cutovers')
        .delete()
        .eq('rule', ProfitRule.PURCHASE_COST_REQUIRED)
        .select(),
    );

    const rows = await prisma.profitRuleCutover.findMany({
      select: { rule: true, effectiveFrom: true },
    });
    expect(rows).toEqual([{ rule: ProfitRule.PURCHASE_COST_REQUIRED, effectiveFrom: STORED_FROM }]);
  });
});
