import {
  AuthApiError,
  AuthInvalidJwtError,
  AuthRetryableFetchError,
  AuthSessionMissingError,
  AuthUnknownError,
  type User,
} from '@supabase/supabase-js';
import { describe, expect, it } from 'vitest';

import { sessionStatusOf } from '@/lib/supabase/session-status';

const USER: User = {
  id: 'u1',
  app_metadata: {},
  user_metadata: {},
  aud: 'authenticated',
  created_at: '2026-01-01T00:00:00Z',
};

describe('sessionStatusOf', () => {
  it('is authenticated when GoTrue returned a user', () => {
    expect(sessionStatusOf(USER, null)).toBe('authenticated');
  });

  it('is unavailable for a retryable fetch error', () => {
    expect(sessionStatusOf(null, new AuthRetryableFetchError('x', 504))).toBe('unavailable');
    expect(sessionStatusOf(null, new AuthRetryableFetchError('x', 0))).toBe('unavailable');
  });

  it('is anonymous when the session is missing', () => {
    expect(sessionStatusOf(null, new AuthSessionMissingError())).toBe('anonymous');
  });

  it('is anonymous for a rejected token', () => {
    expect(sessionStatusOf(null, new AuthApiError('x', 403, 'bad_jwt'))).toBe('anonymous');
    expect(sessionStatusOf(null, new AuthApiError('x', 400, 'refresh_token_not_found'))).toBe(
      'anonymous',
    );
    expect(sessionStatusOf(null, new AuthInvalidJwtError('x'))).toBe('anonymous');
  });

  it('treats a GoTrue 500, a 429 and a non-JSON error as anonymous', () => {
    expect(sessionStatusOf(null, new AuthApiError('x', 500, undefined))).toBe('anonymous');
    expect(sessionStatusOf(null, new AuthApiError('x', 429, 'over_request_rate_limit'))).toBe(
      'anonymous',
    );
    expect(sessionStatusOf(null, new AuthUnknownError('x', new Error('not json')))).toBe(
      'anonymous',
    );
  });

  it('is anonymous with no user and no error, and for a plain Error', () => {
    expect(sessionStatusOf(null, null)).toBe('anonymous');
    expect(sessionStatusOf(null, new Error('x'))).toBe('anonymous');
  });
});
