/**
 * Trendyol order webhook receiver: the request content type.
 *
 * The body is parsed as JSON whatever the Content-Type says. After Basic Auth
 * passes, a delivery with no Content-Type header, or with one hono's JSON
 * validator does not accept (text/plain, `application/json;` with a trailing
 * semicolon), is relabelled `application/json` and processed like any other
 * delivery; the relabel is logged. A content type hono already accepts (any
 * letter case, with or without a charset parameter) is left untouched. A body
 * that is not valid JSON is still dropped with 200 and no row, and a delivery
 * that fails Basic Auth never reaches the relabel.
 *
 * These cases go through `app.request` (a native Request). The same deliveries
 * over a real @hono/node-server listener live in
 * webhook-content-type-listener.test.ts.
 *
 * Runs in the default (deferred) intake mode: a processed delivery is a
 * persisted webhook_events row, with no in-request processing.
 */
import { prisma } from '@pazarsync/db';
import { encryptCredentials, syncLog, type LogContext } from '@pazarsync/sync-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../../../src/app';
import { _resetRateLimitStoreForTests } from '../../../../src/middleware/rate-limit.middleware';
import {
  WEBHOOK_AUTH_FAIL_MIN_COUNT,
  WEBHOOK_AUTH_FAIL_MIN_DURATION_MS,
  _backdateWebhookAuthFailureForTests,
  _resetWebhookAuthFailuresForTests,
} from '../../../../src/middleware/verify-trendyol-webhook.middleware';
import { ensureDbReachable, truncateAll } from '../../../helpers/db';
import { createOrganization } from '../../../helpers/factories';

const SUPPLIER_ID = '66666';
const WEBHOOK_USER = 'pazarsync-ctype000000000';
const WEBHOOK_PASS = 'C'.repeat(43);
const SHIPMENT_PACKAGE_ID = 4934026801;
const RELABEL_EVENT = 'webhook.content-type-relabeled';

const ORDER_DATE_MS = Date.UTC(2026, 4, 19);
const LAST_MODIFIED_MS = Date.UTC(2026, 4, 20);

function makeWebhookPayload(): Record<string, unknown> {
  const supplierId = Number.parseInt(SUPPLIER_ID, 10);
  return {
    orderNumber: '11101228442',
    shipmentPackageId: SHIPMENT_PACKAGE_ID,
    status: 'Delivered',
    orderDate: ORDER_DATE_MS,
    lastModifiedDate: LAST_MODIFIED_MS,
    agreedDeliveryDate: Date.UTC(2026, 4, 21),
    fastDelivery: false,
    micro: false,
    packageGrossAmount: 120,
    packageTotalPrice: 120,
    supplierId,
    lines: [
      {
        lineId: 1,
        sellerId: supplierId,
        barcode: 'EAN13-CTYPE-001',
        quantity: 1,
        lineUnitPrice: 120,
        lineGrossAmount: 120,
        lineSellerDiscount: 0,
        vatRate: 20,
        commission: 10,
      },
    ],
    packageHistories: [{ status: 'Delivered', createdDate: LAST_MODIFIED_MS }],
  };
}

async function setupStore(): Promise<{ storeId: string }> {
  const org = await createOrganization();
  const store = await prisma.store.create({
    data: {
      organizationId: org.id,
      name: 'Content Type Store',
      platform: 'TRENDYOL',
      environment: 'PRODUCTION',
      externalAccountId: SUPPLIER_ID,
      credentials: encryptCredentials({ supplierId: SUPPLIER_ID, apiKey: 'k', apiSecret: 's' }),
      webhookId: 'trendyol-wh-ctype',
      webhookSecret: encryptCredentials({ username: WEBHOOK_USER, password: WEBHOOK_PASS }),
      webhookActiveAt: new Date(),
    },
  });
  return { storeId: store.id };
}

function basicAuthHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

interface WebhookRequestOptions {
  /** Raw body text; the valid payload by default. */
  body?: string;
  /** Basic Auth password; the store's own by default. */
  password?: string;
}

/**
 * A delivery whose body is raw bytes. A string body would make `Request` add
 * `text/plain;charset=UTF-8` by itself; bytes carry no implicit content type, so
 * `contentType: null` really sends no Content-Type header.
 */
function webhookRequest(
  storeId: string,
  contentType: string | null,
  options: WebhookRequestOptions = {},
): Request {
  const headers = new Headers({
    Authorization: basicAuthHeader(WEBHOOK_USER, options.password ?? WEBHOOK_PASS),
  });
  if (contentType !== null) headers.set('Content-Type', contentType);
  const body = options.body ?? JSON.stringify(makeWebhookPayload());
  return new Request(`http://localhost/v1/webhooks/orders/${storeId}`, {
    method: 'POST',
    headers,
    body: new TextEncoder().encode(body),
  });
}

/** Every context the info spy recorded for the relabel event, in call order. */
function relabelContexts(spy: {
  mock: { calls: Array<[string, LogContext?]> };
}): Array<LogContext | undefined> {
  return spy.mock.calls.filter(([event]) => event === RELABEL_EVENT).map(([, ctx]) => ctx);
}

const app = createApp();

describe('Trendyol order webhook receiver: request content type', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    _resetRateLimitStoreForTests();
    _resetWebhookAuthFailuresForTests();
    await truncateAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(() => {
    _resetRateLimitStoreForTests();
    _resetWebhookAuthFailuresForTests();
  });

  it('(a) valid JSON body with no Content-Type header: relabelled, 200 and one webhook_events row', async () => {
    const { storeId } = await setupStore();
    const infoSpy = vi.spyOn(syncLog, 'info');
    const request = webhookRequest(storeId, null);
    expect(request.headers.get('content-type')).toBeNull();

    const res = await app.request(request);

    expect(res.status).toBe(200);
    const events = await prisma.webhookEvent.findMany({ where: { storeId } });
    expect(events).toHaveLength(1);
    expect(events[0]?.platformOrderId).toBe(String(SHIPMENT_PACKAGE_ID));
    expect(relabelContexts(infoSpy)).toEqual([{ storeId, originalContentType: null }]);
  });

  it.each([
    ['text/plain', 'text/plain'],
    ['application/json with a trailing semicolon', 'application/json;'],
  ])(
    '(b) valid JSON body sent as %s: relabelled, 200 and one webhook_events row',
    async (_label, contentType) => {
      const { storeId } = await setupStore();
      const infoSpy = vi.spyOn(syncLog, 'info');

      const res = await app.request(webhookRequest(storeId, contentType));

      expect(res.status).toBe(200);
      expect(await prisma.webhookEvent.count({ where: { storeId } })).toBe(1);
      expect(relabelContexts(infoSpy)).toEqual([{ storeId, originalContentType: contentType }]);
    },
  );

  it.each(['application/json', 'application/json; charset=utf-8', 'Application/JSON'])(
    '(c) content type %s is accepted by the JSON validator as is: 200, one webhook_events row, no relabel',
    async (contentType) => {
      const { storeId } = await setupStore();
      const infoSpy = vi.spyOn(syncLog, 'info');
      const errorSpy = vi.spyOn(syncLog, 'error');

      const res = await app.request(webhookRequest(storeId, contentType));

      expect(res.status).toBe(200);
      expect(await prisma.webhookEvent.count({ where: { storeId } })).toBe(1);
      expect(relabelContexts(infoSpy)).toEqual([]);
      expect(errorSpy).not.toHaveBeenCalledWith('webhook.payload-invalid', expect.anything());
    },
  );

  it('(d) logs a long original content type cut to 100 characters', async () => {
    const { storeId } = await setupStore();
    const infoSpy = vi.spyOn(syncLog, 'info');
    const longContentType = `text/plain; x=${'a'.repeat(300)}`;

    const res = await app.request(webhookRequest(storeId, longContentType));

    expect(res.status).toBe(200);
    expect(await prisma.webhookEvent.count({ where: { storeId } })).toBe(1);
    expect(relabelContexts(infoSpy)).toEqual([
      { storeId, originalContentType: longContentType.slice(0, 100) },
    ]);
  });

  it('(e) a text/plain body that is not JSON: 200 drop, no webhook_events row', async () => {
    const { storeId } = await setupStore();
    const errorSpy = vi.spyOn(syncLog, 'error');

    const res = await app.request(
      webhookRequest(storeId, 'text/plain', { body: '{ this is not valid json' }),
    );

    expect(res.status).toBe(200);
    expect(await prisma.webhookEvent.count({ where: { storeId } })).toBe(0);
    expect(errorSpy).toHaveBeenCalledWith(
      'webhook.request-malformed',
      expect.objectContaining({ status: 400 }),
    );
  });

  it('(f) wrong credentials with no Content-Type header: 401 before any relabel, and the sustained outage still nulls the stale secret', async () => {
    const { storeId } = await setupStore();
    const infoSpy = vi.spyOn(syncLog, 'info');
    const warnSpy = vi.spyOn(syncLog, 'warn');
    const wrongPassword = 'W'.repeat(43);

    for (let i = 0; i < WEBHOOK_AUTH_FAIL_MIN_COUNT; i += 1) {
      const res = await app.request(webhookRequest(storeId, null, { password: wrongPassword }));
      expect(res.status).toBe(401);
    }
    const beforeBackdate = await prisma.store.findUniqueOrThrow({ where: { id: storeId } });
    expect(beforeBackdate.webhookSecret).not.toBeNull();

    _backdateWebhookAuthFailureForTests(storeId, WEBHOOK_AUTH_FAIL_MIN_DURATION_MS);
    const healing = await app.request(webhookRequest(storeId, null, { password: wrongPassword }));
    expect(healing.status).toBe(401);

    const store = await prisma.store.findUniqueOrThrow({ where: { id: storeId } });
    expect(store.webhookSecret).toBeNull();
    expect(warnSpy).toHaveBeenCalledWith('webhook.credential-mismatch', {
      storeId,
      reason: 'mismatch',
    });
    expect(relabelContexts(infoSpy)).toEqual([]);
    expect(await prisma.webhookEvent.count({ where: { storeId } })).toBe(0);
  });
});
