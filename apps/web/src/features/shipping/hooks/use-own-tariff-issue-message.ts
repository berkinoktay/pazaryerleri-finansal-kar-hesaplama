'use client';

import { useTranslations } from 'next-intl';

import {
  issueMetaNumber,
  knownOwnTariffIssueCode,
  type OwnTariffIssue,
} from '../lib/own-tariff-issues';

/**
 * Returns a translator from one own tariff field issue to its localized message: the code's
 * message under `shipping.settings.ownTariff.errors.<CODE>` with the row number (`meta.row`,
 * as written in the spreadsheet) and the desi bound (`meta.max`), or the `fallback` message
 * for a code this screen does not know.
 */
export function useOwnTariffIssueMessage(): (issue: OwnTariffIssue) => string {
  const t = useTranslations('shipping.settings.ownTariff.errors');
  return (issue) => {
    const code = knownOwnTariffIssueCode(issue.code);
    if (code === undefined) return t('fallback');
    return t(code, {
      row: issueMetaNumber(issue, 'row') ?? '',
      max: issueMetaNumber(issue, 'max') ?? '',
    });
  };
}
