// Route-layer authorization for the seller's own shipping tariff (A project PR-6a):
// list, template download, import, clear (DELETE) and rename (PATCH). The storeId in the
// path MUST belong to the caller's org.
//
// SECURITY.md 3 - existence non-disclosure: a cross-org storeId returns 404 (not 403),
// so an attacker cannot probe another tenant's ids. A non-member of the org gets 403; no
// token gets 401. A write refused this way leaves the other tenant's tariff untouched.
// The current-version reader's own org filter (a version forged under a colliding store
// id) is pinned by own-shipping-tariff-reader-isolation.test.ts; the last case here shows
// the two read routes go through it.

import { z } from '@hono/zod-openapi';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import { readWorkbookGrid } from '@pazarsync/spreadsheet';

import { createApp } from '@/app';
import { OWN_SHIPPING_TARIFF_LABELS } from '@/config/own-shipping-tariff.labels';
import { _resetRateLimitStoreForTests } from '@/middleware/rate-limit.middleware';

import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  createMembership,
  createOrganization,
  createOwnShippingTariffVersion,
  createStore,
} from '../../helpers/factories';
import { registeredStoreOperations } from '../../helpers/spec-operations';

const app = createApp();

const SEGMENT = 'own-shipping-tariff';
const SPEC_BASE = `/v1/organizations/{orgId}/stores/{storeId}/${SEGMENT}`;

const ProblemSchema = z.object({ code: z.string() });

/** The problem `code` of a JSON error body; null for any other body (an unrouted 404 is plain text). */
async function problemCode(res: Response): Promise<string | null> {
  const text = await res.text();
  const json: unknown = text.startsWith('{') ? JSON.parse(text) : null;
  const parsed = ProblemSchema.safeParse(json);
  return parsed.success ? parsed.data.code : null;
}

interface Operation {
  /** `METHOD <templated path>`, as the OpenAPI spec registers it. */
  readonly specKey: string;
  readonly method: 'GET' | 'POST' | 'DELETE' | 'PATCH';
  readonly suffix: string;
  /** The request body and its headers; none for a bodyless operation. */
  readonly body?: () => { readonly body: BodyInit; readonly headers: Record<string, string> };
}

function importBody(): { body: BodyInit; headers: Record<string, string> } {
  const form = new FormData();
  form.append('file', new Blob([new Uint8Array([1, 2, 3])]), 'tarife.xlsx');
  return { body: form, headers: {} };
}

function renameBody(): { body: BodyInit; headers: Record<string, string> } {
  return {
    body: JSON.stringify({ title: 'Probe' }),
    headers: { 'Content-Type': 'application/json' },
  };
}

const OPERATIONS: readonly Operation[] = [
  { specKey: `GET ${SPEC_BASE}`, method: 'GET', suffix: '' },
  { specKey: `GET ${SPEC_BASE}/template`, method: 'GET', suffix: '/template' },
  { specKey: `POST ${SPEC_BASE}/import`, method: 'POST', suffix: '/import', body: importBody },
  { specKey: `DELETE ${SPEC_BASE}`, method: 'DELETE', suffix: '' },
  { specKey: `PATCH ${SPEC_BASE}`, method: 'PATCH', suffix: '', body: renameBody },
];

function request(
  operation: Operation,
  orgId: string,
  storeId: string,
  token: string | null,
): Request {
  const payload = operation.body?.();
  const headers: Record<string, string> = { ...payload?.headers };
  if (token !== null) headers['Authorization'] = bearer(token);
  return new Request(
    `http://local/v1/organizations/${orgId}/stores/${storeId}/${SEGMENT}${operation.suffix}`,
    {
      method: operation.method,
      headers,
      ...(payload === undefined ? {} : { body: payload.body }),
    },
  );
}

describe('own-shipping-tariff: route-layer authorization', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
    _resetRateLimitStoreForTests();
  });

  it('covers every own-shipping-tariff endpoint registered in the OpenAPI spec', () => {
    expect(registeredStoreOperations(SEGMENT)).toEqual(
      OPERATIONS.map((operation) => operation.specKey).sort(),
    );
  });

  it.each(OPERATIONS)(
    "$specKey: an Org A member using Org B's storeId gets 404 and Org B's tariff is untouched",
    async (operation) => {
      const userA = await createAuthenticatedTestUser();
      const orgA = await createOrganization();
      await createMembership(orgA.id, userA.id);
      const orgB = await createOrganization();
      const storeB = await createStore(orgB.id);
      await createOwnShippingTariffVersion(orgB.id, storeB.id, {
        version: 1,
        title: 'Org B',
        rows: [{ desi: 1, priceNet: '10.00' }],
      });

      const res = await app.request(request(operation, orgA.id, storeB.id, userA.accessToken));

      expect(res.status).toBe(404);
      expect(await problemCode(res)).toBe('NOT_FOUND');
      const versions = await prisma.ownShippingTariffVersion.findMany({
        where: { storeId: storeB.id },
      });
      expect(versions.map((v) => ({ org: v.organizationId, version: v.version }))).toEqual([
        { org: orgB.id, version: 1 },
      ]);
    },
  );

  it.each(OPERATIONS)('$specKey: a non-member of the org gets 403', async (operation) => {
    const outsider = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const store = await createStore(org.id);

    const res = await app.request(request(operation, org.id, store.id, outsider.accessToken));

    expect(res.status).toBe(403);
    expect(await problemCode(res)).toBe('FORBIDDEN');
    expect(await prisma.ownShippingTariffVersion.count({ where: { storeId: store.id } })).toBe(0);
  });

  it.each(OPERATIONS)('$specKey: a request with no auth token gets 401', async (operation) => {
    const org = await createOrganization();
    const store = await createStore(org.id);

    const res = await app.request(request(operation, org.id, store.id, null));

    expect(res.status).toBe(401);
    expect(await problemCode(res)).toBe('UNAUTHENTICATED');
  });

  it("never serves a version forged under the store with another org's id", async () => {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);
    const storeA = await createStore(orgA.id);
    const orgB = await createOrganization();
    await createOwnShippingTariffVersion(orgB.id, storeA.id, {
      version: 7,
      title: 'Forged',
      rows: [{ desi: 3, priceNet: '33.00' }],
    });
    const [list, template] = OPERATIONS;
    if (list === undefined || template === undefined) throw new Error('operations missing');

    const listRes = await app.request(request(list, orgA.id, storeA.id, userA.accessToken));
    const templateRes = await app.request(request(template, orgA.id, storeA.id, userA.accessToken));

    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toMatchObject({ version: null, rows: [] });
    expect(templateRes.status).toBe(200);
    const grid = await readWorkbookGrid(Buffer.from(await templateRes.arrayBuffer()), {
      sheet: { by: 'name', name: OWN_SHIPPING_TARIFF_LABELS.sheetName },
    });
    expect(grid[3]).toEqual([3, null]);
  });
});
