import { AuthRetryableFetchError } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getServerApiClient } from '@/lib/api-client/server';
import { ApiError } from '@/lib/api-error';

import { server, http, HttpResponse } from '../../../helpers/msw';

const getSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getSession } }),
}));

const ORGANIZATIONS_URL = 'http://localhost:3001/v1/organizations';

let requestCount = 0;
let authorizationHeader: string | null = null;

beforeEach(() => {
  requestCount = 0;
  authorizationHeader = null;
  getSession.mockReset();
  server.use(
    http.get(ORGANIZATIONS_URL, ({ request }) => {
      requestCount += 1;
      authorizationHeader = request.headers.get('Authorization');
      return HttpResponse.json({ data: [] });
    }),
  );
});

describe('getServerApiClient', () => {
  it('rejects with AUTH_UNAVAILABLE and sends no request when the server session cannot be refreshed', async () => {
    getSession.mockResolvedValue({
      data: { session: null },
      error: new AuthRetryableFetchError('x', 504),
    });

    const result = (await getServerApiClient()).GET('/v1/organizations', {});

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE' });
    expect(requestCount).toBe(0);
  });

  it('sends the Bearer token of the server session', async () => {
    getSession.mockResolvedValue({ data: { session: { access_token: 'token-1' } }, error: null });

    await (await getServerApiClient()).GET('/v1/organizations', {});

    expect(requestCount).toBe(1);
    expect(authorizationHeader).toBe('Bearer token-1');
  });
});
