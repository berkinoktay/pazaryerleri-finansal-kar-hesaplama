// Variant-resolution tick integration tests (variant-recovery PR-2).
//
// Real DB. The vendor side is the ONLY thing mocked (global.fetch spy):
// (1) local catalog match links without any vendor call;
// (2) a missing barcode is fetched from Trendyol with the targeted
//     single-barcode query and lands through the SAME products upsert
//     pipeline, then the line links + cost/profit re-entry fires;
// (3) a barcode the vendor does not know advances attempts + backoff.

import { randomUUID } from 'node:crypto';

import { Decimal } from 'decimal.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MockInstance } from 'vitest';

import { prisma } from '@pazarsync/db';
import type { Prisma } from '@pazarsync/db';
import { ProfitRecomputeReason } from '@pazarsync/db/enums';
import type { MappedOrder } from '@pazarsync/marketplace';
import { intakeOrder } from '@pazarsync/order-sync';
import { drainProfitRecomputeQueue } from '@pazarsync/profit';
import { encryptCredentials, syncLog } from '@pazarsync/sync-core';

import { processVariantResolution } from '../../src/handlers/variant-resolution';

import {
  createCostProfile,
  createMembership,
  createOrganization,
  createUserProfile,
} from '../../../../apps/api/tests/helpers/factories';
import { ensureDbReachable, truncateAll } from '../../../../apps/api/tests/helpers/db';
import { ensureFeeDefinitions } from '../../../../apps/api/tests/helpers/seed-fee-definitions';
import {
  approvedProductsResponse,
  jsonResponse,
  queriesBarcode,
} from '../../../../apps/api/tests/helpers/trendyol-fixtures';

const SANDBOX_BASE = 'https://stageapigw.trendyol.test';
const SUPPLIER_ID = '2738';

interface BuiltCtx {
  organizationId: string;
  storeId: string;
  orderId: string;
  /** One id per requested barcode, same order. */
  itemIds: string[];
  /** Convenience for the single-barcode callers. */
  itemId: string;
}

/** Org + SANDBOX store (real encrypted creds). */
async function buildStore(): Promise<{ organizationId: string; storeId: string }> {
  const user = await createUserProfile();
  const org = await createOrganization();
  await createMembership(org.id, user.id);

  const store = await prisma.store.create({
    data: {
      organizationId: org.id,
      name: 'Resolution Test Store',
      platform: 'TRENDYOL',
      environment: 'SANDBOX',
      externalAccountId: SUPPLIER_ID,
      credentials: encryptCredentials({ supplierId: SUPPLIER_ID, apiKey: 'k', apiSecret: 's' }),
      status: 'ACTIVE',
    },
  });
  return { organizationId: org.id, storeId: store.id };
}

/** Order with one unresolved (null-variant) item per barcode, in the given store. */
async function buildUnresolvedOrder(
  ctx: { organizationId: string; storeId: string },
  barcodes: string[],
): Promise<{ orderId: string; itemIds: string[] }> {
  const order = await prisma.order.create({
    data: {
      organizationId: ctx.organizationId,
      storeId: ctx.storeId,
      platformOrderId: `pkg-${randomUUID().slice(0, 8)}`,
      platformOrderNumber: `ord-${randomUUID().slice(0, 8)}`,
      orderDate: new Date(),
      status: 'PROCESSING',
      // GROSS konvansiyon: saleGross (KDV-dahil) + saleVat (= 120×20/120).
      saleGross: new Decimal('120.00'),
      saleVat: new Decimal('20.00'),
      listGross: new Decimal('120.00'),
      sellerDiscountGross: new Decimal('0.00'),
    },
  });

  const itemIds: string[] = [];
  for (const barcode of barcodes) {
    const item = await prisma.orderItem.create({
      data: {
        orderId: order.id,
        organizationId: ctx.organizationId,
        productVariantId: null,
        barcode,
        platformLineId: BigInt(Math.floor(Math.random() * 1_000_000)),
        quantity: 1,
        lineListGross: new Decimal('120.00'),
        lineSaleGross: new Decimal('120.00'),
        lineSellerDiscountGross: new Decimal('0.00'),
        saleVatRate: new Decimal('20.00'),
      },
    });
    itemIds.push(item.id);
  }
  return { orderId: order.id, itemIds };
}

/** Org + store + order with ONE unresolved item (the original single-barcode shape). */
async function buildUnresolvedScenario(barcode: string): Promise<BuiltCtx> {
  const storeCtx = await buildStore();
  const { orderId, itemIds } = await buildUnresolvedOrder(storeCtx, [barcode]);
  return { ...storeCtx, orderId, itemIds, itemId: itemIds[0]! };
}

const PAST_DAY_MS = 36 * 60 * 60 * 1000;

/** MappedOrder for the REAL intake path (single line, given barcode). */
function buildMappedOrder(args: {
  platformOrderId: string;
  orderDate: Date;
  barcode: string;
}): MappedOrder {
  return {
    platformOrderId: args.platformOrderId,
    platformOrderNumber: `ord-${args.platformOrderId}`,
    orderDate: args.orderDate,
    lastModifiedDate: args.orderDate,
    status: 'PROCESSING',
    dematerialized: false,
    packagePending: false,
    // GROSS konvansiyon: saleGross = packageTotalPrice (100); saleVat = 100 × 18/118.
    saleGross: '100.00',
    saleVat: '15.25',
    listGross: '100.00',
    sellerDiscountGross: '0.00',
    promotionDisplays: null,
    agreedDeliveryDate: null,
    actualDeliveryDate: null,
    actualShipDate: null,
    fastDelivery: false,
    fastDeliveryType: null,
    isExportSale: false,
    estimatedDeliveryStartDate: null,
    estimatedDeliveryEndDate: null,
    cargoProviderName: null,
    cargoTrackingNumber: null,
    cargoDeci: null,
    usesSellerCargoAgreement: false,
    platformCreatedBy: null,
    originShipmentDate: null,
    lines: [
      {
        barcode: args.barcode,
        quantity: 1,
        platformLineId: '6001',
        lineListGross: '100.00',
        lineSaleGross: '100.00',
        lineSellerDiscountGross: '0.00',
        saleVatRate: '18',
        commissionRate: '15',
        commissionKnown: true,
      },
    ],
  };
}

/**
 * Catalog variant for (storeId, barcode); optionally with an active cost profile
 * and a fixed variant id / platformVariantId.
 */
async function seedCatalogVariant(
  orgId: string,
  storeId: string,
  barcode: string,
  withCost: boolean,
  opts: { id?: string; platformVariantId?: bigint } = {},
): Promise<void> {
  const product = await prisma.product.create({
    data: {
      organizationId: orgId,
      storeId,
      platformContentId: BigInt(Math.floor(Math.random() * 1_000_000_000)),
      productMainId: `pm-${barcode}`,
      title: 'Resolution Catalog Product',
    },
  });
  const costLink = withCost
    ? {
        costProfileLinks: {
          create: {
            organizationId: orgId,
            profileId: (await createCostProfile(orgId, { amountGross: '48.00' })).id,
          },
        },
      }
    : {};
  await prisma.productVariant.create({
    data: {
      ...(opts.id !== undefined ? { id: opts.id } : {}),
      organizationId: orgId,
      storeId,
      productId: product.id,
      platformVariantId:
        opts.platformVariantId ?? BigInt(Math.floor(Math.random() * 1_000_000_000)),
      barcode,
      stockCode: `sk-${barcode}`,
      salePrice: '100',
      listPrice: '120',
      ...costLink,
    },
  });
}

/** PENDING buffer satırı (tek satır, verilen barkod), karşılığı katalogda YOK. */
async function seedBufferGap(
  ctx: { organizationId: string; storeId: string },
  platformOrderId: string,
  barcode: string,
): Promise<void> {
  await prisma.livePerformanceBuffer.create({
    data: {
      organizationId: ctx.organizationId,
      storeId: ctx.storeId,
      orderDate: new Date(),
      platformOrderId,
      platformOrderNumber: platformOrderId,
      rawPayload: {},
      mappedOrder: buildMappedOrder({
        platformOrderId,
        orderDate: new Date(),
        barcode,
      }) as unknown as Prisma.InputJsonValue,
      status: 'PENDING',
    },
  });
}

// approvedProductsResponse + jsonResponse: apps/api/tests/helpers/trendyol-fixtures
// (PR-2 terfisi — webhook eager-repair testleriyle paylaşılıyor).

describe('processVariantResolution', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
    await ensureFeeDefinitions();
    vi.stubEnv('TRENDYOL_SANDBOX_BASE_URL', SANDBOX_BASE);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it('enqueues the order when an unresolved item is linked to a variant', async () => {
    const ctx = await buildUnresolvedScenario('BC-LOCAL-1');
    await seedCatalogVariant(ctx.organizationId, ctx.storeId, 'BC-LOCAL-1', true);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('vendor must NOT be called when the local catalog already matches');
    });

    await processVariantResolution();

    expect(fetchSpy).not.toHaveBeenCalled();
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.productVariantId).not.toBeNull();
    // The link no longer captures a cost snapshot; it enqueues the order for the
    // recompute tick instead.
    const queued = await prisma.profitRecomputeRequest.findUnique({
      where: { orderId: ctx.orderId },
    });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
  });

  it('links a shared barcode to the lowest variant id', async () => {
    const ctx = await buildUnresolvedScenario('BC-SHARED-1');
    const lowVariantId = '00000000-0000-4000-8000-000000000001';
    const highVariantId = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
    // The HIGHER id is inserted first and carries the lower platformVariantId,
    // so an unordered lookup returns it by heap order and by the
    // (storeId, platformVariantId) index alike; only an explicit id order picks
    // the lower id (the variant the calculability gate in buildCalcCheckLines checks).
    await seedCatalogVariant(ctx.organizationId, ctx.storeId, 'BC-SHARED-1', true, {
      id: highVariantId,
      platformVariantId: 7_000n,
    });
    await seedCatalogVariant(ctx.organizationId, ctx.storeId, 'BC-SHARED-1', true, {
      id: lowVariantId,
      platformVariantId: 7_001n,
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('vendor must NOT be called when the local catalog already matches');
    });

    await processVariantResolution();

    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.productVariantId).toBe(lowVariantId);
  });

  it('fetches a missing barcode from the vendor, upserts the catalog row, and links', async () => {
    const ctx = await buildUnresolvedScenario('BC-VENDOR-2');

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-VENDOR-2')) {
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-VENDOR-2', 1)));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    await processVariantResolution();

    expect(
      await prisma.productVariant.count({
        where: { storeId: ctx.storeId, barcode: 'BC-VENDOR-2' },
      }),
    ).toBe(1);
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.productVariantId).not.toBeNull();
    // Attempts untouched on success — the row leaves the queue by linking.
    expect(item.variantResolutionAttempts).toBe(0);

    // Post-success idempotency: a second tick must not re-query the vendor
    // (the linked row left the queue via the productVariantId filter) and
    // must leave the row byte-identical.
    const fetchCallsAfterFirstTick = vi.mocked(globalThis.fetch).mock.calls.length;
    await processVariantResolution();
    expect(vi.mocked(globalThis.fetch).mock.calls.length).toBe(fetchCallsAfterFirstTick);
    const after = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(after.variantResolutionAttempts).toBe(0);
    expect(after.productVariantId).toBe(item.productVariantId);
  });

  it('vendor-missing (empty batch): order-item gets a FLAT ~24h deadline + a CatalogBarcodeMiss row', async () => {
    // Boş batch = vendor'da gerçekten yok (vendorMissing): order-item üstel
    // DEĞİL DÜZ ~24 saat backoff alır + "Trendyol'da yok" UI rozeti (tablo).
    const ctx = await buildUnresolvedScenario('BC-GONE-3');

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-GONE-3')) {
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-GONE-3', 0)));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    const beforeTick = Date.now();
    await processVariantResolution();

    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.productVariantId).toBeNull();
    expect(item.variantResolutionAttempts).toBe(1);
    // FLAT 24h, NOT exponential 5 min — the defining vendorMissing behavior.
    const delay = item.nextResolutionAt!.getTime() - beforeTick;
    expect(delay).toBeGreaterThanOrEqual(23 * 60 * 60_000);
    expect(delay).toBeLessThanOrEqual(25 * 60 * 60_000);

    // The order-line's "not on Trendyol" badge: a CatalogBarcodeMiss row exists.
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-GONE-3' } },
    });
    expect(miss.vendorMissing).toBe(true);
    expect(miss.organizationId).toBe(ctx.organizationId);
    const missDelay = miss.nextRetryAt!.getTime() - beforeTick;
    expect(missDelay).toBeGreaterThanOrEqual(23 * 60 * 60_000);
    expect(missDelay).toBeLessThanOrEqual(25 * 60 * 60_000);
  });

  it('vendor-missing on a barcode shared by two order items: ONE CatalogBarcodeMiss upsert (attempts=1), each item deferred once', async () => {
    // One barcode sitting on two order items in the same tick (here: two
    // separate orders) must upsert the table ONCE per barcode, not once per
    // line: attempts must not scale with the line count. If it did, the
    // buffer-gap repair would jump its first transient-failure retry to the
    // 24h cap.
    const ctx = await buildStore();
    const first = await buildUnresolvedOrder(ctx, ['BC-VM-DUP']);
    const second = await buildUnresolvedOrder(ctx, ['BC-VM-DUP']);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-VM-DUP')) {
        // Empty batch -> vendorMissing (the vendor genuinely does not know it).
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-VM-DUP', 0)));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    await processVariantResolution();

    // One shared barcode -> one vendor call.
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    // The table row is upserted ONCE for the shared barcode, not once per line.
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-VM-DUP' } },
    });
    expect(miss.vendorMissing).toBe(true);
    expect(miss.attempts).toBe(1);
    expect(miss.organizationId).toBe(ctx.organizationId);

    // Each order item still owns its own attempts + backoff (one per line).
    const items = await prisma.orderItem.findMany({
      where: { orderId: { in: [first.orderId, second.orderId] } },
    });
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.variantResolutionAttempts === 1)).toBe(true);
  });

  it('retriable (vendor throws): order-item gets the EXPONENTIAL curve and NO CatalogBarcodeMiss row', async () => {
    // Sorgu ATTI (geçici) = retriable: mevcut üstel eğri korunur ve tablo
    // YAZILMAZ — order-item kendi geçici-retry vadesini sahiplenir.
    const ctx = await buildUnresolvedScenario('BC-THROW-3');

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-THROW-3')) {
        // 401 → MarketplaceAuthError throw, fail-FAST (no 5xx retry/sleep loop);
        // ensure'un per-barkod catch'i bunu `retriable`'a sınıflar.
        return Promise.resolve(new Response('bad credentials', { status: 401 }));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    const beforeFirstTick = Date.now();
    await processVariantResolution();

    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.productVariantId).toBeNull();
    expect(item.variantResolutionAttempts).toBe(1);
    // First failure: deadline keyed off the OLD attempts value (0) → 5 min base.
    const firstDelay = item.nextResolutionAt!.getTime() - beforeFirstTick;
    expect(firstDelay).toBeGreaterThanOrEqual(4.5 * 60_000);
    expect(firstDelay).toBeLessThanOrEqual(5.5 * 60_000);
    // Retriable path never writes the table (transient retry lives on the item).
    expect(
      await prisma.catalogBarcodeMiss.count({
        where: { storeId: ctx.storeId, barcode: 'BC-THROW-3' },
      }),
    ).toBe(0);

    // A second tick BEFORE the backoff deadline must not touch the row again.
    await processVariantResolution();
    const untouched = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(untouched.variantResolutionAttempts).toBe(1);

    // Force the deadline into the past → second REAL failure doubles the
    // delay (5 min × 2¹ = 10 min) — pins the exponential growth.
    await prisma.orderItem.update({
      where: { id: ctx.itemId },
      data: { nextResolutionAt: new Date(Date.now() - 1000) },
    });
    const beforeSecondTick = Date.now();
    await processVariantResolution();
    const after = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(after.variantResolutionAttempts).toBe(2);
    const secondDelay = after.nextResolutionAt!.getTime() - beforeSecondTick;
    expect(secondDelay).toBeGreaterThanOrEqual(9 * 60_000);
    expect(secondDelay).toBeLessThanOrEqual(11 * 60_000);
  });

  it('full pipeline: late-arrival intake persists PROFIT-EXCLUDED and queues; the tick links the variant identity', async () => {
    const ctx = await buildStore();

    // REAL intake path (Berkin 2026-11-03): a past-day order with an unknown barcode
    // is cost-missing, so it is persisted PROFIT-EXCLUDED (LATE_UNCOSTED_ARRIVAL); the
    // write still enqueues a profit recompute.
    const outcome = await intakeOrder({
      storeId: ctx.storeId,
      organizationId: ctx.organizationId,
      mapped: buildMappedOrder({
        platformOrderId: 'feededup-1',
        orderDate: new Date(Date.now() - PAST_DAY_MS),
        barcode: 'BC-FEEDEDUP',
      }),
    });
    expect(outcome).toEqual({ kind: 'persisted', reason: 'late_uncosted_arrival' });
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: ctx.storeId, platformOrderId: 'feededup-1' },
    });
    expect(order.profitExcludedAt).not.toBeNull();
    expect(order.profitExclusionReason).toBe('LATE_UNCOSTED_ARRIVAL');
    const queued = await prisma.profitRecomputeRequest.findUnique({
      where: { orderId: order.id },
    });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);

    // Catalog catches up (variant + cost profile) → the resolution tick links the
    // variant identity onto the unresolved line. The order stays excluded: a cost
    // that arrives after the day never pulls an excluded order back into profit.
    await seedCatalogVariant(ctx.organizationId, ctx.storeId, 'BC-FEEDEDUP', true);
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('vendor must NOT be called — local catalog has the barcode');
    });

    await processVariantResolution();

    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
    expect(item.productVariantId).not.toBeNull(); // identity linked (visibility)
    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(after.profitExcludedAt).not.toBeNull(); // still excluded
    expect(after.profitExclusionReason).toBe('LATE_UNCOSTED_ARRIVAL');
  });

  it('PENDING buffer satırının bilinmeyen barkodu tick ile kataloğa onarılır (item bağlanmaz)', async () => {
    const ctx = await buildStore();
    // Buffer satırı: intake'in bugünkü cost_missing yazdığı şekil — mappedOrder
    // JSONB'sinde BC-BUF-REPAIR barkodlu tek satır, katalogda karşılığı yok.
    // Order item YOK — onarımın due-item kuyruğundan bağımsız koştuğunu kanıtlar.
    await prisma.livePerformanceBuffer.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        orderDate: new Date(),
        platformOrderId: 'buf-repair-1',
        platformOrderNumber: 'buf-repair-1',
        rawPayload: {},
        mappedOrder: buildMappedOrder({
          platformOrderId: 'buf-repair-1',
          orderDate: new Date(),
          barcode: 'BC-BUF-REPAIR',
        }) as unknown as Prisma.InputJsonValue,
        status: 'PENDING',
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-BUF-REPAIR')) {
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-BUF-REPAIR', 1)));
      }
      throw new Error(`beklenmeyen fetch: ${url}`);
    });

    await processVariantResolution();

    // Katalog onarıldı — satıcı artık maliyet profili ekleyebilir (attach →
    // flip → promote zinciri devralır). Item YOK ve yaratılmaz.
    expect(
      await prisma.productVariant.count({
        where: { storeId: ctx.storeId, barcode: 'BC-BUF-REPAIR' },
      }),
    ).toBe(1);
    expect(await prisma.orderItem.count()).toBe(0);
    const entry = await prisma.livePerformanceBuffer.findFirstOrThrow({
      where: { platformOrderId: 'buf-repair-1' },
    });
    expect(entry.status).toBe('PENDING'); // maliyet YOK → hâlâ bekliyor (doğru)
  });

  it('buffer-gap vendor-missing: writes a CatalogBarcodeMiss row (vendorMissing=true, ~24h nextRetryAt)', async () => {
    const ctx = await buildStore();
    await seedBufferGap(ctx, 'buf-vm-1', 'BC-BUF-VM');

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-BUF-VM')) {
        // Boş batch → vendorMissing.
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-BUF-VM', 0)));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    const beforeTick = Date.now();
    await processVariantResolution();

    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-BUF-VM' } },
    });
    expect(miss.vendorMissing).toBe(true);
    expect(miss.attempts).toBe(1);
    expect(miss.organizationId).toBe(ctx.organizationId);
    const delay = miss.nextRetryAt!.getTime() - beforeTick;
    expect(delay).toBeGreaterThanOrEqual(23 * 60 * 60_000);
    expect(delay).toBeLessThanOrEqual(25 * 60 * 60_000);
  });

  it('buffer-gap retriable: writes a CatalogBarcodeMiss row (vendorMissing=false, exponential nextRetryAt)', async () => {
    const ctx = await buildStore();
    await seedBufferGap(ctx, 'buf-rt-1', 'BC-BUF-RT');

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-BUF-RT')) {
        // 401 → throw (retriable), fail-FAST (no 5xx sleep loop).
        return Promise.resolve(new Response('bad credentials', { status: 401 }));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    const beforeTick = Date.now();
    await processVariantResolution();

    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-BUF-RT' } },
    });
    expect(miss.vendorMissing).toBe(false);
    expect(miss.attempts).toBe(1);
    // attempts=0 (yeni satır) → 5 dk taban üstel — DÜZ 24h DEĞİL.
    const delay = miss.nextRetryAt!.getTime() - beforeTick;
    expect(delay).toBeGreaterThanOrEqual(4.5 * 60_000);
    expect(delay).toBeLessThanOrEqual(5.5 * 60_000);
  });

  it('buffer-gap resolved: an existing CatalogBarcodeMiss row is deleted once the catalog catches up', async () => {
    const ctx = await buildStore();
    await seedBufferGap(ctx, 'buf-res-1', 'BC-BUF-RES');
    // Önceki tick'ten kalmış açık rozet (vadesi geçmiş → bu tick'te denenebilir).
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-BUF-RES',
        vendorMissing: true,
        attempts: 3,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-BUF-RES')) {
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-BUF-RES', 1)));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    await processVariantResolution();

    // Gap kapandı → rozet silindi; katalogda variant var.
    expect(
      await prisma.catalogBarcodeMiss.count({
        where: { storeId: ctx.storeId, barcode: 'BC-BUF-RES' },
      }),
    ).toBe(0);
    expect(
      await prisma.productVariant.count({
        where: { storeId: ctx.storeId, barcode: 'BC-BUF-RES' },
      }),
    ).toBe(1);
  });

  it('buffer-gap due-gating: a barcode whose CatalogBarcodeMiss nextRetryAt is in the future is skipped (no vendor call)', async () => {
    const ctx = await buildStore();
    await seedBufferGap(ctx, 'buf-future-1', 'BC-BUF-FUTURE');
    // Vadesi GELECEKTE bir rozet → bu tick atlamalı, vendor'a hiç çıkmamalı.
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-BUF-FUTURE',
        vendorMissing: true,
        attempts: 1,
        nextRetryAt: new Date(Date.now() + 12 * 60 * 60_000),
      },
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('vendor must NOT be called — barcode is not due yet');
    });

    await processVariantResolution();

    expect(fetchSpy).not.toHaveBeenCalled();
    // Rozet dokunulmadan kaldı (attempts artmadı, vade aynı).
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-BUF-FUTURE' } },
    });
    expect(miss.attempts).toBe(1);
  });

  it('links the identity and enqueues even for an order already marked excluded', async () => {
    const ctx = await buildStore();
    const { orderId } = await buildUnresolvedOrder(ctx, ['BC-FROZEN-1']);
    await prisma.order.update({
      where: { id: orderId },
      data: { profitExcludedAt: new Date(), profitExclusionReason: 'COST_DEADLINE_MISSED' },
    });
    await seedCatalogVariant(ctx.organizationId, ctx.storeId, 'BC-FROZEN-1', true);
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('vendor must not be called -- local catalog is populated');
    });

    await processVariantResolution();

    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId } });
    expect(item.productVariantId).not.toBeNull(); // identity linked (visibility)
    // The money-freeze branch is gone: an excluded order is enqueued like any other.
    const queued = await prisma.profitRecomputeRequest.findUnique({ where: { orderId } });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
  });

  it('enqueues on a partial link and again when the remaining line resolves', async () => {
    const ctx = await buildStore();
    const { orderId } = await buildUnresolvedOrder(ctx, ['BC-PART-A', 'BC-PART-B']);
    await seedCatalogVariant(ctx.organizationId, ctx.storeId, 'BC-PART-A', true);

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-PART-B')) {
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-PART-B', 0)));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    await processVariantResolution();

    const itemA = await prisma.orderItem.findFirstOrThrow({
      where: { orderId, barcode: 'BC-PART-A' },
    });
    const itemB = await prisma.orderItem.findFirstOrThrow({
      where: { orderId, barcode: 'BC-PART-B' },
    });
    expect(itemA.productVariantId).not.toBeNull();
    expect(itemB.productVariantId).toBeNull();
    expect(itemB.variantResolutionAttempts).toBe(1);
    // A single linked line is enough to enqueue the order; the drain decides
    // computability once every line is costed.
    const afterPartial = await prisma.profitRecomputeRequest.findUnique({ where: { orderId } });
    expect(afterPartial?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);

    // Drain the mark, then let the sibling resolve -> the order is enqueued again.
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId } })).toBe(0);

    await seedCatalogVariant(ctx.organizationId, ctx.storeId, 'BC-PART-B', true);
    await prisma.orderItem.update({
      where: { id: itemB.id },
      data: { nextResolutionAt: new Date(Date.now() - 1000) },
    });
    await processVariantResolution();
    const afterSibling = await prisma.profitRecomputeRequest.findUnique({ where: { orderId } });
    expect(afterSibling?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
  });

  it('per-store isolation: one store failing on the vendor neither blocks nor leaves the other hot-looping', async () => {
    const broken = await buildUnresolvedScenario('BC-BROKEN-X');
    const healthy = await buildUnresolvedScenario('BC-HEALTHY-Y');

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (queriesBarcode(url, 'BC-BROKEN-X')) {
        // 401 → MarketplaceAuthError: fail-FAST (5xx'in retry+sleep döngüsü
        // test timeout'una çarpar; izolasyon davranışı için throw yeterli).
        return Promise.resolve(new Response('bad credentials', { status: 401 }));
      }
      if (queriesBarcode(url, 'BC-HEALTHY-Y')) {
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-HEALTHY-Y', 1)));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    await processVariantResolution();

    // Healthy store linked despite the sibling store's 5xx.
    const healthyItem = await prisma.orderItem.findUniqueOrThrow({
      where: { id: healthy.itemId },
    });
    expect(healthyItem.productVariantId).not.toBeNull();
    // Broken store's items took a backoff (no 60s hot-loop, window vacated).
    const brokenItem = await prisma.orderItem.findUniqueOrThrow({ where: { id: broken.itemId } });
    expect(brokenItem.productVariantId).toBeNull();
    expect(brokenItem.variantResolutionAttempts).toBe(1);
    expect(brokenItem.nextResolutionAt!.getTime()).toBeGreaterThan(Date.now());
  });

  it('same barcode across two orders: ONE vendor call, BOTH items linked', async () => {
    const ctx = await buildStore();
    const first = await buildUnresolvedOrder(ctx, ['BC-DUP']);
    const second = await buildUnresolvedOrder(ctx, ['BC-DUP']);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-DUP')) {
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-DUP', 1)));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const items = await prisma.orderItem.findMany({
      where: { id: { in: [first.itemIds[0]!, second.itemIds[0]!] } },
    });
    expect(items).toHaveLength(2);
    expect(items.every((i) => i.productVariantId !== null)).toBe(true);
    expect(items.every((i) => i.variantResolutionAttempts === 0)).toBe(true);
  });

  // --- Tenant scope (plan PR-3b, Task 6) ---
  // Items are grouped by (organizationId, storeId) and every catalog, store and miss
  // table read or delete filters on the organization too. A mismatched pair (this
  // organization's order carrying another organization's store id) fails closed, and a
  // row whose store is this store's but whose organization is another one (the
  // database allows it) never stands in for this organization's row.

  it("never links an order item to another organization's variant", async () => {
    const own = await buildStore();
    const other = await buildStore();
    const { orderId, itemIds } = await buildUnresolvedOrder(
      { organizationId: own.organizationId, storeId: other.storeId },
      ['BC-FOREIGN-1'],
    );
    await seedCatalogVariant(other.organizationId, other.storeId, 'BC-FOREIGN-1', true);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('vendor must NOT be called for a mismatched organization/store pair');
    });

    await processVariantResolution();

    expect(fetchSpy).not.toHaveBeenCalled();
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: itemIds[0]! } });
    expect(item.productVariantId).toBeNull();
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId } })).toBe(0);
  });

  it("never queries the vendor with another organization's store for an order item", async () => {
    const own = await buildStore();
    const other = await buildStore();
    const { itemIds } = await buildUnresolvedOrder(
      { organizationId: own.organizationId, storeId: other.storeId },
      ['BC-FOREIGN-2'],
    );

    // Must never be called; a 401 (fail-fast, no retry sleep) keeps a regression from
    // timing out the tick instead of failing the assertion below.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(new Response('bad credentials', { status: 401 })));

    await processVariantResolution();

    expect(fetchSpy).not.toHaveBeenCalled();
    // The store load fails closed into the per-store catch, which writes a backoff.
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: itemIds[0]! } });
    expect(item.productVariantId).toBeNull();
    expect(item.variantResolutionAttempts).toBe(1);
  });

  it("clearing a linked barcode's miss row never deletes another organization's row in the same store", async () => {
    const ctx = await buildUnresolvedScenario('BC-CLEAR-FOREIGN');
    const other = await buildStore();
    await seedCatalogVariant(ctx.organizationId, ctx.storeId, 'BC-CLEAR-FOREIGN', true);
    // The miss table is unique on (store, barcode), so the row that tells the filters
    // apart carries this store's id and the other organization's id.
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: other.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-CLEAR-FOREIGN',
        vendorMissing: true,
        attempts: 1,
        nextRetryAt: new Date(Date.now() + 12 * 60 * 60_000),
      },
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('vendor must NOT be called when the local catalog already matches');
    });

    await processVariantResolution();

    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.productVariantId).not.toBeNull();
    expect(
      await prisma.catalogBarcodeMiss.count({
        where: {
          organizationId: other.organizationId,
          storeId: ctx.storeId,
          barcode: 'BC-CLEAR-FOREIGN',
        },
      }),
    ).toBe(1);
  });

  it('buffer-gap: a variant row of another organization in the same store does not hide the gap', async () => {
    const ctx = await buildStore();
    const other = await buildStore();
    await seedBufferGap(ctx, 'buf-foreign-1', 'BC-BUF-FOREIGN-1');
    await seedCatalogVariant(other.organizationId, ctx.storeId, 'BC-BUF-FOREIGN-1', false);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-BUF-FOREIGN-1')) {
        // Empty batch -> vendorMissing, so no catalog write runs against the foreign row.
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-BUF-FOREIGN-1', 0)));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-BUF-FOREIGN-1' } },
    });
    expect(miss.organizationId).toBe(ctx.organizationId);
    expect(miss.vendorMissing).toBe(true);
  });

  it("buffer-gap repair never queries the vendor with another organization's store", async () => {
    const own = await buildStore();
    const other = await buildStore();
    await seedBufferGap(
      { organizationId: own.organizationId, storeId: other.storeId },
      'buf-foreign-2',
      'BC-BUF-FOREIGN-2',
    );

    // Must never be called; a 401 (fail-fast, no retry sleep) keeps a regression from
    // timing out the tick instead of failing the assertion below.
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockImplementation(() => Promise.resolve(new Response('bad credentials', { status: 401 })));

    await processVariantResolution();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await prisma.catalogBarcodeMiss.count()).toBe(0);
  });

  it("buffer-gap: another organization's miss row in the same store neither gates nor is cleared by the repair", async () => {
    const ctx = await buildStore();
    const other = await buildStore();
    await seedBufferGap(ctx, 'buf-foreign-3', 'BC-BUF-FOREIGN-3');
    // Due in the future: it would gate the barcode if it were read as this
    // organization's row.
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: other.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-BUF-FOREIGN-3',
        vendorMissing: true,
        attempts: 1,
        nextRetryAt: new Date(Date.now() + 12 * 60 * 60_000),
      },
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-BUF-FOREIGN-3')) {
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-BUF-FOREIGN-3', 1)));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(
      await prisma.productVariant.count({
        where: {
          organizationId: ctx.organizationId,
          storeId: ctx.storeId,
          barcode: 'BC-BUF-FOREIGN-3',
        },
      }),
    ).toBe(1);
    expect(
      await prisma.catalogBarcodeMiss.count({
        where: {
          organizationId: other.organizationId,
          storeId: ctx.storeId,
          barcode: 'BC-BUF-FOREIGN-3',
        },
      }),
    ).toBe(1);
  });

  // --- Known vendor-missing deadline on the order-item path (plan PR-3b, Task 7) ---
  // A barcode the vendor confirmed missing has ONE clock: its CatalogBarcodeMiss row.
  // An order item of that barcode waits for the row's deadline instead of re-querying
  // Trendyol on its own schedule, and every item of the barcode shares that deadline.

  it('order-item path honours a future vendor-missing deadline: no vendor call, row untouched, item aligned to the row', async () => {
    const ctx = await buildUnresolvedScenario('BC-KNOWN-GONE');
    const seeded = await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-KNOWN-GONE',
        vendorMissing: true,
        attempts: 1,
        nextRetryAt: new Date(Date.now() + 12 * 60 * 60_000),
      },
    });

    // The vendor would confirm the barcode missing again; it must not be asked.
    const fetchSpy = spyVendorMissing('BC-KNOWN-GONE');

    await processVariantResolution();

    expect(fetchSpy).not.toHaveBeenCalled();
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({ where: { id: seeded.id } });
    expect(miss.attempts).toBe(1);
    expect(miss.nextRetryAt).toEqual(seeded.nextRetryAt);
    expect(miss.lastCheckedAt).toEqual(seeded.lastCheckedAt);
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.productVariantId).toBeNull();
    expect(item.variantResolutionAttempts).toBe(0);
    expect(item.nextResolutionAt).toEqual(seeded.nextRetryAt);
  });

  it('a new order between two ticks does not re-query a confirmed vendor-missing barcode', async () => {
    const ctx = await buildStore();
    const first = await buildUnresolvedOrder(ctx, ['BC-VM-TWICE']);
    const fetchSpy = spyVendorMissing('BC-VM-TWICE');

    await processVariantResolution();
    const second = await buildUnresolvedOrder(ctx, ['BC-VM-TWICE']);
    await processVariantResolution();

    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-VM-TWICE' } },
    });
    expect(miss.attempts).toBe(1);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const firstItem = await prisma.orderItem.findUniqueOrThrow({
      where: { id: first.itemIds[0]! },
    });
    const secondItem = await prisma.orderItem.findUniqueOrThrow({
      where: { id: second.itemIds[0]! },
    });
    expect(firstItem.variantResolutionAttempts).toBe(1);
    expect(secondItem.variantResolutionAttempts).toBe(0);
    expect(firstItem.nextResolutionAt).toEqual(miss.nextRetryAt);
    expect(secondItem.nextResolutionAt).toEqual(miss.nextRetryAt);
  });

  it('a due vendor-missing barcode is re-queried once and all its items share the new deadline', async () => {
    const ctx = await buildStore();
    const first = await buildUnresolvedOrder(ctx, ['BC-VM-DUE']);
    const second = await buildUnresolvedOrder(ctx, ['BC-VM-DUE']);
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-VM-DUE',
        vendorMissing: true,
        attempts: 1,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });
    const fetchSpy = spyVendorMissing('BC-VM-DUE');

    const beforeTick = Date.now();
    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-VM-DUE' } },
    });
    expect(miss.attempts).toBe(2);
    const delay = miss.nextRetryAt!.getTime() - beforeTick;
    expect(delay).toBeGreaterThanOrEqual(23 * 60 * 60_000);
    expect(delay).toBeLessThanOrEqual(25 * 60 * 60_000);
    const items = await prisma.orderItem.findMany({
      where: { id: { in: [first.itemIds[0]!, second.itemIds[0]!] } },
    });
    expect(items).toHaveLength(2);
    for (const item of items) {
      expect(item.variantResolutionAttempts).toBe(1);
      expect(item.nextResolutionAt).toEqual(miss.nextRetryAt);
    }
  });

  it('a local catalog match still links a gated barcode without a vendor call', async () => {
    const ctx = await buildUnresolvedScenario('BC-GATED-LOCAL');
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-GATED-LOCAL',
        vendorMissing: true,
        attempts: 1,
        nextRetryAt: new Date(Date.now() + 12 * 60 * 60_000),
      },
    });
    await seedCatalogVariant(ctx.organizationId, ctx.storeId, 'BC-GATED-LOCAL', true);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('vendor must NOT be called when the local catalog already matches');
    });

    await processVariantResolution();

    expect(fetchSpy).not.toHaveBeenCalled();
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.productVariantId).not.toBeNull();
    expect(
      await prisma.catalogBarcodeMiss.count({
        where: { storeId: ctx.storeId, barcode: 'BC-GATED-LOCAL' },
      }),
    ).toBe(0);
  });

  it('a barcode linked locally drops its miss row even when another barcode stays gated', async () => {
    const ctx = await buildStore();
    await buildUnresolvedOrder(ctx, ['BC-LOCAL-A', 'BC-GATED-B']);
    // A has a stale miss row but reached the catalog meanwhile; B is a confirmed
    // vendor-missing barcode whose deadline is still ahead.
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-LOCAL-A',
        vendorMissing: true,
        attempts: 1,
        nextRetryAt: new Date(Date.now() + 12 * 60 * 60_000),
      },
    });
    const gatedRow = await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-GATED-B',
        vendorMissing: true,
        attempts: 1,
        nextRetryAt: new Date(Date.now() + 12 * 60 * 60_000),
      },
    });
    await seedCatalogVariant(ctx.organizationId, ctx.storeId, 'BC-LOCAL-A', true);
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
      throw new Error('vendor must NOT be called: A links locally and B is gated');
    });

    await processVariantResolution();

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(
      await prisma.catalogBarcodeMiss.count({
        where: { storeId: ctx.storeId, barcode: 'BC-LOCAL-A' },
      }),
    ).toBe(0);
    const gatedAfter = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { id: gatedRow.id },
    });
    expect(gatedAfter.attempts).toBe(1);
    expect(gatedAfter.nextRetryAt).toEqual(gatedRow.nextRetryAt);
  });

  it('a miss row of this organization inserted concurrently gives the items its deadline, without the cross-organization warning', async () => {
    const ctx = await buildUnresolvedScenario('BC-MISS-RACE');
    // The row a concurrent writer of this organization inserted between this tick's
    // update and insert: the first update is made to find nothing, the insert then
    // skips on the (storeId, barcode) key.
    const concurrent = await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-MISS-RACE',
        vendorMissing: false,
        attempts: 1,
        nextRetryAt: new Date(Date.now() + 3 * 60 * 60_000),
      },
    });
    vi.spyOn(prisma.catalogBarcodeMiss, 'updateMany').mockResolvedValueOnce({ count: 0 });
    const warnSpy = vi.spyOn(syncLog, 'warn');
    const fetchSpy = spyVendorMissing('BC-MISS-RACE');

    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).not.toHaveBeenCalledWith('resolution.miss-row-skipped', expect.anything());
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.variantResolutionAttempts).toBe(1);
    expect(item.nextResolutionAt).toEqual(concurrent.nextRetryAt);
  });

  it("a vendor-missing row of another organization's store does not gate this store", async () => {
    const ctx = await buildUnresolvedScenario('BC-GATE-FOREIGN');
    const other = await buildStore();
    // Both shapes, each due in the future: a row in the other organization's own
    // store, and a row carrying this store's id stamped with the other organization
    // (the miss table is unique on store + barcode, so they can coexist).
    for (const storeId of [other.storeId, ctx.storeId]) {
      await prisma.catalogBarcodeMiss.create({
        data: {
          organizationId: other.organizationId,
          storeId,
          barcode: 'BC-GATE-FOREIGN',
          vendorMissing: true,
          attempts: 1,
          nextRetryAt: new Date(Date.now() + 12 * 60 * 60_000),
        },
      });
    }
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, 'BC-GATE-FOREIGN')) {
        return Promise.resolve(jsonResponse(approvedProductsResponse('BC-GATE-FOREIGN', 1)));
      }
      throw new Error(`unexpected fetch in test: ${url}`);
    });

    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.productVariantId).not.toBeNull();
    expect(
      await prisma.catalogBarcodeMiss.count({
        where: { organizationId: other.organizationId, barcode: 'BC-GATE-FOREIGN' },
      }),
    ).toBe(2);
  });

  it("a miss row in this store stamped with another organization is never updated by this organization's tick", async () => {
    const ctx = await buildUnresolvedScenario('BC-MISS-FOREIGN');
    const other = await buildStore();
    const foreign = await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: other.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-MISS-FOREIGN',
        vendorMissing: true,
        attempts: 1,
        nextRetryAt: new Date(Date.now() + 12 * 60 * 60_000),
      },
    });
    const fetchSpy = spyVendorMissing('BC-MISS-FOREIGN');

    const beforeTick = Date.now();
    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const after = await prisma.catalogBarcodeMiss.findUniqueOrThrow({ where: { id: foreign.id } });
    expect(after.organizationId).toBe(other.organizationId);
    expect(after.attempts).toBe(1);
    expect(after.nextRetryAt).toEqual(foreign.nextRetryAt);
    expect(after.lastCheckedAt).toEqual(foreign.lastCheckedAt);
    // The item still backs off on the flat vendor-missing curve.
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.variantResolutionAttempts).toBe(1);
    const delay = item.nextResolutionAt!.getTime() - beforeTick;
    expect(delay).toBeGreaterThanOrEqual(23 * 60 * 60_000);
    expect(delay).toBeLessThanOrEqual(25 * 60 * 60_000);
  });

  it("the same store id under two organizations in one tick does not back off the legitimate organization's items", async () => {
    const own = await buildStore();
    const other = await buildStore();
    const legit = await buildUnresolvedOrder(own, ['BC-TWO-ORGS']);
    // Mismatched pair: the other organization's order carrying this store's id.
    const mismatched = await buildUnresolvedOrder(
      { organizationId: other.organizationId, storeId: own.storeId },
      ['BC-TWO-ORGS'],
    );
    const fetchSpy = spyVendorMissing('BC-TWO-ORGS');

    const beforeTick = Date.now();
    await processVariantResolution();

    // Only the legitimate pair reaches the vendor.
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: own.storeId, barcode: 'BC-TWO-ORGS' } },
    });
    expect(miss.organizationId).toBe(own.organizationId);
    expect(miss.attempts).toBe(1);
    const legitItem = await prisma.orderItem.findUniqueOrThrow({
      where: { id: legit.itemIds[0]! },
    });
    expect(legitItem.variantResolutionAttempts).toBe(1);
    expect(legitItem.nextResolutionAt).toEqual(miss.nextRetryAt);
    // The mismatched pair fails closed into the per-store catch: the transient curve,
    // not the legitimate organization's vendor-missing deadline.
    const mismatchedItem = await prisma.orderItem.findUniqueOrThrow({
      where: { id: mismatched.itemIds[0]! },
    });
    expect(mismatchedItem.productVariantId).toBeNull();
    expect(mismatchedItem.variantResolutionAttempts).toBe(1);
    const mismatchedDelay = mismatchedItem.nextResolutionAt!.getTime() - beforeTick;
    expect(mismatchedDelay).toBeLessThanOrEqual(5.5 * 60_000);
  });

  // --- A transient failure never clears a confirmed vendor-missing verdict ---
  // The verdict is set by a successful "not found" answer and cleared only when the
  // marketplace returns the barcode; a transient failure moves the row's clock only.

  it('buffer-gap transient failure keeps a known vendorMissing=true and advances its clock', async () => {
    const ctx = await buildStore();
    await seedBufferGap(ctx, 'buf-vm-keep', 'BC-BUF-KEEP');
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-BUF-KEEP',
        vendorMissing: true,
        attempts: 3,
        lastCheckedAt: new Date(Date.now() - 60 * 60_000),
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });
    const fetchSpy = spyVendorUnauthorized('BC-BUF-KEEP');

    const beforeTick = Date.now();
    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-BUF-KEEP' } },
    });
    expect(miss.vendorMissing).toBe(true);
    expect(miss.attempts).toBe(4);
    expect(miss.lastCheckedAt.getTime()).toBeGreaterThanOrEqual(beforeTick);
    // Exponential from the row's attempts (5 min x 2^3 = 40 min), not the flat 24h.
    const delay = miss.nextRetryAt!.getTime() - beforeTick;
    expect(delay).toBeGreaterThanOrEqual(35 * 60_000);
    expect(delay).toBeLessThanOrEqual(45 * 60_000);
  });

  it('order-item transient failure leaves a due vendorMissing=true row untouched', async () => {
    const ctx = await buildUnresolvedScenario('BC-OI-KEEP');
    const seeded = await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-OI-KEEP',
        vendorMissing: true,
        attempts: 2,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });
    const fetchSpy = spyVendorUnauthorized('BC-OI-KEEP');

    const beforeTick = Date.now();
    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({ where: { id: seeded.id } });
    expect(miss.vendorMissing).toBe(true);
    expect(miss.attempts).toBe(2);
    expect(miss.nextRetryAt).toEqual(seeded.nextRetryAt);
    // The item owns its transient retry: attempts 0 -> 1, 5 min base.
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.productVariantId).toBeNull();
    expect(item.variantResolutionAttempts).toBe(1);
    const delay = item.nextResolutionAt!.getTime() - beforeTick;
    expect(delay).toBeGreaterThanOrEqual(4.5 * 60_000);
    expect(delay).toBeLessThanOrEqual(5.5 * 60_000);
  });

  it('a confirmed vendor-missing barcode stays gated after a transient failure in both paths', async () => {
    const ctx = await buildStore();
    await buildUnresolvedOrder(ctx, ['BC-BOTH-KEEP']);
    await seedBufferGap(ctx, 'buf-both-keep', 'BC-BOTH-KEEP');
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-BOTH-KEEP',
        vendorMissing: true,
        attempts: 2,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });
    const fetchSpy = spyVendorUnauthorized('BC-BOTH-KEEP');

    // Tick 1: the due barcode is queried by the order-item path and by the buffer
    // repair, and both fail transiently.
    await processVariantResolution();

    const afterFirstTick = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-BOTH-KEEP' } },
    });
    expect(afterFirstTick.vendorMissing).toBe(true);
    expect(afterFirstTick.nextRetryAt!.getTime()).toBeGreaterThan(Date.now());

    // Tick 2: a new order of the barcode is gated by the confirmed row's deadline.
    const second = await buildUnresolvedOrder(ctx, ['BC-BOTH-KEEP']);
    fetchSpy.mockClear();
    await processVariantResolution();

    expect(fetchSpy).not.toHaveBeenCalled();
    const secondItem = await prisma.orderItem.findUniqueOrThrow({
      where: { id: second.itemIds[0]! },
    });
    expect(secondItem.nextResolutionAt).toEqual(afterFirstTick.nextRetryAt);
  });

  it('a due unconfirmed row becomes confirmed when the vendor query finds no product', async () => {
    const ctx = await buildStore();
    await seedBufferGap(ctx, 'buf-vm-confirm', 'BC-BUF-CONFIRM');
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-BUF-CONFIRM',
        vendorMissing: false,
        attempts: 2,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });
    spyVendorMissing('BC-BUF-CONFIRM');

    const beforeTick = Date.now();
    await processVariantResolution();

    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-BUF-CONFIRM' } },
    });
    expect(miss.vendorMissing).toBe(true);
    expect(miss.attempts).toBe(3);
    const delay = miss.nextRetryAt!.getTime() - beforeTick;
    expect(delay).toBeGreaterThanOrEqual(23 * 60 * 60_000);
    expect(delay).toBeLessThanOrEqual(25 * 60 * 60_000);
  });

  it('buffer-gap: a barcode the vendor returned but the catalog did not save clears a due vendorMissing=true row', async () => {
    const ctx = await buildStore();
    await seedBufferGap(ctx, 'buf-present', 'BC-BUF-PRESENT');
    await seedReturnedButUnsaved(ctx, 'BC-BUF-PRESENT');
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-BUF-PRESENT',
        vendorMissing: true,
        attempts: 1,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });
    const fetchSpy = spyVendorReturns('BC-BUF-PRESENT');

    const beforeTick = Date.now();
    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    // Still a gap for this organization: the catalog did not save the variant.
    expect(
      await prisma.productVariant.count({
        where: {
          organizationId: ctx.organizationId,
          storeId: ctx.storeId,
          barcode: 'BC-BUF-PRESENT',
        },
      }),
    ).toBe(0);
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-BUF-PRESENT' } },
    });
    expect(miss.vendorMissing).toBe(false);
    expect(miss.attempts).toBe(2);
    // Exponential from the row's attempts (5 min x 2^1 = 10 min), not the flat 24h.
    const delay = miss.nextRetryAt!.getTime() - beforeTick;
    expect(delay).toBeGreaterThanOrEqual(9 * 60_000);
    expect(delay).toBeLessThanOrEqual(11 * 60_000);
  });

  it('order-item path: a barcode the vendor returned but the catalog did not save clears a due vendorMissing=true row and leaves its clock', async () => {
    const ctx = await buildUnresolvedScenario('BC-OI-PRESENT');
    await seedReturnedButUnsaved(ctx, 'BC-OI-PRESENT');
    const seeded = await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-OI-PRESENT',
        vendorMissing: true,
        attempts: 2,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });
    const fetchSpy = spyVendorReturns('BC-OI-PRESENT');

    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({ where: { id: seeded.id } });
    expect(miss.vendorMissing).toBe(false);
    expect(miss.attempts).toBe(2);
    expect(miss.nextRetryAt).toEqual(seeded.nextRetryAt);
    expect(miss.lastCheckedAt).toEqual(seeded.lastCheckedAt);
    const item = await prisma.orderItem.findUniqueOrThrow({ where: { id: ctx.itemId } });
    expect(item.productVariantId).toBeNull();
    expect(item.variantResolutionAttempts).toBe(1);
  });

  it('buffer-gap transient failure leaves an unconfirmed row unconfirmed and advances its clock', async () => {
    const ctx = await buildStore();
    await seedBufferGap(ctx, 'buf-unconfirmed', 'BC-BUF-UNCONFIRMED');
    await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: ctx.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-BUF-UNCONFIRMED',
        vendorMissing: false,
        attempts: 2,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });
    const fetchSpy = spyVendorUnauthorized('BC-BUF-UNCONFIRMED');

    const beforeTick = Date.now();
    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const miss = await prisma.catalogBarcodeMiss.findUniqueOrThrow({
      where: { storeId_barcode: { storeId: ctx.storeId, barcode: 'BC-BUF-UNCONFIRMED' } },
    });
    expect(miss.vendorMissing).toBe(false);
    expect(miss.attempts).toBe(3);
    // Exponential from the row's attempts (5 min x 2^2 = 20 min).
    const delay = miss.nextRetryAt!.getTime() - beforeTick;
    expect(delay).toBeGreaterThanOrEqual(18 * 60_000);
    expect(delay).toBeLessThanOrEqual(22 * 60_000);
  });

  it("order-item path: clearing a returned barcode's stale verdict never touches another organization's row in this store", async () => {
    const ctx = await buildUnresolvedScenario('BC-OI-FOREIGN-PRESENT');
    await seedReturnedButUnsaved(ctx, 'BC-OI-FOREIGN-PRESENT');
    const other = await buildStore();
    const foreign = await prisma.catalogBarcodeMiss.create({
      data: {
        organizationId: other.organizationId,
        storeId: ctx.storeId,
        barcode: 'BC-OI-FOREIGN-PRESENT',
        vendorMissing: true,
        attempts: 2,
        nextRetryAt: new Date(Date.now() - 1000),
      },
    });
    const fetchSpy = spyVendorReturns('BC-OI-FOREIGN-PRESENT');

    await processVariantResolution();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const after = await prisma.catalogBarcodeMiss.findUniqueOrThrow({ where: { id: foreign.id } });
    expect(after.organizationId).toBe(other.organizationId);
    expect(after.vendorMissing).toBe(true);
    expect(after.attempts).toBe(2);
    expect(after.nextRetryAt).toEqual(foreign.nextRetryAt);
    expect(after.lastCheckedAt).toEqual(foreign.lastCheckedAt);
  });
});

/** Fetch spy: the vendor answers an empty approved batch for `barcode`; any other call throws. */
function spyVendorMissing(barcode: string): MockInstance<typeof fetch> {
  return vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
    const url = String(input);
    if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, barcode)) {
      return Promise.resolve(jsonResponse(approvedProductsResponse(barcode, 0)));
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  });
}

/**
 * Fetch spy: the vendor answers 401 for `barcode` (a transient failure that fails fast,
 * without the 5xx retry sleep); any other call throws.
 */
function spyVendorUnauthorized(barcode: string): MockInstance<typeof fetch> {
  return vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
    const url = String(input);
    if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, barcode)) {
      return Promise.resolve(new Response('bad credentials', { status: 401 }));
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  });
}

/** Fetch spy: the vendor returns one approved product for `barcode`; any other call throws. */
function spyVendorReturns(barcode: string): MockInstance<typeof fetch> {
  return vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
    const url = String(input);
    if (url.startsWith(SANDBOX_BASE) && queriesBarcode(url, barcode)) {
      return Promise.resolve(jsonResponse(approvedProductsResponse(barcode, 1)));
    }
    throw new Error(`unexpected fetch in test: ${url}`);
  });
}

/** The variant id approvedProductsResponse gives its first product's variant. */
const FIRST_VENDOR_VARIANT_ID = 7_000_000n;

/**
 * Makes the vendor's answer for `barcode` "returned but not saved" for `ctx`'s
 * organization: another organization's variant row in this store holds the variant id
 * the vendor returns, so the catalog upsert lands on that row and the barcode stays
 * unknown to `ctx`'s organization (the local probe and the gap are organization-scoped).
 */
async function seedReturnedButUnsaved(
  ctx: { organizationId: string; storeId: string },
  barcode: string,
): Promise<void> {
  const other = await buildStore();
  await seedCatalogVariant(other.organizationId, ctx.storeId, barcode, false, {
    platformVariantId: FIRST_VENDOR_VARIANT_ID,
  });
}
