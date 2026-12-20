import { ApiError } from '@/lib/api-error';

/**
 * Codes of a restore refused because the archived row it started from was stale: another tab
 * already restored the profile (COST_PROFILE_NOT_ARCHIVED) or deleted it
 * (COST_PROFILE_NOT_FOUND). Either way the profile is no longer in the archived list.
 */
const STALE_ROW_CODES: ReadonlySet<string> = new Set([
  'COST_PROFILE_NOT_ARCHIVED',
  'COST_PROFILE_NOT_FOUND',
]);

/**
 * True when the API refused a cost profile restore because the row was stale, so the row
 * leaves the archived list once the list is read again. False for every other refusal (a lost
 * write permission, a busy write, no answer) and for any error that is not an `ApiError`.
 */
export function isStaleCostProfileRefusal(error: unknown): error is ApiError {
  return error instanceof ApiError && STALE_ROW_CODES.has(error.code);
}
