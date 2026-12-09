import { isAuthRetryableFetchError, type User } from '@supabase/supabase-js';

import type { SessionStatus } from '@/lib/route-access';

/**
 * Classifies the proxy's `getUser()` result.
 *
 * - A user: `authenticated`.
 * - auth-js's `isAuthRetryableFetchError` (a network error or a gateway status
 *   such as 502/503/504 from Supabase Auth): `unavailable`.
 * - Everything else: `anonymous`.
 *
 * Why only the retryable class, not the API's wider `isGoTrueUnavailable`:
 * `getUser()` may run two legs, a session refresh and the `/user` call. On the
 * `/user` leg the stored session survives a GoTrue 500 or 429, but on the
 * refresh leg auth-js has already removed it for those errors, and the proxy
 * cannot tell the two legs apart. Calling a refresh-leg 500 `unavailable`
 * would let a request that no longer carries a session cookie through to a
 * page whose API call then answers 401. The narrow test is the safe one for
 * both legs; anything not positively classified stays `anonymous`.
 */
export function sessionStatusOf(user: User | null, error: unknown): SessionStatus {
  if (user !== null) {
    return 'authenticated';
  }
  if (isAuthRetryableFetchError(error)) {
    return 'unavailable';
  }
  return 'anonymous';
}
