import { ProfitIssueCode, ProfitLineCertainty, ProfitLineType } from '@pazarsync/db/enums';

import { type ProfitIssue } from '../core/profit-issue';
import { type ProfitLine } from '../core/profit-line';

/**
 * The statement issues a reader should still show, given the lines its view selected.
 *
 * Each statement view stores its own issues: the engine already leaves out of the
 * best-known list a shipping cause whose leg a cargo invoice billed (see `issuesForView`),
 * so the status and the stored list agree. What is left here is a display rule over the
 * selected lines:
 *
 * - CARRIER_NOT_RECOGNIZED is dropped once an ACTUAL SHIPPING line is selected. The current
 *   engine never stores it then (the invoice lifts it in the best-known view), so this only
 *   matters for a statement an engine before version 12 wrote, where the issue sat beside a
 *   zero shipping estimate; the stale sweep rewrites such statements, and until it does,
 *   this keeps their notices consistent.
 * - Every other code is returned as it is.
 */
export function visibleProfitIssues(
  issues: readonly ProfitIssue[],
  selectedLines: readonly ProfitLine[],
): readonly ProfitIssue[] {
  const shippingIsActual = selectedLines.some(
    (line) =>
      line.type === ProfitLineType.SHIPPING && line.certainty === ProfitLineCertainty.ACTUAL,
  );
  return issues.filter(
    (issue) => issue.code !== ProfitIssueCode.CARRIER_NOT_RECOGNIZED || !shippingIsActual,
  );
}
