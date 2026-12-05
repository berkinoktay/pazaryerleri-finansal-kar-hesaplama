import { describe, expect, it } from 'vitest';

import { createApp } from '@/app';

// Contract test. apps/sync-worker/src/lib/ingress-probe.ts treats exactly this
// answer (200 with the JSON body { status: 'ok' }, no auth, no redirect) as
// "our own API is reachable". Changing the path, the status or the body breaks
// the worker's ingress probe: it then always fails, and the webhook reconciler
// holds back every new webhook registration. Nothing is deleted because of it.
describe('GET /v1/health', () => {
  const app = createApp();

  it('answers 200 with exactly { status: "ok" } without a token', async () => {
    const res = await app.request('/v1/health');

    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toMatch(/^application\/json/);
    const body: unknown = await res.json();
    expect(body).toStrictEqual({ status: 'ok' });
  });
});
