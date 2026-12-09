import { createServerClient } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';

import type { SessionStatus } from '@/lib/route-access';

import { sessionStatusOf } from './session-status';

/**
 * Refreshes the Supabase session cookie on every request and returns the
 * session status (`authenticated`, `anonymous` or `unavailable`, see
 * `sessionStatusOf`) so the caller can make redirect decisions.
 *
 * It returns no user on purpose: the proxy only routes, and nothing
 * downstream may take its identity from the proxy. The API verifies the
 * token on every request.
 *
 * Calling `supabase.auth.getUser()` here is load-bearing: it forces
 * Supabase to rotate the access/refresh tokens when they're near
 * expiry and write the new cookies onto `response`. Skipping this
 * step leaves the browser holding stale tokens until they fail.
 *
 * An `unavailable` check logs one warn line with the error name and the
 * upstream status only; never the token, a cookie value or the SDK message.
 */
export async function updateSession(
  request: NextRequest,
): Promise<{ response: NextResponse; status: SessionStatus }> {
  const response = NextResponse.next({ request });

  const url = process.env['NEXT_PUBLIC_SUPABASE_URL'];
  const publishableKey = process.env['NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY'];
  if (url === undefined || url.length === 0 || publishableKey === undefined) {
    throw new Error(
      'NEXT_PUBLIC_SUPABASE_URL and NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY are required',
    );
  }

  const supabase = createServerClient(url, publishableKey, {
    cookies: {
      getAll: () => request.cookies.getAll(),
      setAll: (cookiesToSet) => {
        for (const { name, value, options } of cookiesToSet) {
          request.cookies.set(name, value);
          response.cookies.set(name, value, options);
        }
      },
    },
  });

  const { data, error } = await supabase.auth.getUser();
  const status = sessionStatusOf(data.user, error);

  if (status === 'unavailable' && error !== null) {
    console.warn('[proxy] session check unavailable', {
      errorName: error.name,
      upstreamStatus: error.status,
    });
  }

  return { response, status };
}
