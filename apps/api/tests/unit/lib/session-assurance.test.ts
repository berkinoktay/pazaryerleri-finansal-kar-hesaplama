/**
 * Which GoTrue errors mean "GoTrue could not answer" rather than "GoTrue rejected
 * the token". The first must fail the admin gate closed with a 503 AUTH_UNAVAILABLE,
 * never a 401: a 401 makes the web app sign the admin out during a GoTrue outage.
 * Everything else stays a denied session (deny by default).
 *
 * Uses the real error classes the SDK returns (re-exported by supabase-js).
 */

import { AuthApiError, AuthRetryableFetchError, AuthUnknownError } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, type MockInstance, vi } from 'vitest';

import { AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS } from '@/config/auth-limits';
import { AuthUnavailableError } from '@/lib/errors';
import { goTrueUnavailableError, isGoTrueUnavailable } from '@/lib/session-assurance';

describe('isGoTrueUnavailable', () => {
  it('treats a retryable fetch error as unavailable, network failure (status 0) included', () => {
    expect(isGoTrueUnavailable(new AuthRetryableFetchError('fetch failed', 0))).toBe(true);
    expect(isGoTrueUnavailable(new AuthRetryableFetchError('bad gateway', 502))).toBe(true);
    expect(isGoTrueUnavailable(new AuthRetryableFetchError('unavailable', 503))).toBe(true);
  });

  it('treats a 5xx or 429 API error as unavailable', () => {
    for (const status of [500, 503, 429]) {
      expect(isGoTrueUnavailable(new AuthApiError('server side', status, undefined))).toBe(true);
    }
  });

  it('treats a token rejection or any other 4xx as a denied session', () => {
    for (const status of [400, 401, 403, 404]) {
      expect(isGoTrueUnavailable(new AuthApiError('rejected', status, 'bad_jwt'))).toBe(false);
    }
  });

  it('treats an error response with a non-JSON body as unavailable', () => {
    // auth-js raises AuthUnknownError (no status) when an error body is not JSON,
    // e.g. an HTML 500 page from a proxy; GoTrue answers every rejection in JSON.
    expect(isGoTrueUnavailable(new AuthUnknownError('not json', new SyntaxError('x')))).toBe(true);
  });

  it('treats any other error without a status as a denied session', () => {
    expect(isGoTrueUnavailable(new Error('plain'))).toBe(false);
    expect(isGoTrueUnavailable(null)).toBe(false);
    expect(isGoTrueUnavailable({ status: '503' })).toBe(false);
  });
});

describe('goTrueUnavailableError', () => {
  let warn: MockInstance<typeof console.warn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns an AuthUnavailableError with the configured Retry-After', () => {
    const err = goTrueUnavailableError(
      'getUser',
      new AuthRetryableFetchError('sdk-message-do-not-log', 504),
      'req-1',
    );
    expect(err).toBeInstanceOf(AuthUnavailableError);
    expect(err.retryAfterSeconds).toBe(AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS);
  });

  it('logs the check, the error name and the upstream status only', () => {
    goTrueUnavailableError(
      'getUser',
      new AuthRetryableFetchError('sdk-message-do-not-log', 504),
      'req-1',
    );
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith('[auth] GoTrue unavailable', {
      check: 'getUser',
      errorName: 'AuthRetryableFetchError',
      upstreamStatus: 504,
      requestId: 'req-1',
    });
  });
});
