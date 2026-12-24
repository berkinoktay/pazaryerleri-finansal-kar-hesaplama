import { ApiError, problemMetaValue } from '@/lib/api-error';

import { isCostWriteValidationRefusal } from './cost-write-refusal';

/** Code of the `409` a quick-cost set answers when a target's purchase cost comes from a profile. */
const QUICK_COST_PURCHASE_PROFILE_CONFLICT = 'QUICK_COST_PURCHASE_PROFILE_CONFLICT';

/**
 * The purchase-profile conflict of a quick-cost set: the purchase profiles the targets are
 * linked to and, when the API sends them, how many targets are on such a profile and how many
 * targets the write resolved. Each count is null when the API sent none.
 */
export interface QuickCostConflict {
  profileIds: string[];
  conflictingVariantCount: number | null;
  targetVariantCount: number | null;
  /** True only when the API said that every one of those links has quantity 1. */
  allLinksSingleQuantity: boolean;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/** A count the API sent in the conflict's meta: a non-negative integer, else null. */
function readCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/**
 * Reads a quick-cost set's `409 QUICK_COST_PURCHASE_PROFILE_CONFLICT`. Null for any other
 * error, and for a conflict whose `profileIds` is not a non-empty array of strings.
 */
export function readQuickCostConflict(error: unknown): QuickCostConflict | null {
  if (!(error instanceof ApiError) || error.code !== QUICK_COST_PURCHASE_PROFILE_CONFLICT) {
    return null;
  }
  const profileIds = problemMetaValue(error, 'profileIds');
  if (!isStringArray(profileIds) || profileIds.length === 0) return null;
  return {
    profileIds: [...profileIds],
    conflictingVariantCount: readCount(problemMetaValue(error, 'conflictingVariantCount')),
    targetVariantCount: readCount(problemMetaValue(error, 'targetVariantCount')),
    // Anything but a literal true reads as false, the answer that offers no profile update.
    allLinksSingleQuantity: problemMetaValue(error, 'allLinksSingleQuantity') === true,
  };
}

/**
 * The field codes a quick-cost write's `422 VALIDATION_ERROR` is shown with; each has a
 * `costs.quickCost.errors.<code>` text. `INVALID_FIELD` is also the fallback for any code
 * outside this list.
 */
export const QUICK_COST_FIELD_CODES = [
  'QUICK_COST_VAT_RATE_REQUIRED',
  'AMOUNT_INVALID_FORMAT',
  'AMOUNT_TOO_LARGE',
  'VAT_RATE_MUST_BE_INTEGER',
  'VAT_RATE_TOO_SMALL',
  'VAT_RATE_TOO_LARGE',
  'INVALID_FIELD',
] as const;

export type QuickCostFieldCode = (typeof QUICK_COST_FIELD_CODES)[number];

const VAT_RATE_REQUIRED: QuickCostFieldCode = 'QUICK_COST_VAT_RATE_REQUIRED';

const FALLBACK_FIELD_CODE: QuickCostFieldCode = 'INVALID_FIELD';

function isQuickCostFieldCode(code: string): code is QuickCostFieldCode {
  return QUICK_COST_FIELD_CODES.some((known) => known === code);
}

/**
 * Reads the field issue a quick-cost write's `422 VALIDATION_ERROR` is shown with. When any
 * issue is `QUICK_COST_VAT_RATE_REQUIRED` that one is returned, since it decides the flow (a
 * VAT rate must be chosen); otherwise the first issue.
 *
 * This is the only place a wire code becomes a `QuickCostFieldCode`: a code outside
 * `QUICK_COST_FIELD_CODES` (unknown, or a server code the web does not map) comes back as
 * `INVALID_FIELD`. Null for any other error, and for a validation error without issues.
 */
export function readQuickCostFieldIssue(
  error: unknown,
): { field: string; code: QuickCostFieldCode } | null {
  if (!isCostWriteValidationRefusal(error)) return null;
  const issues = error.problem.errors ?? [];
  const issue = issues.find((candidate) => candidate.code === VAT_RATE_REQUIRED) ?? issues[0];
  if (issue === undefined) return null;
  return {
    field: issue.field,
    code: isQuickCostFieldCode(issue.code) ? issue.code : FALLBACK_FIELD_CODE,
  };
}
