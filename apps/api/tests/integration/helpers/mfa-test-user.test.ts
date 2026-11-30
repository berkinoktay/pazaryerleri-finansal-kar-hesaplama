import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getSupabaseAdminClient } from '@/lib/supabase-admin-client';
import { createAuthenticatedTestUser, createMfaVerifiedTestUser } from '../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../helpers/db';

// Runs against the real local GoTrue with TOTP enabled (supabase/config.toml,
// [auth.mfa.totp]). The helper caches one MFA user per file, because GoTrue
// rate-limits MFA enroll and challenge per IP.
describe('createMfaVerifiedTestUser', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('returns a password-only (AAL1) and an AAL2 token for the same user', async () => {
    const mfaUser = await createMfaVerifiedTestUser();
    const admin = getSupabaseAdminClient();

    const passwordOnly = await admin.auth.mfa.getAuthenticatorAssuranceLevel(
      mfaUser.passwordOnlyAccessToken,
    );
    expect(passwordOnly.error).toBeNull();
    expect(passwordOnly.data?.currentLevel).toBe('aal1');
    // The password-only session was opened after the factor was verified:
    // GoTrue reports that this session could step up, yet it has not.
    expect(passwordOnly.data?.nextLevel).toBe('aal2');

    const aal2 = await admin.auth.mfa.getAuthenticatorAssuranceLevel(mfaUser.aal2AccessToken);
    expect(aal2.error).toBeNull();
    expect(aal2.data?.currentLevel).toBe('aal2');
    expect(aal2.data?.currentAuthenticationMethods).toEqual(
      expect.arrayContaining([expect.objectContaining({ method: 'totp' })]),
    );

    const passwordOnlyUser = await admin.auth.getUser(mfaUser.passwordOnlyAccessToken);
    const aal2User = await admin.auth.getUser(mfaUser.aal2AccessToken);
    expect(passwordOnlyUser.data.user?.id).toBe(mfaUser.id);
    expect(aal2User.data.user?.id).toBe(mfaUser.id);
    expect(aal2User.data.user?.email).toBe(mfaUser.email);
  });

  it('reuses the same MFA user within one test file', async () => {
    const first = await createMfaVerifiedTestUser();
    const second = await createMfaVerifiedTestUser();
    expect(second).toBe(first);
  });

  it('does not touch the pooled users', async () => {
    const mfaUser = await createMfaVerifiedTestUser();
    const pooled = await createAuthenticatedTestUser();
    expect(pooled.id).not.toBe(mfaUser.id);

    const { data, error } = await getSupabaseAdminClient().auth.admin.mfa.listFactors({
      userId: pooled.id,
    });
    expect(error).toBeNull();
    expect(data?.factors).toEqual([]);
  });
});
