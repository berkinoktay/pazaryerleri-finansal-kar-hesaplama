import { isAuthRetryableFetchError } from '@supabase/supabase-js';

import { authUnavailableError } from '@/lib/api-error';

/**
 * The part of a Supabase auth client the token getters read: the browser
 * client's `auth` and the per-request server client's `auth` both fit it.
 */
export interface SessionSource {
  getSession(): Promise<{ data: { session: { access_token: string } | null }; error: unknown }>;
}

/**
 * Reads the access token the API client sends as `Authorization: Bearer <jwt>`.
 * Shared by the browser getter and the server getter so both legs classify a
 * failed session refresh the same way.
 *
 * - A retryable refresh failure (`isAuthRetryableFetchError`: a network error
 *   or a gateway status such as 502/503/504 from Supabase Auth) throws
 *   `AUTH_UNAVAILABLE`.
 *   auth-js keeps the stored session in that case, so the user is still signed
 *   in; sending the request without a token would only earn a 401 and start the
 *   sign-out flow. The throw happens inside the request middleware, so no
 *   request is sent.
 * - Otherwise the current session's token, or null when there is none.
 *
 * Known residual: for any other refresh error (a GoTrue 500, a 429, an unknown
 * error) auth-js has already removed the stored session, so there is no token
 * left to protect and the request goes out unauthenticated as before. That
 * case is not handled here.
 */
export async function readAccessToken(auth: SessionSource): Promise<string | null> {
  const { data, error } = await auth.getSession();
  if (isAuthRetryableFetchError(error)) {
    throw authUnavailableError();
  }
  return data.session?.access_token ?? null;
}
