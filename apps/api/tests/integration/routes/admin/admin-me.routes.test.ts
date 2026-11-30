import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '@/app';
import { ADMIN_ACCESS_DETAILS } from '@/lib/errors';
import { revokePlatformAdmin } from '@/services/platform-admin.service';
import {
  bearer,
  createAuthenticatedTestUser,
  createMfaVerifiedTestUser,
} from '../../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../../helpers/db';
import { createPlatformAdmin } from '../../../helpers/factories';

const ADMIN_ME_PATH = '/v1/admin/me';
const PROBLEM_TYPE_BASE = 'https://api.pazarsync.com/errors';

// The 200 cases create the admin row with the factory, not grantPlatformAdmin: the
// MFA user is a real GoTrue user in the dev database, so the worker clone has no
// auth.users or auth.mfa_factors row for it. The grant rules are pinned in
// tests/integration/services/platform-admin.service.test.ts.
describe('GET /v1/admin/me', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('401 without a token', async () => {
    const res = await app.request(ADMIN_ME_PATH);

    expect(res.status).toBe(401);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('403 PLATFORM_ADMIN_REQUIRED for a signed-in non-admin', async () => {
    const user = await createAuthenticatedTestUser();

    const res = await app.request(ADMIN_ME_PATH, {
      headers: { Authorization: bearer(user.accessToken) },
    });

    expect(res.status).toBe(403);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      status: 403,
      code: 'PLATFORM_ADMIN_REQUIRED',
      type: `${PROBLEM_TYPE_BASE}/platform-admin-required`,
      detail: ADMIN_ACCESS_DETAILS.PLATFORM_ADMIN_REQUIRED,
    });
    expect(body).not.toHaveProperty('userId');
    expect(body).not.toHaveProperty('grantedAt');
    expect(JSON.stringify(body)).not.toContain(user.email);
  });

  it('403 MFA_REQUIRED for an admin on an AAL1 session', async () => {
    // Password-only sign-in of an admin who HAS a verified factor but skipped it.
    const mfaUser = await createMfaVerifiedTestUser();
    await createPlatformAdmin(mfaUser.id);

    const res = await app.request(ADMIN_ME_PATH, {
      headers: { Authorization: bearer(mfaUser.passwordOnlyAccessToken) },
    });

    expect(res.status).toBe(403);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      status: 403,
      code: 'MFA_REQUIRED',
      type: `${PROBLEM_TYPE_BASE}/mfa-required`,
      detail: ADMIN_ACCESS_DETAILS.MFA_REQUIRED,
    });
    expect(body).not.toHaveProperty('userId');
    expect(body).not.toHaveProperty('grantedAt');
  });

  it('200 for an admin on an AAL2 session', async () => {
    const mfaUser = await createMfaVerifiedTestUser();
    const row = await createPlatformAdmin(mfaUser.id);

    const res = await app.request(ADMIN_ME_PATH, {
      headers: { Authorization: bearer(mfaUser.aal2AccessToken) },
    });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    // Exact shape: no email, no grantedBy, no admin list.
    expect(body).toEqual({
      userId: mfaUser.id,
      grantedAt: row.createdAt.toISOString(),
      assuranceLevel: 'aal2',
    });
  });

  it('revoked admin with a live AAL2 token gets 403 on the next request', async () => {
    const mfaUser = await createMfaVerifiedTestUser();
    await createPlatformAdmin(mfaUser.id);
    const headers = { Authorization: bearer(mfaUser.aal2AccessToken) };

    const before = await app.request(ADMIN_ME_PATH, { headers });
    expect(before.status).toBe(200);

    // Through the service by user id: the GoTrue user has no auth.users row in this
    // clone, so this only works because revoke by id reads platform_admins alone.
    const change = await revokePlatformAdmin(
      { target: { userId: mfaUser.id }, reason: 'revoke test', operator: 'test-operator' },
      { apply: true },
    );
    expect(change).toMatchObject({ kind: 'revoke', outcome: 'removed', applied: true });

    const after = await app.request(ADMIN_ME_PATH, { headers });
    expect(after.status).toBe(403);
    const body: unknown = await after.json();
    expect(body).toMatchObject({ code: 'PLATFORM_ADMIN_REQUIRED' });
  });

  it('the response carries X-Request-Id and the 403 body carries meta.requestId', async () => {
    const user = await createAuthenticatedTestUser();

    const res = await app.request(ADMIN_ME_PATH, {
      headers: { Authorization: bearer(user.accessToken) },
    });

    expect(res.status).toBe(403);
    const requestId = res.headers.get('X-Request-Id');
    expect(requestId).toBeTruthy();
    const body: unknown = await res.json();
    expect(body).toMatchObject({ meta: { requestId } });
  });
});
