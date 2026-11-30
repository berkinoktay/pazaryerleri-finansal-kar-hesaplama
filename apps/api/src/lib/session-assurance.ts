import { getSupabaseAdminClient } from './supabase-admin-client';

/**
 * Authenticator assurance level of a Supabase session, as GoTrue reports it for
 * one exact access token.
 *
 * One call to `auth.mfa.getAuthenticatorAssuranceLevel(token)` on the service-role
 * client. With a token argument the SDK calls `getUser(token)` (GoTrue verifies the
 * signature, expiry and session) and returns an error when that fails; only then
 * does it hand back the token's `aal` and `amr` claims. So the level read here
 * always belongs to a token GoTrue accepted in the same call: a payload edited to
 * claim `aal2` breaks the signature and comes back as `{ verified: false }`.
 *
 * This module never decodes a JWT itself (docs/SECURITY.md section 6) and never
 * logs the token. `nextLevel` is ignored on purpose: it only says that a verified
 * factor exists, not that this session used it.
 *
 * Deny by default: an error or a null `data` is `{ verified: false }`, and any
 * level other than the literal `'aal2'` (null, a missing claim, an unknown value)
 * is reported as `'aal1'`. An exception the SDK rethrows (anything that is not an
 * AuthError) propagates to the caller, which fails closed with a 500.
 */

export type SessionAssurance =
  | { verified: false }
  | { verified: true; level: 'aal1' | 'aal2'; methods: readonly string[] };

const AAL2 = 'aal2';

/**
 * The method name of one `amr` entry. GoTrue emits `{ method, timestamp }`
 * objects; a custom access token hook may emit RFC 8176 strings instead.
 */
function amrMethodName(entry: unknown): string | undefined {
  if (typeof entry === 'string') return entry;
  if (typeof entry === 'object' && entry !== null && 'method' in entry) {
    const { method } = entry;
    return typeof method === 'string' ? method : undefined;
  }
  return undefined;
}

function amrMethodNames(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  const names: string[] = [];
  for (const entry of value) {
    const name = amrMethodName(entry);
    if (name !== undefined) names.push(name);
  }
  return names;
}

/** Asks GoTrue for the verified assurance level and methods of `token`. */
export async function readVerifiedAssurance(token: string): Promise<SessionAssurance> {
  const { data, error } =
    await getSupabaseAdminClient().auth.mfa.getAuthenticatorAssuranceLevel(token);
  if (error !== null || data === null) {
    return { verified: false };
  }
  return {
    verified: true,
    level: data.currentLevel === AAL2 ? 'aal2' : 'aal1',
    methods: amrMethodNames(data.currentAuthenticationMethods),
  };
}
