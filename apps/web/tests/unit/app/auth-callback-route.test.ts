import { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

import { GET } from '@/app/auth/callback/route';

// Only the Supabase server client is replaced: every code exchange succeeds, so
// each test exercises the success redirect and its `next` validation.
vi.mock('@/lib/supabase/server', () => ({
  createClient: () =>
    Promise.resolve({
      auth: { exchangeCodeForSession: () => Promise.resolve({ error: null }) },
    }),
}));

const ORIGIN = 'http://localhost:3000';
const DASHBOARD = `${ORIGIN}/dashboard`;

function callback(next: string | null): Promise<Response> {
  const url = new URL('/auth/callback', ORIGIN);
  url.searchParams.set('code', 'abc');
  if (next !== null) url.searchParams.set('next', next);
  return GET(new NextRequest(url));
}

describe('GET /auth/callback', () => {
  it('follows a same-origin next path', async () => {
    const response = await callback('/auth/verified');

    expect(response.headers.get('location')).toBe(`${ORIGIN}/auth/verified`);
  });

  it.each(['@evil.example', '.evil.example', 'https://evil.example', '//evil.example'])(
    'falls back to the dashboard for next=%j',
    async (next) => {
      const response = await callback(next);

      expect(response.headers.get('location')).toBe(DASHBOARD);
    },
  );

  it('goes to the dashboard without a next parameter', async () => {
    const response = await callback(null);

    expect(response.headers.get('location')).toBe(DASHBOARD);
  });
});
