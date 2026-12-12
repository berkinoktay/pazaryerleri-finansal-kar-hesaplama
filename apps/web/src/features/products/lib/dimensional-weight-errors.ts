import { ApiError } from '@/lib/api-error';

// Shared validation-error vocabulary for every desi mutation surface
// (single-variant popover, bulk dialog, any future bulk variants). Lives
// here rather than in the consumers so the union stays in one place and
// every surface stays in sync when the backend grows a new code.

export const DIMENSIONAL_WEIGHT_ERROR_CODES = [
  'INVALID_DIMENSIONAL_WEIGHT_FORMAT',
  'INVALID_DIMENSIONAL_WEIGHT_TOO_SMALL',
  'INVALID_DIMENSIONAL_WEIGHT_TOO_LARGE',
] as const;

export type DimensionalWeightErrorCode = (typeof DIMENSIONAL_WEIGHT_ERROR_CODES)[number];

export function isDimensionalWeightErrorCode(code: string): code is DimensionalWeightErrorCode {
  return DIMENSIONAL_WEIGHT_ERROR_CODES.some((known) => known === code);
}

export function pickDimensionalWeightErrorCode(err: unknown): DimensionalWeightErrorCode | null {
  if (!(err instanceof ApiError) || err.code !== 'VALIDATION_ERROR') return null;
  const issue = err.problem.errors?.find((e) => isDimensionalWeightErrorCode(e.code));
  return issue !== undefined && isDimensionalWeightErrorCode(issue.code) ? issue.code : null;
}

/**
 * The bulk desi write's refusal of more variant ids than it accepts. The web
 * refuses such a selection before sending; this only reads the server's own
 * refusal (a web and an API on different limits). Kept out of
 * DIMENSIONAL_WEIGHT_ERROR_CODES: that union also drives the single-variant
 * popover and the input parser, which never meet it.
 */
export const BULK_DESI_TOO_MANY_CODE = 'INVALID_VARIANT_IDS_TOO_MANY';

export type BulkDesiErrorCode = DimensionalWeightErrorCode | typeof BULK_DESI_TOO_MANY_CODE;

/**
 * The inline code of a failed bulk desi write: a desi value code first, then
 * the too-many refusal, else null (the global toast covers the rest).
 */
export function pickBulkDesiErrorCode(err: unknown): BulkDesiErrorCode | null {
  const valueCode = pickDimensionalWeightErrorCode(err);
  if (valueCode !== null) return valueCode;
  if (!(err instanceof ApiError) || err.code !== 'VALIDATION_ERROR') return null;
  const tooMany = err.problem.errors?.some((e) => e.code === BULK_DESI_TOO_MANY_CODE) ?? false;
  return tooMany ? BULK_DESI_TOO_MANY_CODE : null;
}
