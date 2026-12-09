import { readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import {
  API_GATED_ROUTES,
  decideRouteAccess,
  decideRouteAccessForPaths,
  decideRouteAccessForRequest,
  GUEST_ONLY_ROUTES,
  isInRouteGroup,
  PROTECTED_ROUTES,
  routedPathnames,
  routePathCandidates,
  type SessionStatus,
} from '@/lib/route-access';

// Resolved from this file, not the working directory, so the scan reads the
// same folder however vitest is started.
const DASHBOARD_ROUTES_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../src/app/[locale]/(dashboard)',
);

const ALL_STATUSES: readonly SessionStatus[] = ['authenticated', 'anonymous', 'unavailable'];

const LOCALES = ['tr', 'en'] as const;

/**
 * Lists the first URL segment of every route under `dir`: directories only, a
 * `(group)` folder is entered and its children are flattened, `@slot` and
 * `_private` folders are skipped. A dynamic first segment (`[param]`) cannot be
 * covered by a prefix list, so it throws.
 */
function listRoutePrefixes(dir: string): string[] {
  const prefixes: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (name.startsWith('@') || name.startsWith('_')) continue;
    if (name.startsWith('(') && name.endsWith(')')) {
      prefixes.push(...listRoutePrefixes(path.join(dir, name)));
      continue;
    }
    if (name.startsWith('[')) {
      throw new Error(`A dynamic first segment cannot be covered by a prefix list: ${name}`);
    }
    prefixes.push(`/${name}`);
  }
  return prefixes;
}

describe('route access lists', () => {
  it('every (dashboard) route folder is API-gated and protected', () => {
    const prefixes = listRoutePrefixes(DASHBOARD_ROUTES_DIR);

    expect(prefixes.length).toBeGreaterThan(0);
    expect(prefixes).toContain('/orders');
    for (const prefix of prefixes) {
      expect(isInRouteGroup(prefix, API_GATED_ROUTES), prefix).toBe(true);
      expect(isInRouteGroup(prefix, PROTECTED_ROUTES), prefix).toBe(true);
    }
  });

  it('keeps onboarding, the verified page and the design showcase protected', () => {
    expect(isInRouteGroup('/onboarding', PROTECTED_ROUTES)).toBe(true);
    expect(isInRouteGroup('/auth/verified', PROTECTED_ROUTES)).toBe(true);
    expect(isInRouteGroup('/design', PROTECTED_ROUTES)).toBe(true);
  });

  it('matches a path and its sub-paths, not a sibling prefix', () => {
    expect(isInRouteGroup('/orders', API_GATED_ROUTES)).toBe(true);
    expect(isInRouteGroup('/orders/123', API_GATED_ROUTES)).toBe(true);
    expect(isInRouteGroup('/orders-export', API_GATED_ROUTES)).toBe(false);
  });
});

describe('decideRouteAccess', () => {
  it('redirects an anonymous request on every protected path', () => {
    for (const route of PROTECTED_ROUTES) {
      expect(decideRouteAccess(route, 'anonymous'), route).toBe('redirect-login');
    }
  });

  it('does not redirect an API-gated request when the session check is unavailable', () => {
    for (const route of API_GATED_ROUTES) {
      expect(decideRouteAccess(route, 'unavailable'), route).toBe('continue');
    }
  });

  it('fails closed on a self-rendered protected page when the session check is unavailable', () => {
    expect(decideRouteAccess('/design', 'unavailable')).toBe('redirect-login');
    expect(decideRouteAccess('/design/tokens', 'unavailable')).toBe('redirect-login');
    expect(decideRouteAccess('/auth/verified', 'unavailable')).toBe('redirect-login');
  });

  it('lets an authenticated request through a protected path', () => {
    for (const route of PROTECTED_ROUTES) {
      expect(decideRouteAccess(route, 'authenticated'), route).toBe('continue');
    }
    expect(decideRouteAccess('/design', 'authenticated')).toBe('continue');
  });

  it('sends an authenticated request away from a guest-only page', () => {
    expect(decideRouteAccess('/login', 'authenticated')).toBe('redirect-dashboard');
  });

  it('renders a guest-only page when the session check is unavailable', () => {
    expect(decideRouteAccess('/login', 'unavailable')).toBe('continue');
    expect(decideRouteAccess('/login', 'anonymous')).toBe('continue');
  });

  it('never gates a public page', () => {
    for (const status of ALL_STATUSES) {
      expect(decideRouteAccess('/pricing', status), status).toBe('continue');
    }
    expect(decideRouteAccess('/reset-password', 'authenticated')).toBe('continue');
  });
});

describe('routePathCandidates', () => {
  it('decodes percent-escapes and strips the locale', () => {
    expect(routePathCandidates('/%64esign', LOCALES)).toContain('/design');
    expect(routePathCandidates('/en/%64esign', LOCALES)).toContain('/design');
    expect(routePathCandidates('/%74r/design', LOCALES)).toContain('/design');
    expect(routePathCandidates('/auth/%76erified', LOCALES)).toContain('/auth/verified');
  });

  it('decodes an encoded slash and resolves dot segments', () => {
    expect(routePathCandidates('/design%2Ftokens', LOCALES)).toContain('/design/tokens');
    expect(routePathCandidates('/pricing%2F..%2Fdesign', LOCALES)).toContain('/design');
    expect(routePathCandidates('/x/%2E%2E/orders', LOCALES)).toContain('/orders');
  });

  it('collapses empty segments', () => {
    expect(routePathCandidates('//orders', LOCALES)).toContain('/orders');
    expect(routePathCandidates('/en', LOCALES)).toEqual(['/']);
    expect(routePathCandidates('/', LOCALES)).toEqual(['/']);
  });

  it('keeps a plain path as a single form', () => {
    expect(routePathCandidates('/orders/123', LOCALES)).toEqual(['/orders/123']);
  });

  it('returns null for invalid percent-encoding', () => {
    expect(routePathCandidates('/orders/%E0%A4%A', LOCALES)).toBeNull();
    expect(routePathCandidates('/%', LOCALES)).toBeNull();
  });

  it('never resolves above the root', () => {
    expect(routePathCandidates('/%2E%2E/%2E%2E/design', LOCALES)).toContain('/design');
  });

  it('decodes a double- and triple-encoded path until it is stable', () => {
    expect(routePathCandidates('/%2564esign', LOCALES)).toContain('/design');
    expect(routePathCandidates('/%252564esign', LOCALES)).toContain('/design');
    expect(routePathCandidates('/en/%2564esign', LOCALES)).toContain('/design');
  });

  it('returns null when the path keeps changing past the decode limit', () => {
    expect(routePathCandidates('/%25252564esign', LOCALES)).toBeNull();
  });

  it('returns null when a later decode pass hits invalid encoding', () => {
    expect(routePathCandidates('/orders/%25E0%25A4%25A', LOCALES)).toBeNull();
  });

  it('returns null when a decoded form has a control character or a space', () => {
    const paths = [
      '/de%09sign',
      '/design%20',
      '/design%00',
      '/auth/ver%0Aified',
      '/design%7F',
      // The TAB appears only after the second decode pass.
      '/%2509design',
    ];
    for (const rawPath of paths) {
      expect(routePathCandidates(rawPath, LOCALES), rawPath).toBeNull();
    }
  });

  it('keeps Turkish letters', () => {
    // U+00E7 is the Turkish c-cedilla; built from its code point to keep this file ASCII.
    const cCedilla = String.fromCodePoint(0xe7);
    expect(routePathCandidates('/products/%C3%A7anta', LOCALES)).toContain(
      `/products/${cCedilla}anta`,
    );
  });
});

describe('decideRouteAccessForRequest', () => {
  it('redirects an encoded protected path for an anonymous visitor', () => {
    const paths = [
      '/%64esign',
      '/en/%64esign',
      '/auth/%76erified',
      '/%6Frders',
      '/%64ashboard',
      '/design%2Ftokens',
      '/pricing%2F..%2Fdesign',
      '/%2564esign',
      '/auth/%2576erified',
      '/%25252564esign',
      '/de%09sign',
      '/design%20',
      '/auth/verified%20',
      '/x/.%09./design',
      '/e%09n/design',
      '/orders%20',
    ];
    for (const rawPath of paths) {
      expect(decideRouteAccessForRequest(rawPath, LOCALES, 'anonymous'), rawPath).toBe(
        'redirect-login',
      );
    }
  });

  it('fails closed on an encoded self-rendered page when the session check is unavailable', () => {
    expect(decideRouteAccessForRequest('/%64esign', LOCALES, 'unavailable')).toBe('redirect-login');
    expect(decideRouteAccessForRequest('/auth/%76erified', LOCALES, 'unavailable')).toBe(
      'redirect-login',
    );
  });

  it('still abstains on an encoded API-gated path when the session check is unavailable', () => {
    expect(decideRouteAccessForRequest('/%6Frders', LOCALES, 'unavailable')).toBe('continue');
  });

  it('fails closed on an undecodable path', () => {
    const rawPath = '/orders/%E0%A4%A';
    expect(decideRouteAccessForRequest(rawPath, LOCALES, 'anonymous')).toBe('redirect-login');
    expect(decideRouteAccessForRequest(rawPath, LOCALES, 'unavailable')).toBe('redirect-login');
    expect(decideRouteAccessForRequest(rawPath, LOCALES, 'authenticated')).toBe('continue');
  });

  it('matches decideRouteAccess on plain paths', () => {
    const paths = [...PROTECTED_ROUTES, ...GUEST_ONLY_ROUTES, '/pricing'];
    for (const plainPath of paths) {
      for (const status of ALL_STATUSES) {
        const expected = decideRouteAccess(plainPath, status);
        expect(decideRouteAccessForRequest(plainPath, LOCALES, status), plainPath).toBe(expected);
        expect(decideRouteAccessForRequest(`/en${plainPath}`, LOCALES, status), plainPath).toBe(
          expected,
        );
      }
    }
  });

  it('picks the strictest decision', () => {
    expect(decideRouteAccessForRequest('/login%2F..%2Forders', LOCALES, 'anonymous')).toBe(
      'redirect-login',
    );
  });
});

describe('routedPathnames', () => {
  it('returns the request path alone when the request was not rewritten', () => {
    expect(routedPathnames('/pricing', new Response(null))).toEqual(['/pricing']);
  });

  it('adds the pathname of the rewrite target', () => {
    const response = new Response(null, {
      headers: { 'x-middleware-rewrite': 'http://localhost:3000/tr/design' },
    });
    expect(routedPathnames('/de%09sign', response)).toEqual(['/de%09sign', '/tr/design']);
  });

  it('returns null when the rewrite target cannot be parsed', () => {
    const response = new Response(null, { headers: { 'x-middleware-rewrite': 'not a url' } });
    expect(routedPathnames('/pricing', response)).toBeNull();
  });
});

describe('decideRouteAccessForPaths', () => {
  it('redirects when the rewrite target is protected and the request path is not', () => {
    expect(decideRouteAccessForPaths(['/pricing', '/tr/design'], LOCALES, 'anonymous')).toBe(
      'redirect-login',
    );
  });

  it('abstains on an API-gated rewrite target when the session check is unavailable', () => {
    expect(decideRouteAccessForPaths(['/pricing', '/tr/orders'], LOCALES, 'unavailable')).toBe(
      'continue',
    );
  });

  it('fails closed on a self-rendered rewrite target when the session check is unavailable', () => {
    expect(decideRouteAccessForPaths(['/pricing', '/tr/design'], LOCALES, 'unavailable')).toBe(
      'redirect-login',
    );
  });

  it('fails closed on an unparsable rewrite target', () => {
    expect(decideRouteAccessForPaths(null, LOCALES, 'anonymous')).toBe('redirect-login');
    expect(decideRouteAccessForPaths(null, LOCALES, 'authenticated')).toBe('continue');
  });

  it('fails closed on an empty path list', () => {
    expect(decideRouteAccessForPaths([], LOCALES, 'anonymous')).toBe('redirect-login');
    expect(decideRouteAccessForPaths([], LOCALES, 'unavailable')).toBe('redirect-login');
    expect(decideRouteAccessForPaths([], LOCALES, 'authenticated')).toBe('continue');
  });
});
