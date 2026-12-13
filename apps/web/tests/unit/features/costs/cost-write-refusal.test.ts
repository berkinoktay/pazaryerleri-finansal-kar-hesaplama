import { describe, expect, it } from 'vitest';

import {
  isCostWriteValidationRefusal,
  isFinalCostWriteRefusal,
} from '@/features/costs/lib/cost-write-refusal';
import { networkError } from '@/lib/api-error';

import { problemApiError, validationApiError } from '../../../helpers/api-error';

describe('isFinalCostWriteRefusal', () => {
  it('is true for a refusal a retry cannot change: a 422, a 409 and a 404', () => {
    expect(
      isFinalCostWriteRefusal(
        validationApiError([{ field: 'amountGross', code: 'AMOUNT_TOO_LARGE' }]),
      ),
    ).toBe(true);
    expect(isFinalCostWriteRefusal(problemApiError(409, 'COST_PROFILE_ROLE_IMMUTABLE'))).toBe(true);
    expect(isFinalCostWriteRefusal(problemApiError(404, 'NOT_FOUND'))).toBe(true);
  });

  it('is false for a rate limit, a server failure, a busy write and no answer at all', () => {
    expect(isFinalCostWriteRefusal(problemApiError(429, 'RATE_LIMITED'))).toBe(false);
    expect(isFinalCostWriteRefusal(problemApiError(500, 'INTERNAL_ERROR'))).toBe(false);
    expect(isFinalCostWriteRefusal(problemApiError(503, 'COST_WRITE_BUSY'))).toBe(false);
    // A request that could not reach the API has status 0.
    expect(isFinalCostWriteRefusal(networkError())).toBe(false);
  });

  it('is false for an error that is not an ApiError', () => {
    expect(isFinalCostWriteRefusal(new Error('boom'))).toBe(false);
    expect(isFinalCostWriteRefusal({ status: 409, code: 'CONFLICT' })).toBe(false);
    expect(isFinalCostWriteRefusal(undefined)).toBe(false);
  });
});

describe('isCostWriteValidationRefusal', () => {
  it('is true for a 422 VALIDATION_ERROR', () => {
    expect(
      isCostWriteValidationRefusal(
        validationApiError([{ field: 'variantIds', code: 'INVALID_FIELD' }]),
      ),
    ).toBe(true);
  });

  it('is false for a 422 with its own code, a 409, a 500, no answer and a non-ApiError', () => {
    expect(
      isCostWriteValidationRefusal(problemApiError(422, 'COST_PROFILE_VARIANT_ORG_MISMATCH')),
    ).toBe(false);
    expect(
      isCostWriteValidationRefusal(problemApiError(409, 'COST_PROFILE_ARCHIVED_CANNOT_ATTACH')),
    ).toBe(false);
    expect(isCostWriteValidationRefusal(problemApiError(500, 'INTERNAL_ERROR'))).toBe(false);
    expect(isCostWriteValidationRefusal(networkError())).toBe(false);
    expect(isCostWriteValidationRefusal(new Error('boom'))).toBe(false);
    expect(isCostWriteValidationRefusal(undefined)).toBe(false);
  });
});
