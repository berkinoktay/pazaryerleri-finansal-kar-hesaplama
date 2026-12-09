import { AuthApiError, AuthRetryableFetchError, type User } from '@supabase/supabase-js';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { updateSession } from '@/lib/supabase/middleware';

const { getUser } = vi.hoisted(() => ({ getUser: vi.fn() }));

vi.mock('@supabase/ssr', () => ({
  createServerClient: () => ({ auth: { getUser } }),
}));

const COOKIE_VALUE = 'cookie-value-do-not-log';
const SDK_MESSAGE = 'sdk-msg-do-not-log';

const USER: User = {
  id: 'u1',
  app_metadata: {},
  user_metadata: {},
  aud: 'authenticated',
  created_at: '2026-01-01T00:00:00Z',
};

function makeRequest(): NextRequest {
  return new NextRequest('http://localhost:3000/tr/orders', {
    headers: { cookie: `sb-test-auth-token=${COOKIE_VALUE}` },
  });
}

describe('updateSession', () => {
  let warn: MockInstance<typeof console.warn>;

  beforeEach(() => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warn.mockRestore();
    getUser.mockReset();
  });

  it('is authenticated when GoTrue returned a user', async () => {
    getUser.mockResolvedValue({ data: { user: USER }, error: null });

    const result = await updateSession(makeRequest());

    expect(result.status).toBe('authenticated');
    expect(warn).not.toHaveBeenCalled();
  });

  it('is unavailable and logs the error name and status only', async () => {
    getUser.mockResolvedValue({
      data: { user: null },
      error: new AuthRetryableFetchError(SDK_MESSAGE, 503),
    });

    const result = await updateSession(makeRequest());

    expect(result.status).toBe('unavailable');
    expect(warn.mock.calls).toStrictEqual([
      [
        '[proxy] session check unavailable',
        { errorName: 'AuthRetryableFetchError', upstreamStatus: 503 },
      ],
    ]);
    const logged = JSON.stringify(warn.mock.calls);
    expect(logged).not.toContain(SDK_MESSAGE);
    expect(logged).not.toContain(COOKIE_VALUE);
  });

  it('is anonymous for a GoTrue 500 and does not log', async () => {
    getUser.mockResolvedValue({
      data: { user: null },
      error: new AuthApiError('x', 500, undefined),
    });

    const result = await updateSession(makeRequest());

    expect(result.status).toBe('anonymous');
    expect(warn).not.toHaveBeenCalled();
  });

  it('returns no user', async () => {
    getUser.mockResolvedValue({ data: { user: USER }, error: null });

    const result = await updateSession(makeRequest());

    expect(Object.keys(result).sort()).toStrictEqual(['response', 'status']);
  });
});
