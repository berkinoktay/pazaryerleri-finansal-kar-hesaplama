import { AuthUnknownError, isAuthRetryableFetchError } from '@supabase/supabase-js';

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
 * Deny by default: a token rejection (a 4xx other than 429, or any other error
 * without an HTTP status) or a null `data` is `{ verified: false }`, and any level other than the
 * literal `'aal2'` (null, a missing claim, an unknown value) is reported as
 * `'aal1'`.
 *
 * GoTrue not answering is not a rejection: a retryable fetch error (network
 * failure, gateway error), a 5xx, a 429 or an error response whose body is not JSON
 * (GoTrue answers every rejection in JSON) makes `readVerifiedAssurance` throw a
 * plain Error, so the request fails closed with a 500 instead of a 401 that would
 * sign the admin out. An exception the SDK rethrows (anything that is not an
 * AuthError) propagates the same way.
 */

export type SessionAssurance =
  | { verified: false }
  | { verified: true; level: 'aal1' | 'aal2'; methods: readonly string[] };

const AAL2 = 'aal2';
/** From this HTTP status on, GoTrue failed to answer rather than refused the token. */
const FIRST_SERVER_ERROR_STATUS = 500;
/** GoTrue's own rate limit: no answer about the token either. */
const TOO_MANY_REQUESTS_STATUS = 429;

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

/** The HTTP status of a numeric `status` field, or undefined when there is none. */
function httpStatusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null || !('status' in error)) return undefined;
  const { status } = error;
  return typeof status === 'number' ? status : undefined;
}

/**
 * Whether `error` means GoTrue could not answer, as opposed to GoTrue rejecting the
 * token: a retryable fetch error (auth-js returns it for a network failure, with
 * status 0, and for gateway errors), an `AuthUnknownError` (on this path auth-js
 * raises it only for an error response whose body is not JSON, which GoTrue never
 * sends for a rejection: a proxy or infrastructure page), or any numeric HTTP status
 * of 500 or more, or 429. Everything else, any other status-less error included, is
 * a rejection.
 */
export function isGoTrueUnavailable(error: unknown): boolean {
  if (isAuthRetryableFetchError(error)) return true;
  if (error instanceof AuthUnknownError) return true;
  const status = httpStatusOf(error);
  if (status === undefined) return false;
  return status >= FIRST_SERVER_ERROR_STATUS || status === TOO_MANY_REQUESTS_STATUS;
}

/**
 * Asks GoTrue for the verified assurance level and methods of `token`. Throws a
 * plain Error when GoTrue cannot answer (`isGoTrueUnavailable`), so the request
 * fails closed with a 500 instead of reading as an invalid session.
 */
export async function readVerifiedAssurance(token: string): Promise<SessionAssurance> {
  const { data, error } =
    await getSupabaseAdminClient().auth.mfa.getAuthenticatorAssuranceLevel(token);
  if (error !== null && isGoTrueUnavailable(error)) {
    // Status and error name only: never the token, nor the SDK's message.
    throw new Error(
      `GoTrue assurance check unavailable (${error.name}, status ${String(error.status)})`,
    );
  }
  if (error !== null || data === null) {
    return { verified: false };
  }
  return {
    verified: true,
    level: data.currentLevel === AAL2 ? 'aal2' : 'aal1',
    methods: amrMethodNames(data.currentAuthenticationMethods),
  };
}
