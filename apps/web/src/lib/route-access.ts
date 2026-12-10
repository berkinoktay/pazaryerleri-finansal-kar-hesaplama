/**
 * Route access rules for `proxy.ts`. Pure: no Next or next-intl imports, so the
 * whole decision matrix is unit-tested without mocking a request.
 *
 * The proxy is a routing layer, not an enforcement layer. It never establishes
 * identity and hands no user onward; the API verifies the token on every
 * request (docs/SECURITY.md section 6).
 */

/**
 * Outcome of the proxy's session check.
 *
 * - `authenticated`: Supabase Auth returned a user.
 * - `anonymous`: no session, a rejected token, or any error that is not
 *   positively classified as retryable.
 * - `unavailable`: Supabase Auth could not be reached (auth-js
 *   `AuthRetryableFetchError`), so the check could not decide.
 */
export type SessionStatus = 'authenticated' | 'anonymous' | 'unavailable';

// Protected routes whose pages read user-specific data only through the API:
// every `(dashboard)` route folder and `/onboarding`. When the session check is
// unavailable these abstain and let the API decide.
//
// The invariant: every page under these prefixes reads user-specific data only
// through the API, which verifies the token on every request. The layout does
// not gate the page (layout and page render in parallel, and a client
// navigation does not re-render the layout). A new page under one of these
// prefixes must read user-specific data only through the API, or its prefix
// must move to SELF_RENDERED_PROTECTED_ROUTES. A new `(dashboard)` route folder
// belongs here; `tests/unit/lib/route-access.test.ts` fails until it is listed.
export const API_GATED_ROUTES = [
  '/dashboard',
  '/onboarding',
  '/live-performance',
  '/returns',
  '/campaigns',
  '/costs',
  '/expenses',
  '/notifications',
  '/orders',
  '/products',
  '/profitability',
  '/reconciliation',
  '/settings',
  '/tools',
  '/whats-new',
] as const;

// Protected routes that render without an API call, so nothing behind the
// proxy would refuse a forged session. They fail closed: an unavailable
// session check redirects to /login exactly like an anonymous one.
//
// `/design` — the design system showcase. Auth-gated so end users can't
// browse it via /tr/design or /en/design; it lives in the (showcase)
// route group but the group itself doesn't gate access (route groups
// are organizational, not authorization). Adding the path here makes
// the gate explicit and uniform with /dashboard.
export const SELF_RENDERED_PROTECTED_ROUTES = ['/auth/verified', '/design'] as const;

// Routes that DO require an authenticated session.
export const PROTECTED_ROUTES = [...API_GATED_ROUTES, ...SELF_RENDERED_PROTECTED_ROUTES] as const;

// Routes where an already-authenticated user should bounce back to
// the dashboard (guests only).
export const GUEST_ONLY_ROUTES = [
  '/login',
  '/register',
  '/check-email',
  '/forgot-password',
  // `/reset-password` is NOT guest-only: the user hits it from the
  // recovery email link with an active recovery session (technically
  // authenticated). The form itself handles the "no recovery session"
  // fallback.
] as const;

/** True when `path` is a listed prefix or one of its sub-paths. */
export function isInRouteGroup(path: string, group: readonly string[]): boolean {
  return group.some((p) => path === p || path.startsWith(p + '/'));
}

export type RouteDecision = 'redirect-login' | 'redirect-dashboard' | 'continue';

/**
 * Decides what the proxy does with a locale-stripped path.
 *
 * Protected paths:
 * - `authenticated` continues; `anonymous` redirects to /login.
 * - `unavailable` continues only on API_GATED_ROUTES and redirects to /login
 *   everywhere else (deny by default: a protected path abstains only when it
 *   is positively listed as API-gated).
 *
 * Why abstaining is safe on the API-gated set: `unavailable` can be forced by
 * the client. A forged session cookie whose access token holds a byte that is
 * invalid in an HTTP header, and whose `expires_at` lies in the future, passes
 * auth-js's key-presence session check, is not refreshed, and makes `fetch`
 * throw on the `Authorization` header, which auth-js reports as a retryable
 * fetch error. So abstaining has to be safe for a visitor with no account at
 * all, not only during a real outage. It is, because every page in the set
 * reads user-specific data only through the API, which verifies the token on
 * every request and refuses the forged one. The layout does not gate the page
 * (layout and page render in parallel, and a client navigation does not
 * re-render the layout), so this holds per page, not per layout. Abstaining
 * establishes no identity. The self-rendered protected pages make no API call,
 * so they fail closed; the cost is that during a real outage a signed-in visit
 * to one of them lands on /login.
 *
 * Only the retryable class is `unavailable`: a GoTrue 500 or 429, a missing
 * session, a bad JWT and any unknown error stay `anonymous`.
 *
 * Guest-only paths send an `authenticated` request to /dashboard; an
 * `unavailable` one renders the page (no bounce to /dashboard).
 */
export function decideRouteAccess(cleanPath: string, status: SessionStatus): RouteDecision {
  if (isInRouteGroup(cleanPath, PROTECTED_ROUTES)) {
    switch (status) {
      case 'authenticated':
        return 'continue';
      case 'anonymous':
        return 'redirect-login';
      case 'unavailable':
        return isInRouteGroup(cleanPath, API_GATED_ROUTES) ? 'continue' : 'redirect-login';
      default: {
        const _exhaustive: never = status;
        throw new Error(`Unhandled session status: ${_exhaustive}`);
      }
    }
  }

  if (isInRouteGroup(cleanPath, GUEST_ONLY_ROUTES) && status === 'authenticated') {
    return 'redirect-dashboard';
  }

  return 'continue';
}

/** Percent-decodes a path, or returns null when its encoding is invalid. */
function decodePath(rawPathname: string): string | null {
  try {
    return decodeURIComponent(rawPathname);
  } catch (error) {
    if (error instanceof URIError) return null;
    throw error;
  }
}

/**
 * Resolves '.' and '..' segments and drops empty ones. A '..' at the root
 * stays at the root: popping an empty stack is a no-op.
 */
function resolveDotSegments(segments: readonly string[]): string[] {
  const resolved: string[] = [];
  for (const segment of segments) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') {
      resolved.pop();
      continue;
    }
    resolved.push(segment);
  }
  return resolved;
}

/** Drops empty segments and a leading locale segment, then joins the rest. */
function toCleanPath(segments: readonly string[], locales: readonly string[]): string {
  const nonEmpty = segments.filter((segment) => segment !== '');
  const first = nonEmpty[0];
  const rest = first !== undefined && locales.includes(first) ? nonEmpty.slice(1) : nonEmpty;
  return '/' + rest.join('/');
}

// A path still changing after this many decode passes is refused (fails
// closed); real paths need at most one pass.
const MAX_DECODE_PASSES = 3;

// A C0 control character, a space or DEL. Real app paths never contain one
// once decoded: ids are UUIDs or numbers, and Turkish letters lie above U+007F.
// The locale router strips some of them (TAB, LF, CR) and the URL parser trims
// others at the end of a path, so a path holding one can be served from a
// different, protected page; such a path is refused (fails closed).
const CONTROL_OR_SPACE = /[\u0000-\u0020\u007F]/;

/**
 * The path as received followed by each repeated percent-decoding of it,
 * until decoding no longer changes it. Null when a pass hits invalid
 * percent-encoding, or when the path still changes after
 * MAX_DECODE_PASSES passes.
 */
function decodedForms(rawPathname: string): string[] | null {
  const forms = [rawPathname];
  let current = rawPathname;
  for (let pass = 0; pass < MAX_DECODE_PASSES; pass += 1) {
    const next = decodePath(current);
    if (next === null) return null;
    if (next === current) return forms;
    forms.push(next);
    current = next;
  }
  return decodePath(current) === current ? forms : null;
}

/**
 * The forms of a request path the router may serve, for route matching:
 * as received and after each repeated percent-decoding
 * (decodeURIComponent, stricter than next-intl's decodeURI so an encoded
 * slash counts too; repeated up to MAX_DECODE_PASSES times so a
 * double-encoded path cannot reach a page through a later decode), each
 * both as is and with '.' and '..' segments resolved. Each form drops empty
 * segments and a leading locale segment and is returned as
 * '/' + segments.join('/'). Returns null (the caller fails closed) when the
 * path is not valid percent-encoding (URIError), when it still changes after
 * MAX_DECODE_PASSES passes, or when any decoded form holds a control
 * character or a space (CONTROL_OR_SPACE).
 */
export function routePathCandidates(
  rawPathname: string,
  locales: readonly string[],
): readonly string[] | null {
  const decoded = decodedForms(rawPathname);
  if (decoded === null) return null;
  if (decoded.some((form) => CONTROL_OR_SPACE.test(form))) return null;

  const forms = decoded.flatMap((form) => {
    const segments = form.split('/');
    return [toCleanPath(segments, locales), toCleanPath(resolveDotSegments(segments), locales)];
  });
  return [...new Set(forms)];
}

// Higher is stricter. A request takes the strictest decision of its forms.
const DECISION_STRICTNESS: Record<RouteDecision, number> = {
  continue: 0,
  'redirect-dashboard': 1,
  'redirect-login': 2,
};

/** The strictest of `decisions` by DECISION_STRICTNESS ('continue' for none). */
function strictestDecision(decisions: readonly RouteDecision[]): RouteDecision {
  let strictest: RouteDecision = 'continue';
  for (const decision of decisions) {
    if (DECISION_STRICTNESS[decision] > DECISION_STRICTNESS[strictest]) {
      strictest = decision;
    }
  }
  return strictest;
}

/**
 * Decision for a path that cannot be matched: 'continue' only for an
 * authenticated session, otherwise 'redirect-login'.
 */
function failClosedDecision(status: SessionStatus): RouteDecision {
  return status === 'authenticated' ? 'continue' : 'redirect-login';
}

/**
 * Route decision for a raw request path. Each candidate form is decided
 * with decideRouteAccess and the strictest decision wins
 * ('redirect-login' > 'redirect-dashboard' > 'continue'), so adding a
 * form can only make the decision stricter. A path routePathCandidates
 * refuses (undecodable, still changing after MAX_DECODE_PASSES, or holding
 * a decoded control character or space) fails closed: 'continue' only for
 * an authenticated session, otherwise 'redirect-login'. The proxy also
 * decides on the path the locale router rewrites the request to, through
 * decideRouteAccessForPaths.
 */
export function decideRouteAccessForRequest(
  rawPathname: string,
  locales: readonly string[],
  status: SessionStatus,
): RouteDecision {
  const candidates = routePathCandidates(rawPathname, locales);
  if (candidates === null) return failClosedDecision(status);

  return strictestDecision(candidates.map((candidate) => decideRouteAccess(candidate, status)));
}

/** Header Next.js sets on a rewrite response: the internal URL the request is served from. */
const REWRITE_HEADER = 'x-middleware-rewrite';

/**
 * The paths a request is routed by: the path as received and, when the
 * locale router rewrote the request, the pathname of the rewrite target.
 * Null when the rewrite target cannot be parsed (the caller fails closed).
 */
export function routedPathnames(
  requestPathname: string,
  routingResponse: { readonly headers: Headers },
): readonly string[] | null {
  const rewriteTarget = routingResponse.headers.get(REWRITE_HEADER);
  if (rewriteTarget === null) return [requestPathname];
  if (!URL.canParse(rewriteTarget)) return null;

  return [requestPathname, new URL(rewriteTarget).pathname];
}

/**
 * Route decision over every path a request is routed by: each path is
 * decided with decideRouteAccessForRequest and the strictest decision
 * wins. Null (an unparsable rewrite target) and an empty list fail
 * closed like an undecodable path.
 */
export function decideRouteAccessForPaths(
  rawPathnames: readonly string[] | null,
  locales: readonly string[],
  status: SessionStatus,
): RouteDecision {
  if (rawPathnames === null || rawPathnames.length === 0) return failClosedDecision(status);

  return strictestDecision(
    rawPathnames.map((rawPathname) => decideRouteAccessForRequest(rawPathname, locales, status)),
  );
}
