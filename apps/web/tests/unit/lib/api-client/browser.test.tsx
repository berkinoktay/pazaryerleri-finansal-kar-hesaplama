import { AuthRetryableFetchError } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AUTH_SESSION_EXPIRED, authEvents } from '@/lib/api-client';
import { apiClient } from '@/lib/api-client/browser';
import { ApiError } from '@/lib/api-error';

import { server, http, HttpResponse } from '../../../helpers/msw';

const getSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { getSession } }),
}));

const ORGANIZATIONS_URL = 'http://localhost:3001/v1/organizations';

const ORGANIZATIONS_BODY = {
  data: [
    {
      id: '00000000-0000-0000-0000-000000000001',
      name: 'Test Organization',
      slug: 'test-org',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
    },
  ],
};

const UNAUTHENTICATED_BODY = {
  type: 'https://api.pazarsync.com/errors/unauthenticated',
  title: 'Unauthenticated',
  status: 401,
  code: 'UNAUTHENTICATED',
  detail: 'Invalid or expired token',
};

const AUTH_UNAVAILABLE_BODY = {
  type: 'https://api.pazarsync.com/errors/auth-unavailable',
  title: 'Authentication service unavailable',
  status: 503,
  code: 'AUTH_UNAVAILABLE',
  detail: 'The authentication service could not verify the session',
};

const sessionExpired = vi.fn();

let requestCount = 0;
let authorizationHeader: string | null = null;

/** Serves `/v1/organizations` with the given answer, counting calls and capturing the auth header. */
function interceptOrganizations(respond: () => Response): void {
  server.use(
    http.get(ORGANIZATIONS_URL, ({ request }) => {
      requestCount += 1;
      authorizationHeader = request.headers.get('Authorization');
      return respond();
    }),
  );
}

function withSession(accessToken: string): void {
  getSession.mockResolvedValue({ data: { session: { access_token: accessToken } }, error: null });
}

beforeEach(() => {
  requestCount = 0;
  authorizationHeader = null;
  getSession.mockReset();
  sessionExpired.mockReset();
  authEvents.addEventListener(AUTH_SESSION_EXPIRED, sessionExpired);
});

afterEach(() => {
  authEvents.removeEventListener(AUTH_SESSION_EXPIRED, sessionExpired);
});

describe('browser apiClient', () => {
  it('sends the Bearer token of the current session', async () => {
    withSession('token-1');
    interceptOrganizations(() => HttpResponse.json(ORGANIZATIONS_BODY));

    await apiClient.GET('/v1/organizations', {});

    expect(requestCount).toBe(1);
    expect(authorizationHeader).toBe('Bearer token-1');
  });

  it('sends no Authorization header when there is no session', async () => {
    getSession.mockResolvedValue({ data: { session: null }, error: null });
    interceptOrganizations(() => HttpResponse.json(ORGANIZATIONS_BODY));

    await apiClient.GET('/v1/organizations', {});

    expect(requestCount).toBe(1);
    expect(authorizationHeader).toBeNull();
  });

  it('rejects with AUTH_UNAVAILABLE and sends no request when the session refresh fails with a retryable error', async () => {
    getSession.mockResolvedValue({
      data: { session: null },
      error: new AuthRetryableFetchError('x', 504),
    });
    interceptOrganizations(() => HttpResponse.json(ORGANIZATIONS_BODY));

    const result = apiClient.GET('/v1/organizations', {});

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE', status: 503 });
    expect(requestCount).toBe(0);
    expect(sessionExpired).not.toHaveBeenCalled();
  });

  it('dispatches AUTH_SESSION_EXPIRED on a 401 response', async () => {
    withSession('token-1');
    interceptOrganizations(() => HttpResponse.json(UNAUTHENTICATED_BODY, { status: 401 }));

    const { error, response } = await apiClient.GET('/v1/organizations', {});

    expect(response.status).toBe(401);
    expect(error).toMatchObject({ code: 'UNAUTHENTICATED' });
    expect(sessionExpired).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch AUTH_SESSION_EXPIRED on a 503 AUTH_UNAVAILABLE response', async () => {
    withSession('token-1');
    interceptOrganizations(() =>
      HttpResponse.json(AUTH_UNAVAILABLE_BODY, {
        status: 503,
        headers: { 'Retry-After': '5' },
      }),
    );

    const { error, response } = await apiClient.GET('/v1/organizations', {});

    expect(response.status).toBe(503);
    expect(error).toMatchObject({ code: 'AUTH_UNAVAILABLE' });
    expect(sessionExpired).not.toHaveBeenCalled();
  });
});
