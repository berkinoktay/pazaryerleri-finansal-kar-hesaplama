import { describe, expect, it } from 'vitest';

import { isStaleCostProfileRefusal } from '@/features/costs/lib/stale-cost-profile-refusal';
import { networkError } from '@/lib/api-error';

import { problemApiError, validationApiError } from '../../../helpers/api-error';

describe('isStaleCostProfileRefusal', () => {
  it('is true when another tab already restored the profile or deleted it', () => {
    expect(isStaleCostProfileRefusal(problemApiError(409, 'COST_PROFILE_NOT_ARCHIVED'))).toBe(true);
    expect(isStaleCostProfileRefusal(problemApiError(404, 'COST_PROFILE_NOT_FOUND'))).toBe(true);
  });

  it('is false for a final refusal that leaves the row as it is', () => {
    // The caller lost the write permission while the confirm was open.
    expect(isStaleCostProfileRefusal(problemApiError(403, 'FORBIDDEN'))).toBe(false);
    expect(isStaleCostProfileRefusal(problemApiError(404, 'NOT_FOUND'))).toBe(false);
    expect(isStaleCostProfileRefusal(problemApiError(409, 'COST_PROFILE_ROLE_IMMUTABLE'))).toBe(
      false,
    );
    expect(
      isStaleCostProfileRefusal(validationApiError([{ field: 'links', code: 'INVALID_FIELD' }])),
    ).toBe(false);
  });

  it('is false for a refusal a retry may get through and for no answer at all', () => {
    expect(isStaleCostProfileRefusal(problemApiError(429, 'RATE_LIMITED'))).toBe(false);
    expect(isStaleCostProfileRefusal(problemApiError(503, 'COST_WRITE_BUSY'))).toBe(false);
    expect(isStaleCostProfileRefusal(networkError())).toBe(false);
  });

  it('is false for an error that is not an ApiError', () => {
    expect(isStaleCostProfileRefusal(new Error('COST_PROFILE_NOT_FOUND'))).toBe(false);
    expect(isStaleCostProfileRefusal({ status: 404, code: 'COST_PROFILE_NOT_FOUND' })).toBe(false);
    expect(isStaleCostProfileRefusal(undefined)).toBe(false);
  });
});
