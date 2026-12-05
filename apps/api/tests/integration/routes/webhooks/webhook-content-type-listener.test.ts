/**
 * Trendyol order webhook receiver: a text/plain delivery over a real listener.
 *
 * webhook-content-type.test.ts drives the receiver through `app.request` with a
 * native Request. Production runs it behind @hono/node-server instead, whose
 * request object is built from the incoming Node message, so this file starts
 * the same app with the same `serve` options as src/index.ts on an ephemeral
 * port and POSTs with the global fetch. The listener lives only inside this
 * test process; no dev stack is involved.
 *
 * Two body shapes, because the 1 MB body limit takes a different branch for
 * each: a body with a Content-Length passes on the listener's own request
 * object, and a streamed (chunked) body is buffered and re-wrapped into a new
 * Request. Both must still be relabelled and persisted.
 *
 * Kept in its own file: `serve` replaces the global Request and Response with
 * the adapter's subclasses, which must not leak into the `app.request` cases.
 */
import type { AddressInfo } from 'node:net';

import { serve, type ServerType } from '@hono/node-server';
import { prisma } from '@pazarsync/db';
import { encryptCredentials, syncLog } from '@pazarsync/sync-core';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../../../src/app';
import { _resetRateLimitStoreForTests } from '../../../../src/middleware/rate-limit.middleware';
import { _resetWebhookAuthFailuresForTests } from '../../../../src/middleware/verify-trendyol-webhook.middleware';
import { ensureDbReachable, truncateAll } from '../../../helpers/db';
import { createOrganization } from '../../../helpers/factories';

const SUPPLIER_ID = '67676';
const WEBHOOK_USER = 'pazarsync-listen000000000';
const WEBHOOK_PASS = 'L'.repeat(43);
const SHIPMENT_PACKAGE_ID = 4934026901;
const RELABEL_EVENT = 'webhook.content-type-relabeled';

const ORDER_DATE_MS = Date.UTC(2026, 4, 19);
const LAST_MODIFIED_MS = Date.UTC(2026, 4, 20);

function makeWebhookPayload(): Record<string, unknown> {
  const supplierId = Number.parseInt(SUPPLIER_ID, 10);
  return {
    orderNumber: '11101228443',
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
        barcode: 'EAN13-LISTEN-001',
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
      name: 'Listener Store',
      platform: 'TRENDYOL',
      environment: 'PRODUCTION',
      externalAccountId: SUPPLIER_ID,
      credentials: encryptCredentials({ supplierId: SUPPLIER_ID, apiKey: 'k', apiSecret: 's' }),
      webhookId: 'trendyol-wh-listen',
      webhookSecret: encryptCredentials({ username: WEBHOOK_USER, password: WEBHOOK_PASS }),
      webhookActiveAt: new Date(),
    },
  });
  return { storeId: store.id };
}

function basicAuthHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

function isAddressInfo(value: string | AddressInfo | null): value is AddressInfo {
  return typeof value === 'object' && value !== null;
}

/** Start the app like src/index.ts does, on a port the OS picks. */
async function startListener(): Promise<{ server: ServerType; baseUrl: string }> {
  const app = createApp();
  let server: ServerType | undefined;
  await new Promise<void>((resolve) => {
    server = serve({ fetch: app.fetch, port: 0 }, () => resolve());
  });
  if (server === undefined) throw new Error('listener did not start');
  const address = server.address();
  if (!isAddressInfo(address)) throw new Error('listener has no TCP address');
  return { server, baseUrl: `http://127.0.0.1:${address.port}` };
}

async function stopListener(server: ServerType): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err === undefined ? resolve() : reject(err)));
  });
}

/** One-chunk stream of `text`: fetch sends it chunked, with no Content-Length. */
function streamOf(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

describe('Trendyol order webhook receiver: text/plain over a real listener', () => {
  let server: ServerType | undefined;
  let baseUrl = '';

  beforeAll(async () => {
    await ensureDbReachable();
    const listener = await startListener();
    server = listener.server;
    baseUrl = listener.baseUrl;
  });

  beforeEach(async () => {
    _resetRateLimitStoreForTests();
    _resetWebhookAuthFailuresForTests();
    await truncateAll();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    _resetRateLimitStoreForTests();
    _resetWebhookAuthFailuresForTests();
    if (server !== undefined) await stopListener(server);
  });

  it('a text/plain delivery with a Content-Length: 200 and one webhook_events row', async () => {
    const { storeId } = await setupStore();
    const infoSpy = vi.spyOn(syncLog, 'info');

    const res = await fetch(`${baseUrl}/v1/webhooks/orders/${storeId}`, {
      method: 'POST',
      headers: {
        Authorization: basicAuthHeader(WEBHOOK_USER, WEBHOOK_PASS),
        'Content-Type': 'text/plain',
      },
      body: JSON.stringify(makeWebhookPayload()),
    });

    expect(res.status).toBe(200);
    const events = await prisma.webhookEvent.findMany({ where: { storeId } });
    expect(events).toHaveLength(1);
    expect(events[0]?.platformOrderId).toBe(String(SHIPMENT_PACKAGE_ID));
    expect(infoSpy).toHaveBeenCalledWith(RELABEL_EVENT, {
      storeId,
      originalContentType: 'text/plain',
    });
  });

  it('a streamed text/plain delivery with no Content-Length: 200 and one webhook_events row', async () => {
    const { storeId } = await setupStore();
    const infoSpy = vi.spyOn(syncLog, 'info');

    // A stream body needs `duplex: 'half'`, which the DOM RequestInit type does
    // not declare yet; the intersection keeps it typed without a cast.
    const init: RequestInit & { duplex: 'half' } = {
      method: 'POST',
      headers: {
        Authorization: basicAuthHeader(WEBHOOK_USER, WEBHOOK_PASS),
        'Content-Type': 'text/plain',
      },
      body: streamOf(JSON.stringify(makeWebhookPayload())),
      duplex: 'half',
    };
    const res = await fetch(`${baseUrl}/v1/webhooks/orders/${storeId}`, init);

    expect(res.status).toBe(200);
    expect(await prisma.webhookEvent.count({ where: { storeId } })).toBe(1);
    expect(infoSpy).toHaveBeenCalledWith(RELABEL_EVENT, {
      storeId,
      originalContentType: 'text/plain',
    });
  });
});
