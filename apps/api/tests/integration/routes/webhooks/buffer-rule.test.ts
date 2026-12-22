import { prisma } from '@pazarsync/db';
import { CostProfileType, ProfitRecomputeReason } from '@pazarsync/db/enums';
import { encryptCredentials } from '@pazarsync/sync-core';
import { getBusinessDayRange } from '@pazarsync/utils';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { createApp } from '../../../../src/app';
import { _resetRateLimitStoreForTests } from '../../../../src/middleware/rate-limit.middleware';
import { ensureDbReachable, truncateAll } from '../../../helpers/db';
import {
  COST_FIXTURE_EPOCH,
  createCostProfile,
  createMembership,
  createOrganization,
  createUserProfile,
} from '../../../helpers/factories';
import { purchaseCostRuleFrom } from '../../../helpers/profit-rule-cutovers';
import { ensureFeeDefinitions } from '../../../helpers/seed-fee-definitions';

/**
 * PR-B: webhook receiver Live Performance buffer rule.
 *
 * A cost-missing order (variant resolves, but no cost profile attached) is no
 * longer always hard-skipped. If its orderDate is TODAY (Europe/Istanbul) it is
 * written to live_performance_buffer (seller's grace window); an older orderDate
 * persists straight to orders PROFIT-EXCLUDED (spec 2026-06-12 — the cost
 * window is the order day, missing it is permanent). Unresolved variants route
 * the same way — cost_missing (spec 2026-06-11, no hard skip). Mirrors the
 * proven store/Basic-Auth setup from trendyol-orders.routes.test.ts.
 *
 * Runs under the INLINE escape hatch (WEBHOOK_INTAKE_INLINE='true', set in
 * beforeAll/afterAll). After Paket D §D6's permanent cutover (#460) the route
 * defaults to DEFERRED intake, so a fresh webhook does no in-request buffer/order
 * write. This suite's subject is the in-request buffer routing semantics, so it
 * opts into inline mode to keep exercising that contract with the least diff.
 */
const STORE_PLATFORM = 'TRENDYOL' as const;
const SUPPLIER_ID = '99999';
const WEBHOOK_USER = 'pazarsync-deadbeef00000000';
const WEBHOOK_PASS = 'A'.repeat(43);
const BARCODE_COST_MISSING = 'EAN13-BUF-001';

interface PayloadOverrides {
  shipmentPackageId?: number;
  orderNumber?: string;
  orderDate?: number;
  lastModifiedDate?: number;
  barcode?: string;
}

const MS_HOUR = 60 * 60 * 1000;

/**
 * A "today" orderDate as Trendyol actually sends it: GMT+3 (Istanbul
 * wall-clock-as-UTC). The receiver normalizes it back to the true instant, so we
 * encode noon Istanbul today (real noon + the +3h offset) — a `Date.now()` value
 * would drift into "yesterday" after normalization when the suite runs between
 * 00:00 and 03:00 Istanbul. Noon is 12h from either day boundary, so the
 * today/yesterday gate is deterministic regardless of run time.
 */
function todayOrderDateGmt3(): number {
  return getBusinessDayRange().start.getTime() + 15 * MS_HOUR;
}

function makeWebhookPayload(overrides: PayloadOverrides = {}) {
  const orderDate = overrides.orderDate ?? todayOrderDateGmt3();
  return {
    orderNumber: overrides.orderNumber ?? 'buf-ord-1',
    shipmentPackageId: overrides.shipmentPackageId ?? 700000001,
    status: 'Created',
    orderDate,
    lastModifiedDate: overrides.lastModifiedDate ?? orderDate,
    fastDelivery: false,
    micro: false,
    packageGrossAmount: 100,
    supplierId: Number.parseInt(SUPPLIER_ID, 10),
    lines: [
      {
        lineId: 1,
        sellerId: Number.parseInt(SUPPLIER_ID, 10),
        barcode: overrides.barcode ?? BARCODE_COST_MISSING,
        quantity: 1,
        lineUnitPrice: 100,
        lineGrossAmount: 100,
        lineSellerDiscount: 0,
        vatRate: 20,
        commission: 10,
      },
    ],
  };
}

/**
 * Store with webhook Basic-Auth creds + a COST-MISSING variant: the variant
 * resolves by barcode (the gap is the cost, not the variant) but has NO
 * costProfileLinks, so resolveOrderCalculability returns `cost_missing` —
 * the buffer trigger.
 */
async function setupStore(): Promise<{ orgId: string; storeId: string }> {
  const user = await createUserProfile();
  const org = await createOrganization();
  await createMembership(org.id, user.id);

  const store = await prisma.store.create({
    data: {
      organizationId: org.id,
      name: 'Buffer Test Store',
      platform: STORE_PLATFORM,
      environment: 'PRODUCTION',
      externalAccountId: SUPPLIER_ID,
      credentials: encryptCredentials({ supplierId: SUPPLIER_ID, apiKey: 'k', apiSecret: 's' }),
      webhookId: 'trendyol-wh-uuid-buf',
      webhookSecret: encryptCredentials({ username: WEBHOOK_USER, password: WEBHOOK_PASS }),
      webhookActiveAt: new Date(),
    },
  });

  const product = await prisma.product.create({
    data: {
      organizationId: org.id,
      storeId: store.id,
      platformContentId: BigInt(Math.floor(Math.random() * 1_000_000)),
      productMainId: `pm-${BARCODE_COST_MISSING}`,
      title: 'Cost-missing Product',
    },
  });
  await prisma.productVariant.create({
    data: {
      organizationId: org.id,
      storeId: store.id,
      productId: product.id,
      platformVariantId: BigInt(Math.floor(Math.random() * 1_000_000)),
      barcode: BARCODE_COST_MISSING,
      stockCode: `sk-${BARCODE_COST_MISSING}`,
      salePrice: '100',
      listPrice: '120',
      // no costProfileLinks → cost_missing
    },
  });

  return { orgId: org.id, storeId: store.id };
}

/**
 * Links an extra-expense profile (in force since the fixture epoch) to the store's
 * variant, so its only cost is an extra expense: costed before the purchase cost rule,
 * cost_missing under it.
 */
async function attachExtraExpenseOnly(orgId: string, storeId: string): Promise<void> {
  const variant = await prisma.productVariant.findFirstOrThrow({
    where: { organizationId: orgId, storeId, barcode: BARCODE_COST_MISSING },
    select: { id: true },
  });
  const profile = await createCostProfile(orgId, { storeId, type: CostProfileType.OTHER });
  await prisma.productVariantCostProfile.create({
    data: {
      organizationId: orgId,
      productVariantId: variant.id,
      profileId: profile.id,
      attachedAt: COST_FIXTURE_EPOCH,
    },
  });
}

function basicAuthHeader(user: string, pass: string): string {
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;
}

const app = createApp();
const authOk = basicAuthHeader(WEBHOOK_USER, WEBHOOK_PASS);

async function postWebhook(
  storeId: string,
  payload: unknown,
  authHeader: string,
): Promise<Response> {
  return app.request(`/v1/webhooks/orders/${storeId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: authHeader },
    body: JSON.stringify(payload),
  });
}

describe('POST /v1/webhooks/orders/:storeId — Live Performance buffer rule (PR-B)', () => {
  beforeAll(async () => {
    await ensureDbReachable();
    process.env['WEBHOOK_INTAKE_INLINE'] = 'true';
  });

  beforeEach(async () => {
    _resetRateLimitStoreForTests();
    await truncateAll();
    // Late-arrival cost-missing now persists to orders; the FeeDefinition seed keeps
    // the reference data complete for the profit engine.
    await ensureFeeDefinitions();
  });

  afterAll(() => {
    _resetRateLimitStoreForTests();
    delete process.env['WEBHOOK_INTAKE_INLINE'];
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("cost-missing + today's orderDate → writes a PENDING buffer entry", async () => {
    const { orgId, storeId } = await setupStore();

    const res = await postWebhook(
      storeId,
      makeWebhookPayload({ orderDate: todayOrderDateGmt3() }),
      authOk,
    );
    expect(res.status).toBe(200);

    const entries = await prisma.livePerformanceBuffer.findMany({ where: { storeId } });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.status).toBe('PENDING');
    expect(entries[0]!.organizationId).toBe(orgId);
    expect(entries[0]!.platformOrderId).toBe('700000001');
    expect(entries[0]!.platformOrderNumber).toBe('buf-ord-1');
  });

  it("an extra-expense-only variant on today's order writes a PENDING buffer entry under the purchase cost rule", async () => {
    const { orgId, storeId } = await setupStore();
    await attachExtraExpenseOnly(orgId, storeId);
    // The rule governs today: the cutover is today's Istanbul start.
    await purchaseCostRuleFrom(new Date());

    const res = await postWebhook(
      storeId,
      makeWebhookPayload({ shipmentPackageId: 700000020, orderNumber: 'buf-extra-rule' }),
      authOk,
    );
    expect(res.status).toBe(200);

    const entries = await prisma.livePerformanceBuffer.findMany({ where: { storeId } });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.status).toBe('PENDING');
    expect(entries[0]!.platformOrderId).toBe('700000020');
    expect(await prisma.order.count({ where: { storeId } })).toBe(0);
  });

  it("an extra-expense-only variant on today's order persists with profit before the cutover", async () => {
    const { orgId, storeId } = await setupStore();
    await attachExtraExpenseOnly(orgId, storeId);
    // The cutover is tomorrow's start: today's day ends exactly at it, so today keeps
    // the old rule and the extra expense is a cost.
    await purchaseCostRuleFrom(getBusinessDayRange().end);

    const res = await postWebhook(
      storeId,
      makeWebhookPayload({ shipmentPackageId: 700000021, orderNumber: 'buf-extra-before' }),
      authOk,
    );
    expect(res.status).toBe(200);

    expect(await prisma.livePerformanceBuffer.count({ where: { storeId } })).toBe(0);
    const order = await prisma.order.findFirstOrThrow({ where: { storeId } });
    expect(order.organizationId).toBe(orgId);
    expect(order.platformOrderId).toBe('700000021');
    expect(order.profitExcludedAt).toBeNull();
    expect(order.profitExclusionReason).toBeNull();
    // The write queues the recompute that prices it.
    const queued = await prisma.profitRecomputeRequest.findUnique({
      where: { orderId: order.id },
    });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
  });

  it('cost-missing + previous-day orderDate → persists PROFIT-EXCLUDED, no buffer write', async () => {
    const { orgId, storeId } = await setupStore();
    // Two days back: a past day is decided at intake only once it is settled (about two
    // minutes after midnight), so yesterday could flake right after 00:00.
    const pastDay = todayOrderDateGmt3() - 48 * MS_HOUR;

    const res = await postWebhook(
      storeId,
      makeWebhookPayload({
        shipmentPackageId: 700000002,
        orderNumber: 'buf-late',
        orderDate: pastDay,
      }),
      authOk,
    );
    expect(res.status).toBe(200);

    // Cost-window rule (Berkin 2026-11-03): the window closed with the cost still
    // missing, so the order is persisted PROFIT-EXCLUDED (LATE_UNCOSTED_ARRIVAL), no
    // buffer for past-day; the write still enqueues a recompute.
    expect(await prisma.livePerformanceBuffer.count({ where: { storeId } })).toBe(0);
    const order = await prisma.order.findFirstOrThrow({ where: { storeId } });
    expect(order.organizationId).toBe(orgId);
    expect(order.platformOrderId).toBe('700000002');
    expect(order.profitExcludedAt).not.toBeNull();
    expect(order.profitExclusionReason).toBe('LATE_UNCOSTED_ARRIVAL');
    const queued = await prisma.profitRecomputeRequest.findUnique({
      where: { orderId: order.id },
    });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
  });

  it('deferred katalog onarımı: katalogda olmayan barkod istek anında vendor sorgusu YAPMADAN eşleşmemiş satırla buffera düşer (D5)', async () => {
    const { storeId } = await setupStore();
    // D5: the request path no longer repairs the catalog (catalogRepair
    // 'deferred'), so the vendor is never called — the 60s variant-resolution
    // tick is the backstop. The spy is a tripwire: ANY vendor call fails here.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      throw new Error(`vendor must not be called in deferred mode: ${String(input)}`);
    });

    const res = await postWebhook(
      storeId,
      makeWebhookPayload({
        shipmentPackageId: 700000010,
        orderNumber: 'deferred-1',
        barcode: 'DEFERRED-NEW-1',
      }),
      authOk,
    );
    expect(res.status).toBe(200);
    // Zero vendor calls in the request path (R6 resolved).
    expect(fetchSpy).not.toHaveBeenCalled();
    // The barcode is NOT added to the catalog in-request…
    expect(
      await prisma.productVariant.count({ where: { storeId, barcode: 'DEFERRED-NEW-1' } }),
    ).toBe(0);
    // …the unmatched line still routes cost_missing → today → buffer (order always written).
    expect(await prisma.livePerformanceBuffer.count({ where: { storeId } })).toBe(1);
    expect(await prisma.order.count({ where: { storeId } })).toBe(0);
  });

  it('deferred katalog onarımı: vendor 401 dönecek olsa bile istek ona hiç dokunmaz — satır eşleşmeden buffera düşer (K6 → D5)', async () => {
    const { storeId } = await setupStore();
    // Previously (eager repair) a vendor 401 was tolerated mid-intake; now the
    // request never reaches the vendor at all, so there is nothing to tolerate.
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      throw new Error(`vendor must not be called in deferred mode: ${String(input)}`);
    });

    const res = await postWebhook(
      storeId,
      makeWebhookPayload({
        shipmentPackageId: 700000011,
        orderNumber: 'deferred-2',
        barcode: 'DEFERRED-GONE-2',
      }),
      authOk,
    );
    expect(res.status).toBe(200);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      await prisma.productVariant.count({ where: { storeId, barcode: 'DEFERRED-GONE-2' } }),
    ).toBe(0);
    expect(await prisma.livePerformanceBuffer.count({ where: { storeId } })).toBe(1);
  });

  it('duplicate webhook for the same package → P2002 dedupe, single buffer entry', async () => {
    const { storeId } = await setupStore();
    const today = todayOrderDateGmt3();
    const base = { shipmentPackageId: 700000003, orderNumber: 'buf-dup', orderDate: today };

    const r1 = await postWebhook(
      storeId,
      makeWebhookPayload({ ...base, lastModifiedDate: today }),
      authOk,
    );
    expect(r1.status).toBe(200);
    // Different lastModifiedDate → distinct WebhookEvent (no event dedupe), so the
    // request reaches the buffer branch again and the buffer composite unique dedupes.
    const r2 = await postWebhook(
      storeId,
      makeWebhookPayload({ ...base, lastModifiedDate: today + 1000 }),
      authOk,
    );
    expect(r2.status).toBe(200);

    expect(await prisma.livePerformanceBuffer.count({ where: { storeId } })).toBe(1);
  });

  it('unmatched variant + today → buffered like cost_missing (spec 2026-06-11)', async () => {
    const { storeId } = await setupStore();

    const res = await postWebhook(
      storeId,
      makeWebhookPayload({
        shipmentPackageId: 700000004,
        orderNumber: 'buf-novariant',
        barcode: 'UNKNOWN-BARCODE-XYZ',
      }),
      authOk,
    );
    expect(res.status).toBe(200);
    // The variant gap no longer hard-skips: today's order takes the buffer
    // route (revenue visible immediately; cost waits for resolution).
    expect(await prisma.livePerformanceBuffer.count({ where: { storeId } })).toBe(1);
    expect(await prisma.order.count({ where: { storeId } })).toBe(0);
  });
});
