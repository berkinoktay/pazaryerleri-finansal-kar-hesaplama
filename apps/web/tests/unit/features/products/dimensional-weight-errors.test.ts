import { describe, expect, it } from 'vitest';

import {
  BULK_DESI_TOO_MANY_CODE,
  pickBulkDesiErrorCode,
} from '@/features/products/lib/dimensional-weight-errors';

import { problemApiError, validationApiError } from '../../../helpers/api-error';

describe('pickBulkDesiErrorCode', () => {
  it('reads the too-many refusal of the bulk desi write', () => {
    const error = validationApiError([
      { field: 'variantIds', code: 'INVALID_VARIANT_IDS_TOO_MANY' },
    ]);
    expect(pickBulkDesiErrorCode(error)).toBe(BULK_DESI_TOO_MANY_CODE);
  });

  it('reads a desi value code', () => {
    const error = validationApiError([
      { field: 'dimensionalWeight', code: 'INVALID_DIMENSIONAL_WEIGHT_TOO_LARGE' },
    ]);
    expect(pickBulkDesiErrorCode(error)).toBe('INVALID_DIMENSIONAL_WEIGHT_TOO_LARGE');
  });

  it('prefers the desi value code when both are present', () => {
    const error = validationApiError([
      { field: 'variantIds', code: 'INVALID_VARIANT_IDS_TOO_MANY' },
      { field: 'dimensionalWeight', code: 'INVALID_DIMENSIONAL_WEIGHT_FORMAT' },
    ]);
    expect(pickBulkDesiErrorCode(error)).toBe('INVALID_DIMENSIONAL_WEIGHT_FORMAT');
  });

  it('is null for another validation code', () => {
    const error = validationApiError([{ field: 'variantIds', code: 'INVALID_VARIANT_IDS_EMPTY' }]);
    expect(pickBulkDesiErrorCode(error)).toBeNull();
  });

  it('is null for an ApiError that is not a validation error', () => {
    expect(pickBulkDesiErrorCode(problemApiError(500, 'INTERNAL_ERROR'))).toBeNull();
  });

  it('is null for a plain Error', () => {
    expect(pickBulkDesiErrorCode(new Error('INVALID_VARIANT_IDS_TOO_MANY'))).toBeNull();
  });
});
