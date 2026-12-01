import { describe, expect, it } from 'vitest';

import {
  groupOwnTariffIssues,
  issueMetaNumber,
  knownOwnTariffIssueCode,
  ownTariffIssues,
  type OwnTariffIssue,
} from '@/features/shipping/lib/own-tariff-issues';

import { problemApiError, validationApiError } from '../../../helpers/api-error';

const ROW_DESI: OwnTariffIssue = {
  field: 'rows.3.desi',
  code: 'OWN_TARIFF_DESI_INVALID',
  meta: { row: 3, max: 1000 },
};
const ROW_PRICE: OwnTariffIssue = {
  field: 'rows.4.price',
  code: 'OWN_TARIFF_PRICE_INVALID',
  meta: { row: 4 },
};
const FILE: OwnTariffIssue = { field: 'file', code: 'OWN_TARIFF_FILE_EMPTY' };
const TITLE: OwnTariffIssue = { field: 'title', code: 'NAME_TOO_LONG' };
const UNKNOWN_FIELD: OwnTariffIssue = { field: 'other', code: 'SOMETHING' };

describe('ownTariffIssues', () => {
  it('returns the field issues of a VALIDATION_ERROR', () => {
    expect(ownTariffIssues(validationApiError([ROW_DESI, FILE]))).toEqual([ROW_DESI, FILE]);
  });

  it('returns nothing for any other error', () => {
    expect(ownTariffIssues(problemApiError(413, 'PAYLOAD_TOO_LARGE'))).toEqual([]);
    expect(ownTariffIssues(new Error('boom'))).toEqual([]);
    expect(ownTariffIssues(null)).toEqual([]);
  });
});

describe('groupOwnTariffIssues', () => {
  it('splits file and title issues from the rest, keeping an unknown field with the row issues', () => {
    const grouped = groupOwnTariffIssues([ROW_DESI, FILE, TITLE, UNKNOWN_FIELD, ROW_PRICE]);

    expect(grouped.file).toEqual([FILE]);
    expect(grouped.title).toEqual([TITLE]);
    expect(grouped.rows).toEqual([ROW_DESI, UNKNOWN_FIELD, ROW_PRICE]);
  });
});

describe('knownOwnTariffIssueCode', () => {
  it('narrows a known code and refuses any other', () => {
    expect(knownOwnTariffIssueCode('OWN_TARIFF_DESI_DUPLICATE')).toBe('OWN_TARIFF_DESI_DUPLICATE');
    expect(knownOwnTariffIssueCode('NAME_INVALID_CHARACTERS')).toBe('NAME_INVALID_CHARACTERS');
    expect(knownOwnTariffIssueCode('FILE_REQUIRED')).toBeUndefined();
  });
});

describe('issueMetaNumber', () => {
  it('reads a numeric meta value and ignores a missing or non-numeric one', () => {
    expect(issueMetaNumber(ROW_DESI, 'row')).toBe(3);
    expect(issueMetaNumber(ROW_DESI, 'max')).toBe(1000);
    expect(issueMetaNumber(ROW_PRICE, 'max')).toBeUndefined();
    expect(issueMetaNumber({ field: 'x', code: 'y', meta: { row: '3' } }, 'row')).toBeUndefined();
    expect(issueMetaNumber(FILE, 'row')).toBeUndefined();
  });
});
