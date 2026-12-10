import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';

import { REQUEST_ID_HEADER } from '../lib/constants';
import { UnauthorizedError } from '../lib/errors';
import { goTrueUnavailableError, isGoTrueUnavailable } from '../lib/session-assurance';
import { getSupabaseAdminClient } from '../lib/supabase-admin-client';

/**
 * Extracts the Bearer token from the Authorization header, validates it via
 * Supabase's admin `getUser(token)` RPC, and sets `userId` + `email` on the
 * Hono context.
 *
 * Delegating to Supabase's SDK means the signing algorithm (HS256 / ES256),
 * claims (`aud`, `iss`, `exp`), and revocation all stay current with whatever
 * Supabase Auth is emitting — no custom JWT crypto here. Trade-off: one
 * network call per authenticated request. If latency ever matters, swap
 * for local JWKS verification (`jose.createRemoteJWKSet`) without changing
 * this function's signature or caller shape.
 *
 * Throws UnauthorizedError when the token is missing or GoTrue rejects it;
 * `app.onError` in createApp() maps it to a 401 ProblemDetails response.
 * Throws AuthUnavailableError when GoTrue cannot answer (`isGoTrueUnavailable`:
 * network failure, gateway error, 5xx, 429, non-JSON error body), which maps to
 * a 503 AUTH_UNAVAILABLE with `Retry-After`. Either way the request never
 * reaches the handler.
 */

/**
 * Path prefixes that bypass the global Supabase Bearer JWT auth. Each
 * entry MUST run its own per-route auth (e.g. marketplace webhook receivers
 * authenticate via store-scoped Basic Auth in
 * `verify-trendyol-webhook.middleware.ts`).
 *
 * Keep this list short and explicit — every entry weakens the global
 * default-secure posture.
 */
const PUBLIC_PATH_PREFIXES = [
  '/v1/webhooks/', // Trendyol (and future marketplace) order webhooks
];

/**
 * The Bearer token from the request's Authorization header (scheme matched
 * case-insensitively, RFC 6750 2.1). Throws UnauthorizedError when the header is
 * missing, uses another scheme, or carries no token. Parsing only: the token is
 * NOT verified here. Shared with `platformAdminMiddleware`, which re-reads the
 * same token to ask Supabase for its assurance level.
 */
export function readBearerToken(c: Context): string {
  const header = c.req.header('Authorization');
  if (header === undefined) {
    throw new UnauthorizedError('Missing Authorization header');
  }
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (match === null) {
    throw new UnauthorizedError('Authorization header must use Bearer scheme');
  }
  const token = match[1];
  if (token === undefined || token.length === 0) {
    throw new UnauthorizedError('Authorization header must use Bearer scheme');
  }
  return token;
}

export const authMiddleware = createMiddleware<{
  Variables: { userId: string; email: string | undefined };
}>(async (c, next) => {
  const path = c.req.path;
  for (const prefix of PUBLIC_PATH_PREFIXES) {
    if (path.startsWith(prefix)) {
      await next();
      return;
    }
  }

  const token = readBearerToken(c);

  const { data, error } = await getSupabaseAdminClient().auth.getUser(token);
  if (error !== null && isGoTrueUnavailable(error)) {
    throw goTrueUnavailableError(
      'getUser',
      error,
      c.res.headers.get(REQUEST_ID_HEADER) ?? undefined,
    );
  }
  if (error !== null || data.user === null) {
    throw new UnauthorizedError('Invalid or expired token');
  }
  c.set('userId', data.user.id);
  c.set('email', data.user.email);
  await next();
});
