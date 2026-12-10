import createIntlMiddleware from 'next-intl/middleware';
import { NextResponse, type NextRequest } from 'next/server';

import { routing } from './i18n/routing';
import { decideRouteAccessForPaths, routedPathnames } from './lib/route-access';
import { updateSession } from './lib/supabase/middleware';

const intl = createIntlMiddleware(routing);

/**
 * Pull the explicit locale prefix from a pathname, or `null` when the
 * URL is unprefixed. We need this on the redirect path so that an
 * explicit `/tr/...` or `/en/...` choice survives a server redirect to
 * `/login` or `/dashboard`. Without it, next-intl re-negotiates the
 * locale on the redirected request from the browser's `Accept-Language`
 * header — which silently flips an explicit `/tr/dashboard` request
 * onto `/en/login` for any user whose browser is set to English.
 */
function extractLocale(pathname: string): (typeof routing.locales)[number] | null {
  const first = pathname.split('/').filter(Boolean)[0] as
    | (typeof routing.locales)[number]
    | undefined;
  return first !== undefined && routing.locales.includes(first) ? first : null;
}

function withLocale(target: string, pathname: string): string {
  const locale = extractLocale(pathname);
  return locale !== null ? `/${locale}${target}` : target;
}

/**
 * Copies the session cookies `updateSession()` wrote (a refreshed token pair,
 * or the removal of a dead session) onto the response the proxy returns. Every
 * response needs them, redirects included: a browser left with a refresh token
 * GoTrue already rotated is signed out once the reuse window has passed.
 */
function withSessionCookies(response: NextResponse, sessionResponse: NextResponse): NextResponse {
  for (const cookie of sessionResponse.cookies.getAll()) {
    response.cookies.set(cookie);
  }
  return response;
}

export default async function proxy(request: NextRequest) {
  const { response: sessionResponse, status } = await updateSession(request);

  // next-intl runs before the decision because its rewrite target is the page
  // actually served: it decodes and sanitizes the path, so a request path that
  // matches no route can still be rewritten to a protected page. The decision
  // covers both paths; a redirect below discards this response (not the
  // session cookies).
  const intlResponse = intl(request);

  // The route lists, the path forms and the access rules live in
  // `lib/route-access.ts`; every routed path is matched in every decoded form.
  const decision = decideRouteAccessForPaths(
    routedPathnames(request.nextUrl.pathname, intlResponse),
    routing.locales,
    status,
  );
  switch (decision) {
    case 'redirect-login': {
      const redirectUrl = request.nextUrl.clone();
      redirectUrl.pathname = withLocale('/login', request.nextUrl.pathname);
      // The page's own query travels inside `redirect` (sign-in validates it
      // with safeRedirectPath), not as parameters of /login.
      redirectUrl.search = '';
      redirectUrl.searchParams.set(
        'redirect',
        `${request.nextUrl.pathname}${request.nextUrl.search}`,
      );
      return withSessionCookies(NextResponse.redirect(redirectUrl), sessionResponse);
    }
    case 'redirect-dashboard': {
      const redirectUrl = request.nextUrl.clone();
      redirectUrl.pathname = withLocale('/dashboard', request.nextUrl.pathname);
      redirectUrl.search = '';
      return withSessionCookies(NextResponse.redirect(redirectUrl), sessionResponse);
    }
    case 'continue':
      break;
    default: {
      const _exhaustive: never = decision;
      throw new Error(`Unhandled route decision: ${_exhaustive}`);
    }
  }

  // Hand back next-intl's locale-routing response, with the session cookies.
  return withSessionCookies(intlResponse, sessionResponse);
}

export const config = {
  // Excludes `/auth/callback` from the middleware — it lives outside the
  // `[locale]` group and next-intl's locale rewrite would send
  // /auth/callback → /tr/auth/callback → 404 (no page at that path).
  // The Route Handler at app/auth/callback/route.ts must receive the
  // request untouched to run exchangeCodeForSession.
  matcher: '/((?!api|trpc|_next|_vercel|auth/callback|.*\\..*).*)',
};
