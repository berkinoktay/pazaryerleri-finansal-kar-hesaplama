import { describe, expect, it } from 'vitest';

import {
  isCostProfileValidationError,
  readCostProfileFieldIssues,
} from '@/features/costs/lib/cost-profile-field-error';

import { problemApiError, validationApiError } from '../../../helpers/api-error';

describe('isCostProfileValidationError', () => {
  it('is true for a validation error, also one with no issue on a field the form shows', () => {
    expect(isCostProfileValidationError(validationApiError([]))).toBe(true);
    expect(
      isCostProfileValidationError(
        validationApiError([{ field: 'storeId', code: 'INVALID_STORE_ID' }]),
      ),
    ).toBe(true);
  });

  it('is false for any other error', () => {
    expect(isCostProfileValidationError(problemApiError(409, 'COST_PROFILE_NAME_TAKEN'))).toBe(
      false,
    );
    expect(isCostProfileValidationError(new Error('boom'))).toBe(false);
    expect(isCostProfileValidationError(undefined)).toBe(false);
  });
});

describe('readCostProfileFieldIssues', () => {
  it.each([
    ['name', 'NAME_REQUIRED', 'nameRequired'],
    ['name', 'NAME_TOO_LONG', 'nameTooLong'],
    ['amountGross', 'AMOUNT_INVALID_FORMAT', 'amountInvalid'],
    ['amountGross', 'AMOUNT_TOO_LARGE', 'amountTooLarge'],
    ['note', 'NOTE_TOO_LONG', 'noteTooLong'],
  ])('reads %s %s as the form message %s', (field, code, message) => {
    expect(readCostProfileFieldIssues(validationApiError([{ field, code }]))).toEqual([
      { field, message },
    ]);
  });

  it('reads a code the form has no message for as invalidField', () => {
    const error = validationApiError([
      { field: 'vatRate', code: 'VAT_RATE_TOO_LARGE' },
      { field: 'type', code: 'SOMETHING_NEW' },
    ]);
    expect(readCostProfileFieldIssues(error)).toEqual([
      { field: 'vatRate', message: 'invalidField' },
      { field: 'type', message: 'invalidField' },
    ]);
  });

  it('drops an issue on a field the form does not show and keeps the order of the rest', () => {
    const error = validationApiError([
      { field: 'note', code: 'NOTE_TOO_LONG' },
      { field: 'storeId', code: 'INVALID_STORE_ID' },
      { field: 'amountGross', code: 'AMOUNT_TOO_LARGE' },
    ]);
    expect(readCostProfileFieldIssues(error)).toEqual([
      { field: 'note', message: 'noteTooLong' },
      { field: 'amountGross', message: 'amountTooLarge' },
    ]);
  });

  it('reads nothing from another error', () => {
    expect(readCostProfileFieldIssues(problemApiError(409, 'COST_PROFILE_NAME_TAKEN'))).toEqual([]);
    expect(readCostProfileFieldIssues(problemApiError(500, 'INTERNAL_ERROR'))).toEqual([]);
    expect(readCostProfileFieldIssues(new Error('boom'))).toEqual([]);
    expect(readCostProfileFieldIssues(undefined)).toEqual([]);
    expect(readCostProfileFieldIssues(validationApiError([]))).toEqual([]);
  });
});
