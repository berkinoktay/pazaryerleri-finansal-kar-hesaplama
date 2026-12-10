import { AuthRetryableFetchError } from '@supabase/supabase-js';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/lib/api-error';
import { loadDashboardScope } from '@/lib/dashboard-scope';

import { problemApiError } from '../../helpers/api-error';
import { server, http, HttpResponse } from '../../helpers/msw';

const getSession = vi.hoisted(() => vi.fn());
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({ auth: { getSession } }),
}));

// Empty cookie jar: no last_org_id / last_store_id, so the first org and store win.
vi.mock('next/headers', () => ({
  cookies: () => Promise.resolve({ get: () => undefined }),
}));

const redirect = vi.hoisted(() =>
  vi.fn((): never => {
    throw new Error('NEXT_REDIRECT');
  }),
);
vi.mock('next/navigation', () => ({ redirect }));

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const ORGANIZATIONS_URL = 'http://localhost:3001/v1/organizations';
const STORES_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores`;
const ONBOARDING_PATH = '/onboarding/create-organization';

const STORE = {
  id: '10000000-0000-0000-0000-000000000001',
  name: 'Test Store',
  platform: 'TRENDYOL',
  environment: 'PRODUCTION',
  externalAccountId: '99999',
  status: 'ACTIVE',
  lastConnectedAt: '2026-04-21T10:00:00Z',
  lastSyncAt: null,
  createdAt: '2026-04-21T10:00:00Z',
  updatedAt: '2026-04-21T10:00:00Z',
};

function problemResponse(status: number, code: string): Response {
  return HttpResponse.json(problemApiError(status, code).problem, { status });
}

beforeEach(() => {
  getSession.mockReset();
  getSession.mockResolvedValue({ data: { session: { access_token: 'token-1' } }, error: null });
  redirect.mockClear();
});

describe('loadDashboardScope', () => {
  it('returns the organizations, the active organization and its stores', async () => {
    server.use(http.get(STORES_URL, () => HttpResponse.json({ data: [STORE] })));

    const scope = await loadDashboardScope();

    expect(scope.activeOrg.id).toBe(ORG_ID);
    expect(scope.stores).toHaveLength(1);
    expect(scope.activeStoreId).toBe(STORE.id);
    expect(scope.activeStore?.id).toBe(STORE.id);
    expect(redirect).not.toHaveBeenCalled();
  });

  it('redirects to onboarding only when the organizations request succeeded with an empty list', async () => {
    server.use(http.get(ORGANIZATIONS_URL, () => HttpResponse.json({ data: [] })));

    await expect(loadDashboardScope()).rejects.toThrow('NEXT_REDIRECT');

    expect(redirect).toHaveBeenCalledTimes(1);
    expect(redirect).toHaveBeenCalledWith(ONBOARDING_PATH);
  });

  it('throws AUTH_UNAVAILABLE and does not redirect when the organizations request answers 503', async () => {
    server.use(http.get(ORGANIZATIONS_URL, () => problemResponse(503, 'AUTH_UNAVAILABLE')));

    const result = loadDashboardScope();

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE', status: 503 });
    expect(redirect).not.toHaveBeenCalled();
  });

  it('throws on a 401 and does not redirect', async () => {
    server.use(http.get(ORGANIZATIONS_URL, () => problemResponse(401, 'UNAUTHENTICATED')));

    const result = loadDashboardScope();

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({ code: 'UNAUTHENTICATED', status: 401 });
    expect(redirect).not.toHaveBeenCalled();
  });

  it('throws when the stores request fails instead of returning an empty list', async () => {
    server.use(http.get(STORES_URL, () => problemResponse(500, 'INTERNAL_ERROR')));

    const result = loadDashboardScope();

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({ code: 'INTERNAL_ERROR', status: 500 });
    expect(redirect).not.toHaveBeenCalled();
  });

  it('throws AUTH_UNAVAILABLE without calling the API when the server session cannot be refreshed', async () => {
    let organizationsRequests = 0;
    server.use(
      http.get(ORGANIZATIONS_URL, () => {
        organizationsRequests += 1;
        return HttpResponse.json({ data: [] });
      }),
    );
    getSession.mockResolvedValue({
      data: { session: null },
      error: new AuthRetryableFetchError('x', 504),
    });

    const result = loadDashboardScope();

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE', status: 503 });
    expect(organizationsRequests).toBe(0);
    expect(redirect).not.toHaveBeenCalled();
  });

  it('returns an empty store list when the stores request succeeds with no stores', async () => {
    server.use(http.get(STORES_URL, () => HttpResponse.json({ data: [] })));

    const scope = await loadDashboardScope();

    expect(scope.stores).toEqual([]);
    expect(scope.activeStore).toBeNull();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('rejects and does not redirect when the organizations request fails at the network level', async () => {
    server.use(http.get(ORGANIZATIONS_URL, () => HttpResponse.error()));

    await expect(loadDashboardScope()).rejects.toThrow();
    expect(redirect).not.toHaveBeenCalled();
  });

  it('throws an ApiError when an error response has an empty body', async () => {
    // Content-Length: 0 makes openapi-fetch return neither `error` nor `data`; without the
    // header it reads the body as an empty string error and never reaches that branch.
    server.use(
      http.get(
        ORGANIZATIONS_URL,
        () => new HttpResponse(null, { status: 503, headers: { 'Content-Length': '0' } }),
      ),
    );

    const result = loadDashboardScope();

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({ code: 'UNKNOWN_ERROR', status: 503 });
    expect(redirect).not.toHaveBeenCalled();
  });
});
