import { describe, expect, it } from 'vitest';

import { safeRedirectPath } from '@/lib/safe-redirect';

// A fallback no valid candidate normalizes to, so a match proves it was used.
const FALLBACK = '/fallback';

describe('safeRedirectPath', () => {
  it.each([
    ['/orders', '/orders'],
    ['/tr/orders?tab=open#top', '/tr/orders?tab=open#top'],
    ['/products/%C3%A7anta', '/products/%C3%A7anta'],
    ['/a/../orders', '/orders'],
    ['/orders/', '/orders/'],
    // Percent-encoded bytes stay encoded in the path: same origin, returned.
    ['/%00', '/%00'],
    // Encoded slashes and backslashes too: the browser and Next resolve them as
    // one path segment on this origin, and next-intl re-encodes a decoded
    // backslash (sanitizePathname), so no layer turns them into `//host`.
    ['/%2F%2Fevil.example', '/%2F%2Fevil.example'],
    ['/%5C%5Cevil.example', '/%5C%5Cevil.example'],
  ])('accepts %j as %j', (candidate, expected) => {
    expect(safeRedirectPath(candidate, FALLBACK)).toBe(expected);
  });

  it.each([
    null,
    undefined,
    '',
    'https://evil.example',
    'http://evil.example/x',
    '//evil.example',
    '/\\evil.example',
    '\\\\evil.example',
    '/\t/evil.example',
    '/\n/evil.example',
    ' /orders',
    '/orders ',
    'javascript:alert(1)',
    'data:text/html,x',
    '@evil.example',
    '.evil.example',
    'evil.example',
    'orders',
    '/orders\u0000',
    '/orders\u007F',
    // Dot segments that normalize into a protocol-relative URL.
    '/..//evil.example',
    '/.//evil.example',
    '/a/..//evil.example',
    '/%2e%2e//evil.example',
    '/a/../\\evil.example',
  ])('falls back for %j', (candidate) => {
    expect(safeRedirectPath(candidate, FALLBACK)).toBe(FALLBACK);
  });
});
