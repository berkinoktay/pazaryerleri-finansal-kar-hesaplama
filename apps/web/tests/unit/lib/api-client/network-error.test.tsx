import { beforeEach, describe, expect, it } from 'vitest';

import { makeApiClient } from '@/lib/api-client';
import { ApiError, authUnavailableError } from '@/lib/api-error';

import { server, http, HttpResponse } from '../../../helpers/msw';

const ORGANIZATIONS_URL = 'http://localhost:3001/v1/organizations';

let requestCount = 0;

/** Answers `/v1/organizations` with a network failure (fetch rejects), counting calls. */
function failOrganizationsAtNetwork(): void {
  server.use(
    http.get(ORGANIZATIONS_URL, () => {
      requestCount += 1;
      return HttpResponse.error();
    }),
  );
}

beforeEach(() => {
  requestCount = 0;
});

describe('makeApiClient network failures', () => {
  it('rejects with a NETWORK_ERROR ApiError (status 0) when the request cannot be answered', async () => {
    failOrganizationsAtNetwork();
    const client = makeApiClient({ getAccessToken: () => Promise.resolve(null) });

    const result = client.GET('/v1/organizations', {});

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({ code: 'NETWORK_ERROR', status: 0 });
    // The rejected fetch error survives as the cause, so logs keep the real reason.
    await expect(result).rejects.toHaveProperty('cause', expect.any(TypeError));
    expect(requestCount).toBe(1);
  });

  it('leaves the abort error untouched when the caller aborted the request', async () => {
    failOrganizationsAtNetwork();
    const client = makeApiClient({ getAccessToken: () => Promise.resolve(null) });
    const controller = new AbortController();
    controller.abort();

    const result = client.GET('/v1/organizations', { signal: controller.signal });

    await expect(result).rejects.not.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('keeps the AUTH_UNAVAILABLE rejection of the token getter and sends no request', async () => {
    failOrganizationsAtNetwork();
    const client = makeApiClient({ getAccessToken: () => Promise.reject(authUnavailableError()) });

    const result = client.GET('/v1/organizations', {});

    await expect(result).rejects.toBeInstanceOf(ApiError);
    await expect(result).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE', status: 503 });
    expect(requestCount).toBe(0);
  });
});
