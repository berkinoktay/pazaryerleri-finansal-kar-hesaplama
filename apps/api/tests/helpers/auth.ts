import { randomUUID } from 'node:crypto';

import { prisma } from '@pazarsync/db';
import { createClient, type AuthError, type SupabaseClient } from '@supabase/supabase-js';

import { getSupabaseAdminClient } from '@/lib/supabase-admin-client';

import { nextPoolIndex } from './auth-pool-cursor';
import { generateTotpCode } from './totp';

const TEST_PASSWORD = 'integration-test-password';
// The one profile field a reused user must keep pinned to the TEST convention
// (the schema default for `full_name` is NULL, but mint sets 'Test User', so a
// reused profile has to match). Every OTHER column is restored to its schema
// default by delete+recreate — see resetPooledProfile.
const DEFAULT_TEST_FULL_NAME = 'Test User';

let cachedAnonClient: SupabaseClient | undefined;

/** A new publishable-key client with its own in-memory session. */
function createAnonClient(): SupabaseClient {
  const url = process.env['SUPABASE_URL'];
  const publishable = process.env['NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY'];
  if (
    url === undefined ||
    url.length === 0 ||
    publishable === undefined ||
    publishable.length === 0
  ) {
    throw new Error(
      'SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY must be set for createAuthenticatedTestUser.',
    );
  }
  return createClient(url, publishable, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function anonClient(): SupabaseClient {
  cachedAnonClient ??= createAnonClient();
  return cachedAnonClient;
}

export interface AuthenticatedTestUser {
  id: string;
  email: string;
  accessToken: string;
}

/**
 * Truncate-bounded pool of reusable authenticated test users. Minting a user is
 * the suite's #2 setup cost: two GoTrue round-trips (admin.createUser +
 * signInWithPassword, ~180ms) per call, ~25% of the integration suite. The pool
 * amortises that — `auth.users` rows survive `truncateAll` (it only wipes
 * tenant tables), so a user minted once stays a valid login for the whole
 * vitest run and can be handed back to a later test.
 *
 * The cursor into this pool lives in the sibling `./auth-pool-cursor` module
 * (imported as `nextPoolIndex`), kept import-free so `db.ts` can rewind it from
 * `truncateAll` without dragging this file's `@/` alias into non-api consumers
 * — see that module's header for the full rationale.
 *
 * This module-level pool staying correct relies on vitest's default
 * `isolate: true`: each test file runs in its own module registry, so the pool
 * (and its cursor) is fresh per file and never outlives a single file's run.
 * Flipping `isolate: false` would share one pool across files and silently
 * break both the per-run token-age guarantee (a token could outlive its 1h TTL
 * across many files) and the pool-growth bound — do not change it.
 */
const pool: AuthenticatedTestUser[] = [];

/**
 * Mint a brand-new Supabase Auth user + matching `user_profiles` row and sign
 * in to obtain a real access token (a genuine Supabase-issued JWT, so auth
 * middleware runs the same verification path as production). This is the slow
 * path behind `createAuthenticatedTestUser`'s pool.
 */
async function mintAuthenticatedTestUser(overrides: {
  email?: string;
  fullName?: string;
}): Promise<AuthenticatedTestUser> {
  const email = overrides.email ?? `test-${randomUUID()}@test.local`;
  const admin = getSupabaseAdminClient();
  const anon = anonClient();

  const { data: createData, error: createErr } = await admin.auth.admin.createUser({
    email,
    password: TEST_PASSWORD,
    email_confirm: true,
  });
  if (createErr !== null || createData.user === null) {
    throw new Error(`admin.createUser failed: ${createErr?.message ?? 'no user returned'}`);
  }
  const userId = createData.user.id;

  const { data: signInData, error: signInErr } = await anon.auth.signInWithPassword({
    email,
    password: TEST_PASSWORD,
  });
  if (signInErr !== null || signInData.session === null) {
    throw new Error(`signInWithPassword failed: ${signInErr?.message ?? 'no session returned'}`);
  }

  await prisma.userProfile.upsert({
    where: { id: userId },
    update: { email, fullName: overrides.fullName ?? DEFAULT_TEST_FULL_NAME },
    create: { id: userId, email, fullName: overrides.fullName ?? DEFAULT_TEST_FULL_NAME },
  });

  return {
    id: userId,
    email,
    accessToken: signInData.session.access_token,
  };
}

/**
 * Reset a reused pooled user's `user_profiles` row to the exact state a freshly
 * minted user would have. `truncateAll` deliberately leaves `user_profiles`
 * alone (so pooled logins survive), which means ANY column a prior test wrote —
 * `preferences` via /me/preferences, `timezone` / `preferred_language` via the
 * RLS test — would otherwise leak into the next reuse.
 *
 * Mechanism is delete-then-recreate, NOT a column-by-column upsert, ON PURPOSE:
 * recreating the row makes Postgres reapply the schema DEFAULT for every column
 * we don't name, so a new mutable column added to `UserProfile` tomorrow can't
 * silently start leaking — it comes back clean automatically. Only `fullName`
 * is set explicitly, because 'Test User' is a test convention, not the schema
 * default (which is NULL). `deleteMany` (not `delete`) is a safe no-op if a
 * CASCADE already removed the row. Safe to delete: `truncateAll` (beforeEach)
 * has already wiped `organization_members`, and the pooled user has no
 * membership yet at the moment it is handed out, so nothing FKs to the row.
 */
async function resetPooledProfile(user: AuthenticatedTestUser): Promise<void> {
  await prisma.userProfile.deleteMany({ where: { id: user.id } });
  await prisma.userProfile.create({
    data: { id: user.id, email: user.email, fullName: DEFAULT_TEST_FULL_NAME },
  });
}

/**
 * Return a real authenticated test user (id + email + genuine access token).
 *
 * **Pool semantics** (the default, no-overrides path):
 *   - Consecutive calls WITHIN a single test return DIFFERENT users — the
 *     cursor advances on each call — so multi-tenancy isolation tests that mint
 *     two users to prove they can't see each other's data stay correct.
 *   - ACROSS tests the SAME users are reused: `truncateAll` rewinds the cursor
 *     (via `resetAuthUserPoolCursor`) but never touches `auth.users`, so a token
 *     minted in test 1 is still valid in test 2 (Supabase JWTs live 1h; the
 *     whole suite runs in ~7 min, so a pooled token never expires mid-run). Any
 *     tenant state a reused user accumulated lives in tenant tables that
 *     `truncateAll` wipes, so each test still sees a clean slate.
 *   - The `user_profiles` row is reset to a full clean baseline on EVERY reuse
 *     (see `resetPooledProfile`): `truncateAll` does NOT wipe `user_profiles`,
 *     so any column a prior test mutated (`preferences` via /me/preferences,
 *     `timezone` / `preferred_language` via the RLS test) would otherwise leak
 *     into the next test that reuses the same physical user — under concurrent
 *     mint the pool order isn't fixed, so a patched user can resurface as a
 *     different test's "untouched" user. The reset (a delete+create, two
 *     statements) replaces the two GoTrue round-trips (~180ms) for the ~90% of
 *     calls served from the pool.
 *
 * **Opt-out**: passing `overrides.email` OR `overrides.fullName` bypasses the
 * pool and mints a throwaway user with that identity — a test asserting on a
 * specific email/full name must not have it reused (or observed) by a later
 * test, and gets the original fresh-user behaviour verbatim.
 */
export async function createAuthenticatedTestUser(
  overrides: { email?: string; fullName?: string } = {},
): Promise<AuthenticatedTestUser> {
  // Custom-identity callers never touch the pool — see JSDoc "Opt-out".
  if (overrides.email !== undefined || overrides.fullName !== undefined) {
    return mintAuthenticatedTestUser(overrides);
  }

  // Reserve the next slot (advances the shared cursor). Reuse a pooled user
  // while the reserved index points inside the pool; the profile row is reset
  // to a clean baseline and the token is handed back as-is.
  const index = nextPoolIndex();
  const pooled = index < pool.length ? pool[index] : undefined;
  if (pooled !== undefined) {
    await resetPooledProfile(pooled);
    return pooled;
  }

  // Pool exhausted for this test — mint a fresh user and remember it (the
  // cursor already advanced via nextPoolIndex).
  const user = await mintAuthenticatedTestUser(overrides);
  pool.push(user);
  return user;
}

export interface MfaVerifiedTestUser {
  id: string;
  email: string;
  /** Password sign-in followed by a verified TOTP challenge: an AAL2 session. */
  aal2AccessToken: string;
  /**
   * A second password sign-in AFTER the factor was verified, with no TOTP step:
   * the AAL1 session of a user who has a verified factor ("skipped the second
   * step"). Not the pre-enrollment token.
   */
  passwordOnlyAccessToken: string;
}

const TOTP_DISABLED_HINT =
  'TOTP is disabled in the running local Supabase; the owner must restart it after the config.toml change ' +
  'with `supabase stop && supabase start` (a container or Docker restart keeps the old auth env)';

/** GoTrue error codes that mean the running stack has TOTP switched off. */
const TOTP_DISABLED_CODES: ReadonlySet<string> = new Set([
  'mfa_totp_enroll_not_enabled',
  'mfa_totp_verify_not_enabled',
]);

/** GoTrue's code for a wrong (or just expired) TOTP code. */
const TOTP_CODE_REJECTED = 'mfa_verification_failed';

/**
 * An Error for a failed GoTrue MFA step. Carries the GoTrue code and status so a
 * rate limit (429) or a disabled factor type is recognisable; never the TOTP
 * secret, a code or a token.
 */
function mfaStepError(step: string, error: AuthError): Error {
  const code = error.code ?? 'no code';
  if (TOTP_DISABLED_CODES.has(code)) {
    return new Error(`${step} failed (${code}): ${TOTP_DISABLED_HINT}`);
  }
  return new Error(`${step} failed (${code}, HTTP ${String(error.status)}): ${error.message}`);
}

/** Password sign-in on a FRESH client, so its in-memory session belongs to this user only. */
async function signInOnFreshClient(
  email: string,
): Promise<{ client: SupabaseClient; accessToken: string }> {
  const client = createAnonClient();
  const { data, error } = await client.auth.signInWithPassword({ email, password: TEST_PASSWORD });
  if (error !== null || data.session === null) {
    throw new Error(`signInWithPassword failed: ${error?.message ?? 'no session returned'}`);
  }
  return { client, accessToken: data.session.access_token };
}

/**
 * Challenges and verifies the factor with a code computed from its secret and
 * returns the new AAL2 access token. A code generated just before a 30 s step
 * boundary can be rejected, so a rejected code is retried once with a fresh one.
 */
async function verifyTotpFactor(
  client: SupabaseClient,
  factorId: string,
  secret: string,
): Promise<string> {
  const first = await client.auth.mfa.challengeAndVerify({
    factorId,
    code: generateTotpCode(secret),
  });
  if (first.error === null) return first.data.access_token;
  if (first.error.code !== TOTP_CODE_REJECTED) {
    throw mfaStepError('mfa.challengeAndVerify', first.error);
  }

  const retry = await client.auth.mfa.challengeAndVerify({
    factorId,
    code: generateTotpCode(secret),
  });
  if (retry.error !== null) throw mfaStepError('mfa.challengeAndVerify (retry)', retry.error);
  return retry.data.access_token;
}

async function mintMfaVerifiedTestUser(): Promise<MfaVerifiedTestUser> {
  // A freshly minted user, never a pooled one: a factor must never land on a
  // user that a later test receives as a plain password-only user.
  const user = await mintAuthenticatedTestUser({});

  const enrolling = await signInOnFreshClient(user.email);
  const enrolled = await enrolling.client.auth.mfa.enroll({ factorType: 'totp' });
  if (enrolled.error !== null) throw mfaStepError('mfa.enroll', enrolled.error);

  const aal2AccessToken = await verifyTotpFactor(
    enrolling.client,
    enrolled.data.id,
    enrolled.data.totp.secret,
  );

  // Signed in again AFTER the factor is verified: an AAL1 session of a user who
  // could step up but did not.
  const passwordOnly = await signInOnFreshClient(user.email);

  return {
    id: user.id,
    email: user.email,
    aal2AccessToken,
    passwordOnlyAccessToken: passwordOnly.accessToken,
  };
}

/**
 * One cached MFA user per test file (module scope; vitest's `isolate: true`
 * gives each file a fresh module registry, see the pool JSDoc above).
 */
let mfaUserPromise: Promise<MfaVerifiedTestUser> | undefined;

/**
 * Return a real GoTrue user with a verified TOTP factor and two genuine access
 * tokens: an AAL2 one (password + TOTP) and a password-only AAL1 one opened after
 * the factor was verified. Enroll, challenge and verify run through the real
 * local GoTrue, with codes from `generateTotpCode`.
 *
 * The user is minted once per test file and reused: GoTrue rate-limits MFA enroll
 * and challenge per IP, and that limit is not exposed in `supabase/config.toml`.
 * A failed mint stays cached too, so one file does not retry into the limit.
 *
 * The email ends in `@test.local`, so the integration teardown purges the user
 * (and its factor, by cascade) from the dev database.
 *
 * Throws an Error naming the fix when the running Supabase has TOTP disabled, so
 * a skipped restart after the config.toml change is never taken for a code bug.
 */
export async function createMfaVerifiedTestUser(): Promise<MfaVerifiedTestUser> {
  mfaUserPromise ??= mintMfaVerifiedTestUser();
  return mfaUserPromise;
}

/**
 * Convenience — construct a Bearer Authorization header value.
 */
export function bearer(token: string): string {
  return `Bearer ${token}`;
}
