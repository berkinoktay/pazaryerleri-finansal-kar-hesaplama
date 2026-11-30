/**
 * Structural backstop for the `/v1/admin` surface (replaces the org tenant-isolation
 * test: admin routes are platform routes and take no orgId).
 *
 * The admin gate (`platformAdminMiddleware`) is mounted once on the PARENT app for
 * `/admin/*`. This file enumerates every registered `/v1/admin` route from
 * `createApp().routes`, so a route added later is covered without editing this file,
 * and proves each one refuses a caller who is not a platform admin before any
 * handler runs. Non-admin and unauthenticated callers only: no MFA user is needed.
 */

import { randomUUID } from 'node:crypto';

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '@/app';
import { platformAdminMiddleware } from '@/middleware/platform-admin.middleware';
import { bearer, createAuthenticatedTestUser } from '../../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../../helpers/db';

const ADMIN_PREFIX = '/v1/admin';
const ADMIN_ME_ENDPOINT = { method: 'GET', path: '/v1/admin/me' };
const TENANT_PARAM_PATTERN = /:orgId\b|\{orgId\}|:storeId\b|\{storeId\}/;

interface AdminEndpoint {
  readonly method: string;
  readonly path: string;
}

type App = ReturnType<typeof createApp>;

function isAdminPath(path: string): boolean {
  return path === ADMIN_PREFIX || path.startsWith(`${ADMIN_PREFIX}/`);
}

/**
 * Every registered `/v1/admin` endpoint, one per method and path. Only the gate's
 * own registration is dropped, recognised by its handler: an `app.all(...)` or a
 * wildcard admin route is still listed and probed, so one mounted ahead of the gate
 * cannot slip past this file. A route registered with several handlers (validator +
 * handler) is listed once.
 */
function adminEndpoints(app: App): AdminEndpoint[] {
  const byKey = new Map<string, AdminEndpoint>();
  for (const route of app.routes) {
    if (!isAdminPath(route.path)) continue;
    if (route.handler === platformAdminMiddleware) continue;
    byKey.set(`${route.method} ${route.path}`, { method: route.method, path: route.path });
  }
  return [...byKey.values()];
}

/** The route path with every `:param` replaced by a fresh uuid. */
function concretePath(path: string): string {
  return path.replace(/:[^/]+/g, () => randomUUID());
}

describe('Admin gate coverage - every /v1/admin route', () => {
  const app = createApp();
  let nonAdminToken: string;

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
    const user = await createAuthenticatedTestUser();
    nonAdminToken = user.accessToken;
  });

  it('every registered /v1/admin route refuses a non-admin', async () => {
    const endpoints = adminEndpoints(app);
    // Not vacuous: the known endpoint must be in the enumerated list.
    expect(endpoints).toContainEqual(ADMIN_ME_ENDPOINT);

    for (const endpoint of endpoints) {
      const res = await app.request(concretePath(endpoint.path), {
        method: endpoint.method,
        headers: { Authorization: bearer(nonAdminToken) },
      });
      expect(res.status, `${endpoint.method} ${endpoint.path}`).toBe(403);
      const body: unknown = await res.json();
      expect(body, `${endpoint.method} ${endpoint.path}`).toMatchObject({
        code: 'PLATFORM_ADMIN_REQUIRED',
      });
    }
  });

  it('no /v1/admin route takes an orgId or storeId', () => {
    const endpoints = adminEndpoints(app);
    expect(endpoints).toContainEqual(ADMIN_ME_ENDPOINT);

    const tenantScoped = endpoints.filter((endpoint) => TENANT_PARAM_PATTERN.test(endpoint.path));
    expect(tenantScoped).toEqual([]);
  });

  it('every registered /v1/admin route refuses a request without a token', async () => {
    const endpoints = adminEndpoints(app);
    expect(endpoints).toContainEqual(ADMIN_ME_ENDPOINT);

    for (const endpoint of endpoints) {
      const res = await app.request(concretePath(endpoint.path), { method: endpoint.method });
      expect(res.status, `${endpoint.method} ${endpoint.path}`).toBe(401);
    }
  });

  it('the gate is registered exactly once for /v1/admin', () => {
    // A second registration (for example an extra app.use for the bare path) would
    // run the admin lookup and the GoTrue call twice per request.
    const gateRegistrations = app.routes.filter(
      (route) => route.handler === platformAdminMiddleware,
    );
    expect(gateRegistrations.map((route) => `${route.method} ${route.path}`)).toEqual([
      `ALL ${ADMIN_PREFIX}/*`,
    ]);
  });

  it('the bare /v1/admin and /v1/admin/ paths never answer 200', async () => {
    for (const path of [ADMIN_PREFIX, `${ADMIN_PREFIX}/`]) {
      const res = await app.request(path, {
        headers: { Authorization: bearer(nonAdminToken) },
      });
      expect(res.status, path).toBe(403);
    }
  });

  it('an unknown path under /v1/admin is refused before it is not-found', async () => {
    const res = await app.request(`${ADMIN_PREFIX}/does-not-exist`, {
      headers: { Authorization: bearer(nonAdminToken) },
    });

    expect(res.status).toBe(403);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ code: 'PLATFORM_ADMIN_REQUIRED' });
  });

  it('/v1/admin is not a public prefix', async () => {
    const res = await app.request(ADMIN_ME_ENDPOINT.path);

    expect(res.status).toBe(401);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ code: 'UNAUTHENTICATED' });
  });
});
