import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

import type { SessionStatus } from '@/lib/route-access';
import proxy from '@/proxy';

// End-to-end test of the real proxy: the real next-intl middleware and routing,
// with only the Supabase session check replaced by a per-test status.
const session = vi.hoisted((): { status: SessionStatus } => ({ status: 'anonymous' }));

// The cookie a token refresh would write onto the session response.
const REFRESHED_COOKIE = { name: 'sb-test-auth-token', value: 'refreshed' } as const;

vi.mock('@/lib/supabase/middleware', async () => {
  const { NextResponse } = await import('next/server');
  return {
    updateSession: () => {
      const response = NextResponse.next();
      response.cookies.set(REFRESHED_COOKIE.name, REFRESHED_COOKIE.value);
      return Promise.resolve({ response, status: session.status });
    },
  };
});

const ORIGIN = 'http://localhost:3000';
const REDIRECT_STATUS = 307;
const LOGIN_PATH = /^(\/(tr|en))?\/login$/;

function run(path: string, status: SessionStatus): Promise<Response> {
  session.status = status;
  return proxy(new NextRequest(new URL(path, ORIGIN)));
}

/** The redirect target of a response, or null when it is not a redirect. */
function redirectTarget(response: Response): URL | null {
  const location = response.headers.get('location');
  return location === null ? null : new URL(location, ORIGIN);
}

function rewritePathname(response: Response): string | null {
  const rewrite = response.headers.get('x-middleware-rewrite');
  return rewrite === null ? null : new URL(rewrite).pathname;
}

describe('proxy', () => {
  it('redirects an anonymous visitor on every protected route', async () => {
    const paths = [
      '/orders',
      '/dashboard',
      '/design',
      '/auth/verified',
      '/onboarding/create-organization',
    ];
    for (const path of paths) {
      const response = await run(path, 'anonymous');
      const target = redirectTarget(response);

      expect(response.status, path).toBe(REDIRECT_STATUS);
      expect(target?.pathname, path).toBe('/login');
      expect(target?.searchParams.get('redirect'), path).toBe(path);
    }

    const response = await run('/en/orders', 'anonymous');
    expect(response.status).toBe(REDIRECT_STATUS);
    expect(redirectTarget(response)?.pathname).toBe('/en/login');
  });

  it("keeps the page's query inside the redirect parameter, not on /login", async () => {
    const response = await run('/orders?status=RETURNED&page=3', 'anonymous');
    const target = redirectTarget(response);

    expect(response.status).toBe(REDIRECT_STATUS);
    expect(target?.pathname).toBe('/login');
    expect(target?.searchParams.get('redirect')).toBe('/orders?status=RETURNED&page=3');
    expect([...(target?.searchParams.keys() ?? [])]).toEqual(['redirect']);
  });

  it('redirects an anonymous visitor on encoded and control-character paths', async () => {
    const paths = [
      '/de%09sign',
      '/en/de%09sign',
      '/auth/ver%0Aified',
      '/design%20',
      '/design%00',
      '/design%1F',
      '/auth/verified%20',
      '/x/.%09./design',
      '/e%09n/design',
      '/orders%20',
      '/onboarding%0A',
      '/%64esign',
      '/%2564esign',
      '/pricing%2F..%2Fdesign',
    ];
    for (const path of paths) {
      const response = await run(path, 'anonymous');

      expect(response.status, path).toBe(REDIRECT_STATUS);
      expect(redirectTarget(response)?.pathname, path).toMatch(LOGIN_PATH);
    }
  });

  it('fails closed on a self-rendered page when the session check is unavailable', async () => {
    for (const path of ['/design', '/de%09sign', '/auth/verified']) {
      const response = await run(path, 'unavailable');

      expect(response.status, path).toBe(REDIRECT_STATUS);
      expect(redirectTarget(response)?.pathname, path).toMatch(LOGIN_PATH);
    }
  });

  it('lets the request through on an API-gated route when the session check is unavailable', async () => {
    const response = await run('/orders', 'unavailable');

    expect(redirectTarget(response)).toBeNull();
    expect(rewritePathname(response)).toBe('/tr/orders');
  });

  it('lets an authenticated visitor through and sends them away from a guest-only page', async () => {
    const orders = await run('/orders', 'authenticated');
    expect(redirectTarget(orders)).toBeNull();

    const login = await run('/login', 'authenticated');
    const target = redirectTarget(login);
    expect(login.status).toBe(REDIRECT_STATUS);
    expect(target?.pathname).toBe('/dashboard');
    expect(target?.search).toBe('');
  });

  it('copies the refreshed session cookies onto every response, redirects included', async () => {
    const cases: readonly { path: string; status: SessionStatus; redirect: boolean }[] = [
      { path: '/orders', status: 'authenticated', redirect: false },
      { path: '/login', status: 'authenticated', redirect: true },
      { path: '/orders', status: 'anonymous', redirect: true },
    ];
    for (const { path, status, redirect } of cases) {
      const response = await run(path, status);

      expect(redirectTarget(response) !== null, `${path} ${status}`).toBe(redirect);
      expect(response.headers.getSetCookie(), `${path} ${status}`).toContainEqual(
        expect.stringContaining(`${REFRESHED_COOKIE.name}=${REFRESHED_COOKIE.value}`),
      );
    }
  });

  it('renders a guest-only page for an anonymous visitor', async () => {
    const response = await run('/login', 'anonymous');

    expect(redirectTarget(response)).toBeNull();
  });
});
