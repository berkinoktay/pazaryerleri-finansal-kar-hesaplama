import {
  AuthApiError,
  AuthRetryableFetchError,
  AuthSessionMissingError,
} from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';

import { readAccessToken, type SessionSource } from '@/lib/api-client/access-token';
import { ApiError } from '@/lib/api-error';

function sessionSource(accessToken: string | null, error: unknown): SessionSource {
  return {
    getSession: () =>
      Promise.resolve({
        data: { session: accessToken === null ? null : { access_token: accessToken } },
        error,
      }),
  };
}

describe('readAccessToken', () => {
  it('returns the access token of the current session', async () => {
    await expect(readAccessToken(sessionSource('token-1', null))).resolves.toBe('token-1');
  });

  it('returns null when there is no session and no error', async () => {
    await expect(readAccessToken(sessionSource(null, null))).resolves.toBeNull();
  });

  it('throws AUTH_UNAVAILABLE when the refresh failed with a retryable error', async () => {
    // A gateway 504 and a network failure (status 0) are both retryable.
    for (const error of [
      new AuthRetryableFetchError('x', 504),
      new AuthRetryableFetchError('x', 0),
    ]) {
      const result = readAccessToken(sessionSource(null, error));

      await expect(result).rejects.toBeInstanceOf(ApiError);
      await expect(result).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE', status: 503 });
    }
  });

  it('returns null for a non-retryable error', async () => {
    for (const error of [
      new AuthApiError('x', 400, 'refresh_token_not_found'),
      new AuthApiError('x', 500, undefined),
      new AuthSessionMissingError(),
    ]) {
      await expect(readAccessToken(sessionSource(null, error))).resolves.toBeNull();
    }
  });
});
