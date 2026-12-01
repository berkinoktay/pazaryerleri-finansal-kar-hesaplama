import { ApiError, type ProblemDetails } from '@/lib/api-error';

import { OWN_TARIFF_FILE_FIELD, OWN_TARIFF_TITLE_FIELD } from './own-tariff-form-fields';

/** One field issue of a backend `422 VALIDATION_ERROR`. */
export type OwnTariffIssue = NonNullable<ProblemDetails['errors']>[number];

/**
 * Issue codes the own tariff routes answer that have their own message under
 * `shipping.settings.ownTariff.errors.<CODE>`; any other code reads the `fallback` message.
 */
export const OWN_TARIFF_ISSUE_CODES = [
  'OWN_TARIFF_FILE_INVALID',
  'OWN_TARIFF_FILE_EMPTY',
  'OWN_TARIFF_DESI_INVALID',
  'OWN_TARIFF_DESI_DUPLICATE',
  'OWN_TARIFF_PRICE_INVALID',
  'NAME_TOO_LONG',
  'NAME_INVALID_CHARACTERS',
] as const;

export type OwnTariffIssueCode = (typeof OWN_TARIFF_ISSUE_CODES)[number];

/** The code narrowed to a known own tariff issue code, or undefined for any other code. */
export function knownOwnTariffIssueCode(code: string): OwnTariffIssueCode | undefined {
  return OWN_TARIFF_ISSUE_CODES.find((known) => known === code);
}

/**
 * The field issues of a `422 VALIDATION_ERROR` (empty for any other error). The global toast
 * pipeline leaves `VALIDATION_ERROR` alone, so the dialogs render these issues themselves.
 */
export function ownTariffIssues(error: unknown): OwnTariffIssue[] {
  if (!(error instanceof ApiError) || error.code !== 'VALIDATION_ERROR') return [];
  return error.problem.errors ?? [];
}

export interface GroupedOwnTariffIssues {
  /** Issues on `file` (unreadable file, no priced row, missing file). */
  readonly file: OwnTariffIssue[];
  /** Issues on `title`. */
  readonly title: OwnTariffIssue[];
  /** Every other issue (`rows.<row>.desi`, `rows.<row>.price`, or an unknown field), in order. */
  readonly rows: OwnTariffIssue[];
}

/**
 * Splits the issues by where the upload dialog shows them, so none is swallowed: an issue on a
 * field without a slot of its own is listed with the row issues.
 */
export function groupOwnTariffIssues(issues: readonly OwnTariffIssue[]): GroupedOwnTariffIssues {
  return {
    file: issues.filter((issue) => issue.field === OWN_TARIFF_FILE_FIELD),
    title: issues.filter((issue) => issue.field === OWN_TARIFF_TITLE_FIELD),
    rows: issues.filter(
      (issue) => issue.field !== OWN_TARIFF_FILE_FIELD && issue.field !== OWN_TARIFF_TITLE_FIELD,
    ),
  };
}

/** A numeric `meta` value of the issue (`row`, `max`), or undefined when absent or not a number. */
export function issueMetaNumber(issue: OwnTariffIssue, key: string): number | undefined {
  const value = issue.meta?.[key];
  return typeof value === 'number' ? value : undefined;
}
