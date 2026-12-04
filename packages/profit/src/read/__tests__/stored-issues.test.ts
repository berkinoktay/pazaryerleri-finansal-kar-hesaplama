import { ProfitIssueCode } from '@pazarsync/db/enums';
import { describe, expect, it } from 'vitest';

import { InvalidStoredProfitDataError } from '../../persistence/errors';
import { parseStoredIssues } from '../stored-issues';

describe('parseStoredIssues', () => {
  it('parses the persisted issue list', () => {
    const issues = parseStoredIssues([
      { code: 'MISSING_COST', orderItemId: 'item-1', detail: 'no cost on the order day' },
      { code: 'UNMAPPED_MARKETPLACE_RECORD', orderItemId: null, detail: null },
    ]);

    expect(issues).toEqual([
      {
        code: ProfitIssueCode.MISSING_COST,
        orderItemId: 'item-1',
        detail: 'no cost on the order day',
      },
      { code: ProfitIssueCode.UNMAPPED_MARKETPLACE_RECORD, orderItemId: null, detail: null },
    ]);
  });

  it('parses every known issue code, the reference-data one included', () => {
    for (const code of Object.values(ProfitIssueCode)) {
      expect(parseStoredIssues([{ code, orderItemId: null, detail: 'x' }])).toEqual([
        { code, orderItemId: null, detail: 'x' },
      ]);
    }
    expect(
      parseStoredIssues([
        { code: 'REFERENCE_DATA_MISSING', orderItemId: null, detail: 'FEE:PLATFORM_SERVICE' },
      ]),
    ).toEqual([
      {
        code: ProfitIssueCode.REFERENCE_DATA_MISSING,
        orderItemId: null,
        detail: 'FEE:PLATFORM_SERVICE',
      },
    ]);
  });

  it('drops a retired issue code and keeps the other issues', () => {
    // SELLER_CARGO_AGREEMENT_ESTIMATE was retired in engine version 13 (PR-6b), but a
    // statement an older engine wrote may still carry it until the stale sweep rewrites it.
    // Reading such a statement must not fail: the retired code is left out.
    const issues = parseStoredIssues([
      { code: 'CARRIER_NOT_RECOGNIZED', orderItemId: null, detail: 'Alternative Delivery' },
      { code: 'SELLER_CARGO_AGREEMENT_ESTIMATE', orderItemId: null, detail: null },
      { code: 'MISSING_COST', orderItemId: 'item-1', detail: null },
    ]);

    expect(issues).toEqual([
      {
        code: ProfitIssueCode.CARRIER_NOT_RECOGNIZED,
        orderItemId: null,
        detail: 'Alternative Delivery',
      },
      { code: ProfitIssueCode.MISSING_COST, orderItemId: 'item-1', detail: null },
    ]);
    expect(
      parseStoredIssues([
        { code: 'SELLER_CARGO_AGREEMENT_ESTIMATE', orderItemId: null, detail: null },
      ]),
    ).toEqual([]);
  });

  it('rejects an unknown issue code', () => {
    expect(() =>
      parseStoredIssues([{ code: 'NOT_A_REAL_CODE', orderItemId: null, detail: null }]),
    ).toThrow(InvalidStoredProfitDataError);
  });

  it('rejects a value that is not an array', () => {
    expect(() => parseStoredIssues({ code: 'MISSING_COST' })).toThrow(InvalidStoredProfitDataError);
    expect(() => parseStoredIssues('MISSING_COST')).toThrow(InvalidStoredProfitDataError);
    expect(() => parseStoredIssues(null)).toThrow(InvalidStoredProfitDataError);
  });

  it('rejects an element that is not an object', () => {
    expect(() => parseStoredIssues(['MISSING_COST'])).toThrow(InvalidStoredProfitDataError);
    expect(() => parseStoredIssues([null])).toThrow(InvalidStoredProfitDataError);
    expect(() => parseStoredIssues([['MISSING_COST', 'item-1']])).toThrow(
      InvalidStoredProfitDataError,
    );
  });

  it('rejects a non-string orderItemId or detail', () => {
    expect(() =>
      parseStoredIssues([{ code: 'MISSING_COST', orderItemId: 7, detail: null }]),
    ).toThrow(InvalidStoredProfitDataError);
    expect(() =>
      parseStoredIssues([{ code: 'MISSING_COST', orderItemId: 'item-1', detail: true }]),
    ).toThrow(InvalidStoredProfitDataError);
  });
});
