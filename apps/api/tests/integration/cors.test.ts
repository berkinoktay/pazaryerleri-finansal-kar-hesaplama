import { describe, expect, it } from 'vitest';

import { createApp } from '@/app';

// The web app runs on another origin, so a browser hands its JS only the
// response headers CORS exposes. The web reads `Retry-After` into
// `ApiError.retryAfterSeconds` (429 cooldown, 503 AUTH_UNAVAILABLE),
// `X-Request-Id` as the support id and `Content-Disposition` as the download name.
describe('CORS exposed headers', () => {
  const app = createApp();

  it('exposes Retry-After, X-Request-Id and Content-Disposition to a cross-origin caller', async () => {
    const res = await app.request('/v1/organizations', {
      headers: { Origin: 'http://localhost:3000' },
    });

    const exposed = (res.headers.get('access-control-expose-headers') ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase());
    expect(exposed).toEqual(
      expect.arrayContaining(['retry-after', 'x-request-id', 'content-disposition']),
    );
  });
});
