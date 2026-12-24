import { describe, expect, it } from 'vitest';

import {
  readQuickCostConflict,
  readQuickCostFieldIssue,
} from '@/features/costs/lib/quick-cost-error';

import { problemApiError, validationApiError } from '../../../helpers/api-error';

const CONFLICT = 'QUICK_COST_PURCHASE_PROFILE_CONFLICT';

describe('readQuickCostConflict', () => {
  it('reads the profile ids, with no counts when the API sent none', () => {
    const error = problemApiError(409, CONFLICT, { profileIds: ['a', 'b'] });
    expect(readQuickCostConflict(error)).toEqual({
      profileIds: ['a', 'b'],
      conflictingVariantCount: null,
      targetVariantCount: null,
      allLinksSingleQuantity: false,
    });
  });

  it('reads both counts and the single quantity flag when the API sent them', () => {
    const error = problemApiError(409, CONFLICT, {
      profileIds: ['a'],
      conflictingVariantCount: 2,
      targetVariantCount: 3,
      allLinksSingleQuantity: true,
    });
    expect(readQuickCostConflict(error)).toEqual({
      profileIds: ['a'],
      conflictingVariantCount: 2,
      targetVariantCount: 3,
      allLinksSingleQuantity: true,
    });
  });

  it.each([{ flag: false }, { flag: 'true' }, { flag: 1 }, { flag: null }])(
    'reads the single quantity flag as false for $flag: only a literal true counts',
    ({ flag }) => {
      const error = problemApiError(409, CONFLICT, {
        profileIds: ['a'],
        allLinksSingleQuantity: flag,
      });
      expect(readQuickCostConflict(error)).toMatchObject({ allLinksSingleQuantity: false });
    },
  );

  it('is null when profileIds is missing, empty or not a string array', () => {
    expect(readQuickCostConflict(problemApiError(409, CONFLICT))).toBeNull();
    expect(readQuickCostConflict(problemApiError(409, CONFLICT, { other: 1 }))).toBeNull();
    expect(readQuickCostConflict(problemApiError(409, CONFLICT, { profileIds: [] }))).toBeNull();
    expect(readQuickCostConflict(problemApiError(409, CONFLICT, { profileIds: 'a' }))).toBeNull();
    expect(
      readQuickCostConflict(problemApiError(409, CONFLICT, { profileIds: ['a', 2] })),
    ).toBeNull();
  });

  it('is null for another code or a plain Error', () => {
    expect(
      readQuickCostConflict(problemApiError(409, 'CONFLICT', { profileIds: ['a'] })),
    ).toBeNull();
    expect(readQuickCostConflict(new Error('boom'))).toBeNull();
    expect(readQuickCostConflict(undefined)).toBeNull();
  });
});

describe('readQuickCostFieldIssue', () => {
  it('returns the VAT rate issue', () => {
    const error = validationApiError([{ field: 'vatRate', code: 'QUICK_COST_VAT_RATE_REQUIRED' }]);
    expect(readQuickCostFieldIssue(error)).toEqual({
      field: 'vatRate',
      code: 'QUICK_COST_VAT_RATE_REQUIRED',
    });
  });

  it('prefers the VAT rate issue over an earlier issue', () => {
    const error = validationApiError([
      { field: 'amountGross', code: 'AMOUNT_INVALID_FORMAT' },
      { field: 'vatRate', code: 'QUICK_COST_VAT_RATE_REQUIRED' },
    ]);
    expect(readQuickCostFieldIssue(error)).toEqual({
      field: 'vatRate',
      code: 'QUICK_COST_VAT_RATE_REQUIRED',
    });
  });

  it('returns the first issue when none is the VAT rate issue', () => {
    const error = validationApiError([
      { field: 'amountGross', code: 'AMOUNT_TOO_LARGE' },
      { field: 'vatRate', code: 'VAT_RATE_TOO_LARGE' },
    ]);
    expect(readQuickCostFieldIssue(error)).toEqual({
      field: 'amountGross',
      code: 'AMOUNT_TOO_LARGE',
    });
  });

  it('maps an unknown code, and a server code the web does not list, to INVALID_FIELD', () => {
    expect(
      readQuickCostFieldIssue(
        validationApiError([{ field: 'amountGross', code: 'SOMETHING_NEW' }]),
      ),
    ).toEqual({ field: 'amountGross', code: 'INVALID_FIELD' });
    expect(
      readQuickCostFieldIssue(
        validationApiError([{ field: 'target', code: 'QUICK_COST_TOO_MANY_VARIANTS' }]),
      ),
    ).toEqual({ field: 'target', code: 'INVALID_FIELD' });
  });

  it('is null for a validation error without issues', () => {
    expect(readQuickCostFieldIssue(validationApiError([]))).toBeNull();
  });

  it('is null for a non-validation error', () => {
    expect(
      readQuickCostFieldIssue(problemApiError(409, CONFLICT, { profileIds: ['a'] })),
    ).toBeNull();
    expect(readQuickCostFieldIssue(new Error('boom'))).toBeNull();
  });
});
