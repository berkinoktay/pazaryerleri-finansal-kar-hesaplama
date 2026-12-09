import { AuthRetryableFetchError } from '@supabase/supabase-js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ADMIN_ACCESS_DETAILS, AuthUnavailableError } from '@/lib/errors';
import { readVerifiedAssurance } from '@/lib/session-assurance';
import { getSupabaseAdminClient } from '@/lib/supabase-admin-client';
import { authMiddleware } from '@/middleware/auth.middleware';
import {
  platformAdminMiddleware,
  requirePlatformAdminContext,
  type PlatformAdminVariables,
} from '@/middleware/platform-admin.middleware';
import { requestIdMiddleware } from '@/middleware/request-id.middleware';
import { bearer, createAuthenticatedTestUser, createMfaVerifiedTestUser } from '../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createTestApp } from '../../helpers/create-test-app';
import { createPlatformAdmin } from '../../helpers/factories';

// Exactly the gate's Variables, as an admin sub-app declares them (the pattern of
// `createSubApp<{ Variables: StoreAccessVariables }>()` in src/workbooks).
type GateTestApp = ReturnType<typeof createTestApp<PlatformAdminVariables>>;

const ECHO_PATH = '/admin/echo';

/** Echo handler behind the gate; reads the context the way real admin handlers do. */
function addEchoRoute(app: GateTestApp): void {
  app.all(ECHO_PATH, (c) => {
    const admin = requirePlatformAdminContext(c);
    return c.json({ platformAdminUserId: admin.userId });
  });
}

/** The production order: authMiddleware, then the gate. */
function makeApp(): GateTestApp {
  const app = createTestApp<PlatformAdminVariables>();
  app.use('*', authMiddleware);
  app.use('/admin/*', platformAdminMiddleware);
  addEchoRoute(app);
  return app;
}

/** makeApp's chain behind requestIdMiddleware, as createApp mounts it, so the warn line gets an id. */
function makeAppWithRequestId(): GateTestApp {
  const app = createTestApp<PlatformAdminVariables>();
  app.use('*', requestIdMiddleware);
  app.use('*', authMiddleware);
  app.use('/admin/*', platformAdminMiddleware);
  addEchoRoute(app);
  return app;
}

/**
 * Only the gate, behind a stub that puts `userId` on context (or nothing). Proves
 * the gate verifies the token by itself instead of trusting what ran before it.
 */
function makeGateOnlyApp(userId: string | undefined): GateTestApp {
  const app = createTestApp<PlatformAdminVariables>();
  app.use('*', async (c, next) => {
    if (userId !== undefined) c.set('userId', userId);
    await next();
  });
  app.use('/admin/*', platformAdminMiddleware);
  addEchoRoute(app);
  return app;
}

/**
 * DELIBERATE FORGERY - the one allowed exception to the "no hand-rolled JWTs"
 * rule (apps/api/CLAUDE.md). Keeps the real header and signature of a genuine
 * GoTrue token and rewrites only the payload to claim an AAL2 session with a TOTP
 * method. A gate that read the claim without GoTrue verifying the exact token
 * would let it through.
 */
function forgeAal2Payload(token: string): string {
  const [header, payload, signature] = token.split('.');
  if (header === undefined || payload === undefined || signature === undefined) {
    throw new Error('expected a three-part JWT');
  }
  const claims: unknown = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  if (typeof claims !== 'object' || claims === null) {
    throw new Error('expected a JSON object payload');
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const forgedClaims = {
    ...claims,
    aal: 'aal2',
    amr: [
      { method: 'totp', timestamp: nowSeconds },
      { method: 'password', timestamp: nowSeconds },
    ],
  };
  const forgedPayload = Buffer.from(JSON.stringify(forgedClaims), 'utf8').toString('base64url');
  return `${header}.${forgedPayload}.${signature}`;
}

describe('platformAdminMiddleware', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('401 without a token', async () => {
    const res = await makeApp().request(ECHO_PATH);

    expect(res.status).toBe(401);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('403 PLATFORM_ADMIN_REQUIRED for a signed-in non-admin at AAL1', async () => {
    const user = await createAuthenticatedTestUser();

    const res = await makeApp().request(ECHO_PATH, {
      headers: { Authorization: bearer(user.accessToken) },
    });

    expect(res.status).toBe(403);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      status: 403,
      code: 'PLATFORM_ADMIN_REQUIRED',
      detail: ADMIN_ACCESS_DETAILS.PLATFORM_ADMIN_REQUIRED,
    });
    expect(JSON.stringify(body)).not.toContain(user.email);
  });

  it('403 PLATFORM_ADMIN_REQUIRED for a non-admin at AAL2', async () => {
    const mfaUser = await createMfaVerifiedTestUser();

    const res = await makeApp().request(ECHO_PATH, {
      headers: { Authorization: bearer(mfaUser.aal2AccessToken) },
    });

    expect(res.status).toBe(403);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ code: 'PLATFORM_ADMIN_REQUIRED' });
  });

  it('403 MFA_REQUIRED for an admin with no factor', async () => {
    const user = await createAuthenticatedTestUser();
    await createPlatformAdmin(user.id);

    const res = await makeApp().request(ECHO_PATH, {
      headers: { Authorization: bearer(user.accessToken) },
    });

    expect(res.status).toBe(403);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      status: 403,
      code: 'MFA_REQUIRED',
      detail: ADMIN_ACCESS_DETAILS.MFA_REQUIRED,
    });
  });

  it('denies an admin with a verified factor on a password-only session', async () => {
    const mfaUser = await createMfaVerifiedTestUser();
    await createPlatformAdmin(mfaUser.id);

    const res = await makeApp().request(ECHO_PATH, {
      headers: { Authorization: bearer(mfaUser.passwordOnlyAccessToken) },
    });

    expect(res.status).toBe(403);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ code: 'MFA_REQUIRED' });
  });

  it('200 for an admin at AAL2, and the handler sees platformAdmin.userId', async () => {
    const mfaUser = await createMfaVerifiedTestUser();
    await createPlatformAdmin(mfaUser.id);

    const res = await makeApp().request(ECHO_PATH, {
      headers: { Authorization: bearer(mfaUser.aal2AccessToken) },
    });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toEqual({ platformAdminUserId: mfaUser.id });
  });

  it('denies a token whose payload was rewritten to aal2', async () => {
    // The admin's genuine AAL1 (password-only) token is the forgery's base.
    const admin = await createAuthenticatedTestUser();
    await createPlatformAdmin(admin.id);
    const forged = forgeAal2Payload(admin.accessToken);
    expect(forged).not.toBe(admin.accessToken);

    // Full chain: authMiddleware's getUser already refuses the broken signature.
    const throughChain = await makeApp().request(ECHO_PATH, {
      headers: { Authorization: bearer(forged) },
    });
    expect(throughChain.status).toBe(401);

    // Gate alone, with userId already pointing at the admin: the gate must refuse
    // the token on its own verification, never answer 200.
    const throughGateOnly = await makeGateOnlyApp(admin.id).request(ECHO_PATH, {
      headers: { Authorization: bearer(forged) },
    });
    expect(throughGateOnly.status).toBe(401);
    const body: unknown = await throughGateOnly.json();
    expect(body).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('503 AUTH_UNAVAILABLE, not 401, when GoTrue cannot answer the assurance check', async () => {
    // A GoTrue outage must not read as an invalid session: a 401 signs the admin
    // out in the web app. Only the SDK's assurance answer is stubbed (as the
    // retryable fetch error auth-js returns for a 503); the token, authMiddleware's
    // getUser and the platform_admins row are real.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const admin = await createAuthenticatedTestUser();
    await createPlatformAdmin(admin.id);
    const assurance = vi
      .spyOn(getSupabaseAdminClient().auth.mfa, 'getAuthenticatorAssuranceLevel')
      .mockResolvedValue({ data: null, error: new AuthRetryableFetchError('unavailable', 503) });

    const res = await makeApp().request(ECHO_PATH, {
      headers: { Authorization: bearer(admin.accessToken) },
    });

    expect(assurance).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('5');
    const body: unknown = await res.json();
    expect(body).toMatchObject({ code: 'AUTH_UNAVAILABLE' });
    expect(warn).toHaveBeenCalledWith(
      '[auth] GoTrue unavailable',
      expect.objectContaining({
        check: 'assurance',
        errorName: 'AuthRetryableFetchError',
        upstreamStatus: 503,
      }),
    );

    // The thrown error is the fixed-message AuthUnavailableError, never the token.
    const failure = await readVerifiedAssurance(admin.accessToken).then(
      () => new Error('expected readVerifiedAssurance to throw'),
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(AuthUnavailableError);
    const message = failure instanceof AuthUnavailableError ? failure.message : '';
    expect(message).not.toContain(admin.accessToken);
  });

  it('passes the request id to the warn line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const admin = await createAuthenticatedTestUser();
    await createPlatformAdmin(admin.id);
    vi.spyOn(getSupabaseAdminClient().auth.mfa, 'getAuthenticatorAssuranceLevel').mockResolvedValue(
      { data: null, error: new AuthRetryableFetchError('unavailable', 503) },
    );

    const res = await makeAppWithRequestId().request(ECHO_PATH, {
      headers: { Authorization: bearer(admin.accessToken), 'X-Request-Id': 'req-test' },
    });

    expect(res.status).toBe(503);
    expect(warn).toHaveBeenCalledWith(
      '[auth] GoTrue unavailable',
      expect.objectContaining({ check: 'assurance', requestId: 'req-test' }),
    );
  });

  it('500 when the gate runs without userId on context', async () => {
    // A wiring bug (gate mounted before authMiddleware) must be loud, not a 403.
    const admin = await createAuthenticatedTestUser();
    await createPlatformAdmin(admin.id);

    const res = await makeGateOnlyApp(undefined).request(ECHO_PATH, {
      headers: { Authorization: bearer(admin.accessToken) },
    });

    expect(res.status).toBe(500);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ code: 'INTERNAL_ERROR' });
  });

  it('admin lookup is by the token user id, not by anything in the request', async () => {
    const adminA = await createAuthenticatedTestUser();
    await createPlatformAdmin(adminA.id);
    const userB = await createMfaVerifiedTestUser();

    const res = await makeApp().request(ECHO_PATH, {
      method: 'POST',
      headers: {
        Authorization: bearer(userB.aal2AccessToken),
        'Content-Type': 'application/json',
        'X-User-Id': adminA.id,
      },
      body: JSON.stringify({ userId: adminA.id, platformAdmin: { userId: adminA.id } }),
    });

    expect(res.status).toBe(403);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ code: 'PLATFORM_ADMIN_REQUIRED' });
  });
});
