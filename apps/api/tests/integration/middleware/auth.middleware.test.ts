import { randomUUID } from 'node:crypto';

import {
  AuthApiError,
  AuthError,
  AuthInvalidJwtError,
  AuthRetryableFetchError,
  AuthSessionMissingError,
  AuthUnknownError,
} from '@supabase/supabase-js';
import type { Context } from 'hono';
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  type MockInstance,
  vi,
} from 'vitest';

import { getSupabaseAdminClient } from '@/lib/supabase-admin-client';
import { authMiddleware } from '@/middleware/auth.middleware';
import { requestIdMiddleware } from '@/middleware/request-id.middleware';
import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createTestApp } from '../../helpers/create-test-app';

function makeApp() {
  const app = createTestApp<{ userId: string; email: string | undefined }>();
  app.use('*', authMiddleware);
  app.get('/echo', (c) => c.json({ userId: c.get('userId'), email: c.get('email') }));
  return app;
}

type EchoVariables = { userId: string; email: string | undefined };

/** Same chain as makeApp, but the `/echo` handler is a spy so a test can prove it never ran. */
function makeAppWithHandlerSpy() {
  const handler = vi.fn((c: Context<{ Variables: EchoVariables }>) =>
    c.json({ userId: c.get('userId'), email: c.get('email') }),
  );
  const app = createTestApp<EchoVariables>();
  app.use('*', authMiddleware);
  app.get('/echo', handler);
  return { app, handler };
}

/** makeApp's chain behind requestIdMiddleware, as createApp mounts it, so the warn line gets an id. */
function makeAppWithRequestId(): ReturnType<typeof createTestApp<EchoVariables>> {
  const app = createTestApp<EchoVariables>();
  app.use('*', requestIdMiddleware);
  app.use('*', authMiddleware);
  app.get('/echo', (c) => c.json({ userId: c.get('userId'), email: c.get('email') }));
  return app;
}

// Sentinels that must never show up in a log line or a response body.
const TOKEN = 'opaque-token-do-not-log';
const SDK_MESSAGE = 'sdk-message-do-not-log';

/** GoTrue could not answer: network failure, gateway error, 5xx, 429, non-JSON body. */
const UNAVAILABLE_CASES: [string, AuthError][] = [
  ['a retryable 504', new AuthRetryableFetchError(SDK_MESSAGE, 504)],
  ['a network failure (status 0)', new AuthRetryableFetchError(SDK_MESSAGE, 0)],
  ['an API 500', new AuthApiError(SDK_MESSAGE, 500, undefined)],
  ['an API 429', new AuthApiError(SDK_MESSAGE, 429, 'over_request_rate_limit')],
  ['a non-JSON error body', new AuthUnknownError(SDK_MESSAGE, new SyntaxError('x'))],
];

/** GoTrue answered and rejected the token (deny by default for anything unclassified). */
const REJECTION_CASES: [string, AuthError][] = [
  ['a 401 bad_jwt', new AuthApiError(SDK_MESSAGE, 401, 'bad_jwt')],
  ['a 403 bad_jwt', new AuthApiError(SDK_MESSAGE, 403, 'bad_jwt')],
  ['a 400 validation_failed', new AuthApiError(SDK_MESSAGE, 400, 'validation_failed')],
  ['a 404 user_not_found', new AuthApiError(SDK_MESSAGE, 404, 'user_not_found')],
  ['a missing session', new AuthSessionMissingError()],
  ['an invalid JWT (status 400)', new AuthInvalidJwtError(SDK_MESSAGE)],
  ['a status-less AuthError', new AuthError(SDK_MESSAGE)],
];

/** Stubs only the SDK's getUser answer; the middleware and the error mapping are real. */
function stubGetUser(error: AuthError) {
  return vi
    .spyOn(getSupabaseAdminClient().auth, 'getUser')
    .mockResolvedValue({ data: { user: null }, error });
}

describe('authMiddleware', () => {
  let warn: MockInstance<typeof console.warn>;

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sets userId + email on context for a valid Supabase-issued token', async () => {
    const user = await createAuthenticatedTestUser();
    const app = makeApp();

    const res = await app.request('/echo', {
      headers: { Authorization: bearer(user.accessToken) },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { userId: string; email: string };
    expect(body.userId).toBe(user.id);
    expect(body.email).toBe(user.email);
  });

  it('returns 401 when Authorization header is missing', async () => {
    const app = makeApp();
    const res = await app.request('/echo');
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('UNAUTHENTICATED');
  });

  it('returns 401 when Authorization header is not Bearer', async () => {
    const app = makeApp();
    const res = await app.request('/echo', {
      headers: { Authorization: 'Basic dXNlcjpwYXNz' },
    });
    expect(res.status).toBe(401);
  });

  it('returns 401 for a malformed/garbage Bearer token', async () => {
    const app = makeApp();
    const res = await app.request('/echo', {
      headers: { Authorization: bearer('this-is-not-a-jwt') },
    });
    expect(res.status).toBe(401);
  });

  it('returns 401 for a well-shaped JWT that Supabase did not sign', async () => {
    const app = makeApp();
    // Any unsigned / wrong-key JWT — Supabase's getUser rejects it.
    const fake =
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJmYWtlIiwiZXhwIjo5OTk5OTk5OTk5fQ.not-a-real-signature';
    const res = await app.request('/echo', {
      headers: { Authorization: bearer(fake) },
    });
    expect(res.status).toBe(401);
  });

  it('returns 401 when Authorization header is an empty string', async () => {
    const app = makeApp();
    const res = await app.request('/echo', {
      headers: { Authorization: '' },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { code: string };
    expect(body.code).toBe('UNAUTHENTICATED');
  });

  it('returns 401 when header is the bare word "Bearer" with no token', async () => {
    const app = makeApp();
    const res = await app.request('/echo', {
      headers: { Authorization: 'Bearer' },
    });
    expect(res.status).toBe(401);
  });

  it('returns 401 when header is "Bearer " with trailing whitespace and no token', async () => {
    const app = makeApp();
    const res = await app.request('/echo', {
      headers: { Authorization: 'Bearer   ' },
    });
    expect(res.status).toBe(401);
  });

  it('accepts a lowercase "bearer" prefix — case-insensitive per RFC 6750 §2.1', async () => {
    // Pinning the case-insensitive match in regex `/^Bearer\s+(.+)$/i`
    // so a future tightening of the parser does not break legitimate
    // clients that send lowercase or mixed case.
    const user = await createAuthenticatedTestUser();
    const app = makeApp();
    const res = await app.request('/echo', {
      headers: { Authorization: `bearer ${user.accessToken}` },
    });
    expect(res.status).toBe(200);
  });

  it('accepts double whitespace between "Bearer" and token', async () => {
    // The `\s+` quantifier eats one-or-more whitespace; locking this down
    // so a proxy that re-emits the header with extra padding does not 401.
    const user = await createAuthenticatedTestUser();
    const app = makeApp();
    const res = await app.request('/echo', {
      headers: { Authorization: `Bearer  ${user.accessToken}` },
    });
    expect(res.status).toBe(200);
  });

  it('returns 401 when the token was valid but the user has since been deleted', async () => {
    // Real-world scenario: user signs in, gets a token, admin deletes
    // their auth.users row before the token TTL expires. Supabase's
    // `getUser(token)` must reject the now-orphaned token, otherwise an
    // attacker with an exfiltrated token retains access past the
    // intended revocation point.
    //
    // Mint a throwaway (non-pooled) user via the email override: if this
    // test destroyed a pooled user it would leak an ordering dependency into
    // whichever later test reuses that pool slot. The `@test.local` suffix
    // keeps the teardown purge covering it.
    const user = await createAuthenticatedTestUser({
      email: `delete-me-${randomUUID()}@test.local`,
    });
    const app = makeApp();

    // Sanity check — token works while user exists.
    const before = await app.request('/echo', {
      headers: { Authorization: bearer(user.accessToken) },
    });
    expect(before.status).toBe(200);

    // Delete via admin API, mirroring an org-admin-removes-member flow.
    const { createClient } = await import('@supabase/supabase-js');
    const url = process.env['SUPABASE_URL'];
    const secret = process.env['SUPABASE_SECRET_KEY'];
    if (url === undefined || url.length === 0 || secret === undefined || secret.length === 0) {
      throw new Error('SUPABASE_URL and SUPABASE_SECRET_KEY must be set for this test');
    }
    const admin = createClient(url, secret, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { error: deleteErr } = await admin.auth.admin.deleteUser(user.id);
    expect(deleteErr).toBeNull();

    const after = await app.request('/echo', {
      headers: { Authorization: bearer(user.accessToken) },
    });
    expect(after.status).toBe(401);
    const body = (await after.json()) as { code: string };
    expect(body.code).toBe('UNAUTHENTICATED');
  });

  it('returns 401 for a token whose session was signed out', async () => {
    // A global sign-out revokes the session while the access token is still
    // inside its TTL. GoTrue must reject it on `/user` with a 4xx, which stays a
    // 401: a real rejection must never read as "GoTrue unavailable".
    //
    // Throwaway (non-pooled) user via the email override, as in the deleted-user
    // case above, so no pooled user's session is revoked.
    const user = await createAuthenticatedTestUser({
      email: `signed-out-${randomUUID()}@test.local`,
    });
    const app = makeApp();

    const before = await app.request('/echo', {
      headers: { Authorization: bearer(user.accessToken) },
    });
    expect(before.status).toBe(200);

    const { error: signOutError } = await getSupabaseAdminClient().auth.admin.signOut(
      user.accessToken,
      'global',
    );
    expect(signOutError).toBeNull();

    const after = await app.request('/echo', {
      headers: { Authorization: bearer(user.accessToken) },
    });
    expect(after.status).toBe(401);
    const body: unknown = await after.json();
    expect(body).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(after.headers.get('Retry-After')).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(UNAVAILABLE_CASES)(
    'answers 503 AUTH_UNAVAILABLE when GoTrue fails with %s',
    async (_label, error) => {
      const getUser = stubGetUser(error);
      const app = makeApp();

      const res = await app.request('/echo', { headers: { Authorization: bearer(TOKEN) } });

      expect(res.status).toBe(503);
      expect(res.headers.get('Retry-After')).toBe('5');
      const body: unknown = await res.json();
      expect(body).toMatchObject({
        status: 503,
        code: 'AUTH_UNAVAILABLE',
        title: 'Authentication service unavailable',
        detail: 'The authentication service could not verify the session',
      });
      expect(getUser).toHaveBeenCalledTimes(1);
      expect(getUser).toHaveBeenCalledWith(TOKEN);
    },
  );

  it('never reaches the handler when GoTrue is unavailable', async () => {
    stubGetUser(new AuthRetryableFetchError(SDK_MESSAGE, 504));
    const { app, handler } = makeAppWithHandlerSpy();

    const res = await app.request('/echo', { headers: { Authorization: bearer(TOKEN) } });

    expect(res.status).toBe(503);
    expect(handler).toHaveBeenCalledTimes(0);
    const body: unknown = await res.json();
    expect(body).not.toHaveProperty('userId');
  });

  it.each(REJECTION_CASES)(
    'stays 401 UNAUTHENTICATED when GoTrue rejects with %s',
    async (_label, error) => {
      stubGetUser(error);
      const { app, handler } = makeAppWithHandlerSpy();

      const res = await app.request('/echo', { headers: { Authorization: bearer(TOKEN) } });

      expect(res.status).toBe(401);
      const body: unknown = await res.json();
      expect(body).toMatchObject({
        code: 'UNAUTHENTICATED',
        detail: 'Invalid or expired token',
      });
      expect(res.headers.get('Retry-After')).toBeNull();
      expect(handler).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
    },
  );

  it('logs the error name and status, never the token or the SDK message', async () => {
    stubGetUser(new AuthRetryableFetchError(SDK_MESSAGE, 504));
    const app = makeApp();

    const res = await app.request('/echo', { headers: { Authorization: bearer(TOKEN) } });
    const responseText = await res.text();

    expect(res.status).toBe(503);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      '[auth] GoTrue unavailable',
      expect.objectContaining({
        check: 'getUser',
        errorName: 'AuthRetryableFetchError',
        upstreamStatus: 504,
      }),
    );
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(TOKEN);
    expect(logged).not.toContain(SDK_MESSAGE);
    expect(responseText).not.toContain(TOKEN);
    expect(responseText).not.toContain(SDK_MESSAGE);
  });

  it('passes the request id to the warn line', async () => {
    stubGetUser(new AuthRetryableFetchError(SDK_MESSAGE, 504));
    const app = makeAppWithRequestId();

    const res = await app.request('/echo', {
      headers: { Authorization: bearer(TOKEN), 'X-Request-Id': 'req-test' },
    });

    expect(res.status).toBe(503);
    expect(warn).toHaveBeenCalledWith(
      '[auth] GoTrue unavailable',
      expect.objectContaining({ check: 'getUser', requestId: 'req-test' }),
    );
  });
});
