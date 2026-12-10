/**
 * Validation of redirect targets that arrive in a query parameter
 * (`/login?redirect=`, `/auth/callback?next=`). A target from the URL is
 * attacker-controlled: only a same-origin relative path may be followed.
 */

/** Where a missing or refused redirect target sends the user. */
export const DEFAULT_REDIRECT_PATH = '/dashboard';

// Base the candidate is parsed against. A relative path keeps this origin;
// anything that resolves elsewhere (a scheme, a host) changes it and is
// refused. The `.invalid` TLD is reserved (RFC 2606), so it names no real host.
const SENTINEL_ORIGIN = 'http://redirect.invalid';

// A same-origin path starts with exactly one `/`. A second `/` or `\` makes a
// protocol-relative URL (`//evil.example`, `/\evil.example`) that a browser
// resolves to another host.
const SINGLE_LEADING_SLASH = /^\/(?![/\\])/;

// A C0 control character, a space or DEL. The URL parser strips tabs and
// newlines anywhere (`/\t/evil.example` parses as `//evil.example`) and trims
// the others at both ends, so a candidate holding one is refused, never
// normalized.
const CONTROL_OR_SPACE = /[\u0000- \u007F]/;

/**
 * The only way a query-supplied redirect target reaches a navigation
 * (`router.push`, `NextResponse.redirect`). Returns the candidate as a
 * normalized same-origin path (pathname, search and hash of the parsed URL,
 * never the raw input), or `fallback` when the candidate is missing or could
 * lead off-site.
 */
export function safeRedirectPath(candidate: string | null | undefined, fallback: string): string {
  if (candidate === null || candidate === undefined) return fallback;
  if (!SINGLE_LEADING_SLASH.test(candidate)) return fallback;
  if (CONTROL_OR_SPACE.test(candidate)) return fallback;

  const parsed = new URL(candidate, SENTINEL_ORIGIN);
  if (parsed.origin !== SENTINEL_ORIGIN) return fallback;

  const path = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  // Dot segments resolve while parsing, so `/..//evil.example` comes out as
  // `//evil.example`: the normalized path must pass the leading-slash rule too.
  return SINGLE_LEADING_SLASH.test(path) ? path : fallback;
}
