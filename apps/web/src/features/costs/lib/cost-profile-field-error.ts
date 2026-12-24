import type { ApiError } from '@/lib/api-error';

import {
  AMOUNT_INVALID_ERROR_CODE,
  AMOUNT_TOO_LARGE_ERROR_CODE,
  INVALID_FIELD_ERROR_CODE,
  NAME_TOO_LONG_ERROR_CODE,
  NOTE_TOO_LONG_ERROR_CODE,
  type CostProfileFormValues,
} from '../validation/cost-profile.schema';

import { isCostWriteValidationRefusal } from './cost-write-refusal';

/**
 * A field of the cost profile form a server field issue can be shown under. The charge basis
 * is not one: the API refuses a basis only for a product cost, whose form does not show it.
 */
export type CostProfileFormField = Exclude<keyof CostProfileFormValues, 'chargeBasis'>;

const COST_PROFILE_FORM_FIELDS = [
  'name',
  'type',
  'amountGross',
  'vatRate',
  'note',
] as const satisfies readonly CostProfileFormField[];

function isCostProfileFormField(field: string): field is CostProfileFormField {
  return COST_PROFILE_FORM_FIELDS.some((known) => known === field);
}

/**
 * The form message code of each API field code the form has a message of its own for; the
 * same codes the form's own schema sets, so a server refusal reads like the form's.
 */
const FORM_MESSAGE_BY_WIRE_CODE: ReadonlyMap<string, string> = new Map([
  ['NAME_REQUIRED', 'nameRequired'],
  ['NAME_TOO_LONG', NAME_TOO_LONG_ERROR_CODE],
  ['AMOUNT_INVALID_FORMAT', AMOUNT_INVALID_ERROR_CODE],
  ['AMOUNT_TOO_LARGE', AMOUNT_TOO_LARGE_ERROR_CODE],
  ['NOTE_TOO_LONG', NOTE_TOO_LONG_ERROR_CODE],
]);

/**
 * True for a cost profile write's `422 VALIDATION_ERROR`. The global error toast leaves this
 * code to the form, so the form must show it, even when no issue is on a field it shows.
 */
export function isCostProfileValidationError(error: unknown): error is ApiError {
  return isCostWriteValidationRefusal(error);
}

/** A server field issue to show under a field of the cost profile form. */
export interface CostProfileFieldIssue {
  field: CostProfileFormField;
  /** A form message code, read the way the form reads its own validation messages. */
  message: string;
}

/**
 * Reads the field issues of a cost profile write's `422 VALIDATION_ERROR` as the form's own
 * message codes, in the order the API sent them. A code the form has no message for comes
 * back as `invalidField`; an issue on a field the form does not show (e.g. `storeId`) is
 * dropped. Empty for any other error.
 */
export function readCostProfileFieldIssues(error: unknown): CostProfileFieldIssue[] {
  if (!isCostProfileValidationError(error)) return [];
  const issues: CostProfileFieldIssue[] = [];
  for (const issue of error.problem.errors ?? []) {
    if (!isCostProfileFormField(issue.field)) continue;
    issues.push({
      field: issue.field,
      message: FORM_MESSAGE_BY_WIRE_CODE.get(issue.code) ?? INVALID_FIELD_ERROR_CODE,
    });
  }
  return issues;
}
