// Integration test: orders sync handler (BUG #9 stream endpoint).
//
// Drives the chunk loop with a mocked Trendyol `getShipmentPackagesStream`
// response and verifies:
//   1. Order rows created (GROSS convention: saleGross, saleVat, listGross,
//      sellerDiscountGross, agreedDeliveryDate, fastDelivery, isExportSale, platformOrderNumber)
//   2. OrderItem rows created with gross columns (lineListGross/lineSaleGross/
//      lineSellerDiscountGross/saleVatRate) + the raw orderCommissionRatePct
//   3. Variant lookup by barcode (or null for unmatched)
//   4. Idempotency (re-sync same page → no duplicates)
//   5. Profit recompute enqueue on every order write
//   6. Stream cursor advance within a chunk (hasMore + nextCursor)
//   7. Chunk transition (hasMore=false → chunkIndex+1, streamCursor=null)
//   8. Window contract — 14-day per-call cap (vendor enforced)

import { Decimal } from 'decimal.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '@pazarsync/db';
import {
  BaremTier,
  ProductVariantStatus,
  ProfitLineType,
  ProfitRecomputeReason,
  ProfitStatementView,
  ProfitStatus,
} from '@pazarsync/db/enums';
import type {
  MappedOrder,
  TrendyolOrdersStreamResponse,
  TrendyolShipmentPackage,
} from '@pazarsync/marketplace';
import { drainProfitRecomputeQueue } from '@pazarsync/profit';
import { encryptCredentials } from '@pazarsync/sync-core';
import type { OrdersStreamWindowCursor } from '@pazarsync/sync-core';
import { getBusinessDayRange } from '@pazarsync/utils';

import {
  computeStreamChunkCount,
  processOrdersChunk,
  STREAM_CHUNK_DAYS,
  upsertOrderWithSnapshot,
} from '../../src/handlers/orders';

import {
  COST_FIXTURE_EPOCH,
  createCostProfile,
  createMembership,
  createOrganization,
  createTestCarrierWithVersions,
  createUserProfile,
} from '../../../../apps/api/tests/helpers/factories';
import { ensureDbReachable, truncateAll } from '../../../../apps/api/tests/helpers/db';
import { ensureFeeDefinitions } from '../../../../apps/api/tests/helpers/seed-fee-definitions';
import { clearSellerInputHistory } from '../../../../apps/api/tests/helpers/seller-input-history';
import {
  approvedProductsResponse,
  queriesBarcode,
} from '../../../../apps/api/tests/helpers/trendyol-fixtures';

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ORIGINAL_ENV = process.env;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

// Test order dates fall after FeeDefinition seed `effectiveFrom`
// (2026-05-18), otherwise the profit drain's `resolveFeeDefinition` rejects them.
const ORDER_DATE_MS = Date.UTC(2026, 4, 19); // 2026-05-19
const AGREED_DATE_MS = Date.UTC(2026, 4, 20);
const DELIVERED_DATE_MS = Date.UTC(2026, 4, 20, 12);
const LAST_MODIFIED_MS = Date.UTC(2026, 4, 20, 13);

const MS_HOUR = 60 * 60 * 1000;
const MS_MINUTE = 60 * 1000;

/**
 * A "today" orderDate as Trendyol sends it: GMT+3 (Istanbul wall-clock-as-UTC),
 * which the mapper normalizes back to the true instant. Encode noon Istanbul today
 * (real noon + the +3h offset) so the today→buffer gate is deterministic — a raw
 * `Date.now()` would normalize into "yesterday" when the suite runs between 00:00
 * and 03:00 Istanbul.
 */
function todayOrderDateGmt3(): number {
  return getBusinessDayRange().start.getTime() + 15 * MS_HOUR;
}

function makeShipmentPackage(
  overrides: Partial<TrendyolShipmentPackage> = {},
): TrendyolShipmentPackage {
  return {
    orderNumber: '11101228439',
    shipmentPackageId: 3734026895,
    status: 'Delivered',
    orderDate: ORDER_DATE_MS,
    lastModifiedDate: LAST_MODIFIED_MS,
    agreedDeliveryDate: AGREED_DATE_MS,
    fastDelivery: false,
    micro: false,
    // GROSS konvansiyon: paket toplamları doğrudan saleGross/listGross/
    // sellerDiscountGross'a yazılır. İndirimsiz: packageTotalPrice = packageGrossAmount.
    packageGrossAmount: 120,
    packageSellerDiscount: 0,
    packageTotalPrice: 120,
    lines: [
      {
        lineId: 1,
        barcode: 'EAN13-ORD-001',
        quantity: 1,
        lineUnitPrice: 120,
        lineGrossAmount: 120,
        lineSellerDiscount: 0,
        vatRate: 20,
        commission: 10,
      },
    ],
    packageHistories: [{ status: 'Delivered', createdDate: DELIVERED_DATE_MS }],
    ...overrides,
  };
}

function makeStreamResponse(args: {
  hasMore: boolean;
  nextCursor: string | null;
  content: TrendyolShipmentPackage[];
}): TrendyolOrdersStreamResponse {
  return {
    hasMore: args.hasMore,
    nextCursor: args.nextCursor,
    size: args.content.length,
    content: args.content,
  };
}

/**
 * A minimal single-line MappedOrder for the direct-call upsert tests (phase 3B
 * queue + snapshot + raw-rate behavior). orderDate is a fixed past day so the fee
 * definitions and cost versions the drain tests seed are already effective.
 */
function buildDirectMapped(over: {
  platformOrderId: string;
  barcode: string;
  status?: MappedOrder['status'];
  lastModifiedDate: Date;
  commissionKnown?: boolean;
  commissionRate?: string;
}): MappedOrder {
  return {
    platformOrderId: over.platformOrderId,
    platformOrderNumber: `TY-${over.platformOrderId}`,
    orderDate: new Date('2026-05-19T10:00:00Z'),
    lastModifiedDate: over.lastModifiedDate,
    status: over.status ?? 'PROCESSING',
    dematerialized: false,
    packagePending: false,
    saleGross: '120.00',
    saleVat: '20.00',
    listGross: '120.00',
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
    platformCreatedBy: 'order-creation',
    originShipmentDate: null,
    lines: [
      {
        barcode: over.barcode,
        quantity: 1,
        platformLineId: '9000001',
        lineListGross: '120.00',
        lineSaleGross: '120.00',
        lineSellerDiscountGross: '0.00',
        saleVatRate: '20',
        commissionRate: over.commissionRate ?? '10',
        commissionKnown: over.commissionKnown ?? true,
      },
    ],
  };
}

async function setupStoreAndSyncLog(barcodes: string[] = [], opts: { storeCreatedAt?: Date } = {}) {
  const user = await createUserProfile();
  const org = await createOrganization();
  await createMembership(org.id, user.id);
  const store = await prisma.store.create({
    data: {
      organizationId: org.id,
      name: 'Orders Test Store',
      platform: 'TRENDYOL',
      environment: 'PRODUCTION',
      externalAccountId: '2738',
      // Default backdated 100d so the multi-chunk suite (backfill=90) reproduces
      // the 7-chunk / 14-day-window behavior these tests assert. Forward-only
      // tests pass an explicit recent createdAt.
      createdAt: opts.storeCreatedAt ?? new Date(Date.now() - 100 * MS_PER_DAY),
      credentials: encryptCredentials({
        supplierId: '2738',
        apiKey: 'test-key',
        apiSecret: 'test-secret',
      }),
    },
  });

  // PR-B calculability gate: a seeded variant must carry a cost profile or the
  // handler hard-skips its order. One profile per store, linked to each variant since
  // COST_FIXTURE_EPOCH, so the cost is in force for any order date (plan PR-3b).
  const costProfile = barcodes.length > 0 ? await createCostProfile(org.id) : null;
  for (const barcode of barcodes) {
    const product = await prisma.product.create({
      data: {
        organizationId: org.id,
        storeId: store.id,
        platformContentId: BigInt(Math.floor(Math.random() * 1_000_000)),
        productMainId: `pm-${barcode}`,
        title: `Product ${barcode}`,
      },
    });
    await prisma.productVariant.create({
      data: {
        organizationId: org.id,
        storeId: store.id,
        productId: product.id,
        platformVariantId: BigInt(Math.floor(Math.random() * 1_000_000)),
        barcode,
        stockCode: `sk-${barcode}`,
        salePrice: '100',
        listPrice: '120',
        ...(costProfile !== null
          ? {
              costProfileLinks: {
                create: {
                  organizationId: org.id,
                  profileId: costProfile.id,
                  attachedAt: COST_FIXTURE_EPOCH,
                },
              },
            }
          : {}),
      },
    });
  }

  const log = await prisma.syncLog.create({
    data: {
      organizationId: org.id,
      storeId: store.id,
      syncType: 'ORDERS',
      status: 'RUNNING',
      startedAt: new Date(),
    },
  });

  return { org, store, log };
}

describe('processOrdersChunk — stream endpoint (BUG #9)', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    // Multi-chunk suite: 90d backfill + 100d-old store ⇒ ceil(90/14)=7 chunks,
    // 14-day windows — the behavior these chunk-mechanics tests assert.
    process.env = { ...ORIGINAL_ENV, SYNC_HISTORICAL_BACKFILL_DAYS: '90' };
    await truncateAll();
    // The profit drain resolves its fee definitions (PSF, stoppage, ...) from these rows.
    await ensureFeeDefinitions();
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    vi.restoreAllMocks();
  });

  it('happy path: upserts Order + OrderItem with NEW convention; advances to next chunk', async () => {
    const { store, log } = await setupStoreAndSyncLog(['EAN13-ORD-001']);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({
          hasMore: false,
          nextCursor: null,
          content: [makeShipmentPackage()],
        }),
      ),
    );

    const result = await processOrdersChunk({ syncLog: log, cursor: null });

    // hasMore=false on chunk 0 → continue with chunkIndex=1 (not done yet —
    // multi-chunk backfill, chunkCount=7).
    expect(result.kind).toBe('continue');
    if (result.kind !== 'continue') return;
    const cursor = result.cursor as OrdersStreamWindowCursor;
    expect(cursor.kind).toBe('stream-window');
    expect(cursor.chunkIndex).toBe(1);
    expect(cursor.streamCursor).toBeNull();

    const orders = await prisma.order.findMany({ where: { storeId: store.id } });
    expect(orders).toHaveLength(1);

    const order = orders[0]!;
    expect(order.platformOrderId).toBe('3734026895');
    expect(order.platformOrderNumber).toBe('11101228439');
    expect(order.status).toBe('DELIVERED');
    // GROSS: saleGross = packageTotalPrice (120); saleVat = 120 × 20/120 = 20.
    expect(new Decimal(order.saleGross!).toString()).toBe('120');
    expect(new Decimal(order.saleVat!).toString()).toBe('20');
    expect(new Decimal(order.listGross!).toString()).toBe('120');
    expect(new Decimal(order.sellerDiscountGross!).toString()).toBe('0');
    expect(order.agreedDeliveryDate?.getTime()).toBe(AGREED_DATE_MS);
    expect(order.actualDeliveryDate?.getTime()).toBe(DELIVERED_DATE_MS);
    // deliveredOnTime is now derived from agreed vs actual + persisted (was always
    // null before this fix). Assert the computed relationship, not a hardcoded bool.
    expect(order.deliveredOnTime).toBe(DELIVERED_DATE_MS <= AGREED_DATE_MS);
    expect(order.fastDelivery).toBe(false);
    // Phase 3B: the order write enqueues a profit recompute; nothing is estimated inline.
    const queued = await prisma.profitRecomputeRequest.findUnique({
      where: { orderId: order.id },
    });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);

    const items = await prisma.orderItem.findMany({ where: { orderId: order.id } });
    expect(items).toHaveLength(1);
    const item = items[0]!;
    // GROSS: lineSaleGross = lineGrossAmount × qty (120). Only the raw line rate is
    // stored; the engine computes the commission itself.
    expect(new Decimal(item.lineSaleGross).toString()).toBe('120');
    expect(new Decimal(item.lineListGross).toString()).toBe('120');
    expect(new Decimal(item.lineSellerDiscountGross).toString()).toBe('0');
    expect(item.orderCommissionRatePct?.toString()).toBe('10');
  });

  it('stream page with a zero-id (Awaiting) package next to a normal one → only the normal one persists', async () => {
    const { store, log } = await setupStoreAndSyncLog(['EAN13-ORD-001']);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({
          hasMore: false,
          nextCursor: null,
          content: [
            // Awaiting order Trendyol has not created a package for yet: the mapper
            // flags it packagePending and intake skips it (shipmentPackageId 0 would
            // collide with every other Awaiting order on platformOrderId '0'). Same
            // barcode as the normal one so the catalog repair never touches the vendor.
            makeShipmentPackage({ shipmentPackageId: 0, orderNumber: 'awaiting-1' }),
            // A normal package with a real id persists as usual.
            makeShipmentPackage(),
          ],
        }),
      ),
    );

    await processOrdersChunk({ syncLog: log, cursor: null });

    const orders = await prisma.order.findMany({ where: { storeId: store.id } });
    expect(orders).toHaveLength(1);
    expect(orders[0]!.platformOrderId).toBe('3734026895');
    // Nothing keyed onto platformOrderId '0'.
    expect(await prisma.order.count({ where: { storeId: store.id, platformOrderId: '0' } })).toBe(
      0,
    );
    expect(await prisma.livePerformanceBuffer.count({ where: { storeId: store.id } })).toBe(0);
  });

  it('co-funded order: saleGross = effectiveSale (liste − satıcı indirimi), tyDiscount excluded (denetim #1)', async () => {
    // Stage-tipi Trendyol-finanslı sipariş — bu boşluğun (denetim #1) kör noktası:
    // hiçbir eski test tyDiscount>0 kapsamıyordu. GROSS konvansiyon: saleGross =
    // packageTotalPrice = effectiveSale = liste − satıcı indirimi = 200 − 50 = 150.
    // Trendyol indirimi (30) packageTotalPrice'a DAHİL DEĞİL (geri ödeniyor, kâra etkisi YOK).
    const { store, log } = await setupStoreAndSyncLog(['EAN13-COFUND']);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({
          hasMore: false,
          nextCursor: null,
          content: [
            makeShipmentPackage({
              // GROSS paket toplamları: liste 200, satıcı indirimi 50 → effectiveSale 150.
              packageGrossAmount: 200,
              packageSellerDiscount: 50,
              packageTotalPrice: 150,
              lines: [
                {
                  lineId: 1,
                  barcode: 'EAN13-COFUND',
                  quantity: 1,
                  lineGrossAmount: 200,
                  lineSellerDiscount: 50,
                  lineTyDiscount: 30,
                  lineUnitPrice: 120, // 200 − 50 − 30 = müşterinin ödediği (satış DEĞİL)
                  vatRate: 20,
                  commission: 10,
                },
              ],
            }),
          ],
        }),
      ),
    );

    await processOrdersChunk({ syncLog: log, cursor: null });

    const order = await prisma.order.findFirstOrThrow({ where: { storeId: store.id } });
    // effectiveSale (GROSS) = 200 − 50 = 150; saleVat = 150 × 20/120 = 25.
    // tyDiscount(30) HARİÇ — packageTotalPrice'a girmez.
    expect(new Decimal(order.saleGross!).toString()).toBe('150');
    expect(new Decimal(order.saleVat!).toString()).toBe('25');
    expect(new Decimal(order.listGross!).toString()).toBe('200');
    expect(new Decimal(order.sellerDiscountGross!).toString()).toBe('50');
    // Phase 3B: the write enqueues a recompute (no inline estimate anymore).
    const queued = await prisma.profitRecomputeRequest.findUnique({
      where: { orderId: order.id },
    });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);

    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
    // GROSS satır: lineSaleGross = 200 − 50 = 150; satıcı indirimi 50 ayrı kolonda.
    expect(new Decimal(item.lineSaleGross).toString()).toBe('150');
    expect(new Decimal(item.lineListGross).toString()).toBe('200');
    expect(new Decimal(item.lineSellerDiscountGross).toString()).toBe('50');
    expect(item.orderCommissionRatePct?.toString()).toBe('10');
  });

  it('variant barcode match: OrderItem.productVariantId set when barcode exists', async () => {
    const { store, log } = await setupStoreAndSyncLog(['EAN13-MATCH']);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({
          hasMore: false,
          nextCursor: null,
          content: [
            makeShipmentPackage({
              lines: [
                {
                  lineId: 1,
                  barcode: 'EAN13-MATCH',
                  quantity: 1,
                  lineUnitPrice: 120,
                  lineGrossAmount: 120,
                  vatRate: 20,
                  commission: 10,
                },
              ],
            }),
          ],
        }),
      ),
    );

    await processOrdersChunk({ syncLog: log, cursor: null });

    const item = await prisma.orderItem.findFirstOrThrow({
      where: { order: { storeId: store.id } },
    });
    expect(item.productVariantId).not.toBeNull();
  });

  // Spec 2026-06-11: the variant_not_found hard-skip is gone — an unresolvable
  // variant routes through cost_missing and the order is ALWAYS written (the
  // unmatched line keeps the barcode trail with a null variant FK).
  it('calculability gate: variant not found → order persisted with a null-variant item', async () => {
    const { store, log } = await setupStoreAndSyncLog([]); // no variants seeded

    // Eager onarım (spec 2026-06-12 PR-2) artık stream'den SONRA approved-products
    // sorgusu da atar → tek-atımlık mock yerine endpoint-dallı implementasyon;
    // vendor-miss (0 sonuç) → satır eşleşmeden devam eder.
    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (queriesBarcode(url, 'EAN13-UNKNOWN')) {
        return Promise.resolve(jsonResponse(approvedProductsResponse('EAN13-UNKNOWN', 0)));
      }
      if (url.includes('/integration/order/')) {
        return Promise.resolve(
          jsonResponse(
            makeStreamResponse({
              hasMore: false,
              nextCursor: null,
              content: [
                makeShipmentPackage({
                  lines: [
                    {
                      lineId: 1,
                      barcode: 'EAN13-UNKNOWN',
                      quantity: 1,
                      lineUnitPrice: 120,
                      lineGrossAmount: 120,
                      vatRate: 20,
                      commission: 10,
                    },
                  ],
                }),
              ],
            }),
          ),
        );
      }
      throw new Error(`beklenmeyen fetch: ${url}`);
    });

    await processOrdersChunk({ syncLog: log, cursor: null });

    // Cost-window rule (Berkin 2026-11-03): a past-day cost-missing order is persisted
    // PROFIT-EXCLUDED (LATE_UNCOSTED_ARRIVAL); the write still enqueues a recompute.
    const order = await prisma.order.findFirstOrThrow({ where: { storeId: store.id } });
    expect(order.profitExcludedAt).not.toBeNull();
    expect(order.profitExclusionReason).toBe('LATE_UNCOSTED_ARRIVAL');
    const queued = await prisma.profitRecomputeRequest.findUnique({
      where: { orderId: order.id },
    });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
    expect(item.productVariantId).toBeNull();
    expect(item.barcode).toBe('EAN13-UNKNOWN');
  });

  it('cron intake: bilinmeyen barkod anında vendor sorgusuyla kataloğa eklenir', async () => {
    const { store, log } = await setupStoreAndSyncLog([]); // katalog boş

    vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
      const url = String(input);
      if (queriesBarcode(url, 'EAGER-CRON-1')) {
        return Promise.resolve(jsonResponse(approvedProductsResponse('EAGER-CRON-1', 1)));
      }
      if (url.includes('/integration/order/')) {
        return Promise.resolve(
          jsonResponse(
            makeStreamResponse({
              hasMore: false,
              nextCursor: null,
              content: [
                makeShipmentPackage({
                  lines: [
                    {
                      lineId: 1,
                      barcode: 'EAGER-CRON-1',
                      quantity: 1,
                      lineUnitPrice: 120,
                      lineGrossAmount: 120,
                      vatRate: 20,
                      commission: 10,
                    },
                  ],
                }),
              ],
            }),
          ),
        );
      }
      throw new Error(`beklenmeyen fetch: ${url}`);
    });

    await processOrdersChunk({ syncLog: log, cursor: null });

    expect(
      await prisma.productVariant.count({ where: { storeId: store.id, barcode: 'EAGER-CRON-1' } }),
    ).toBe(1);
    // ORDER_DATE_MS is a past day; the order is persisted normally (phase 3B drops
    // the auto-exclusion) and the line is linked by product identity (visibility).
    const item = await prisma.orderItem.findFirstOrThrow({
      where: { order: { storeId: store.id } },
    });
    expect(item.productVariantId).not.toBeNull();
  });

  it('cost-missing + past-day → persisted PROFIT-EXCLUDED, drained to EXCLUDED', async () => {
    const { org, store, log } = await setupStoreAndSyncLog([]);
    // Seed a variant WITHOUT a cost profile link → cost_missing.
    const product = await prisma.product.create({
      data: {
        organizationId: org.id,
        storeId: store.id,
        platformContentId: BigInt(Math.floor(Math.random() * 1_000_000)),
        productMainId: 'pm-EAN13-NOCOST',
        title: 'No-cost Product',
      },
    });
    await prisma.productVariant.create({
      data: {
        organizationId: org.id,
        storeId: store.id,
        productId: product.id,
        platformVariantId: BigInt(Math.floor(Math.random() * 1_000_000)),
        barcode: 'EAN13-NOCOST',
        stockCode: 'sk-EAN13-NOCOST',
        salePrice: '100',
        listPrice: '120',
      },
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({
          hasMore: false,
          nextCursor: null,
          content: [
            makeShipmentPackage({
              lines: [
                {
                  lineId: 1,
                  barcode: 'EAN13-NOCOST',
                  quantity: 1,
                  lineUnitPrice: 120,
                  lineGrossAmount: 120,
                  vatRate: 20,
                  commission: 10,
                },
              ],
            }),
          ],
        }),
      ),
    );

    await processOrdersChunk({ syncLog: log, cursor: null });

    // ORDER_DATE_MS is past-day and the cost is missing → persisted PROFIT-EXCLUDED
    // (LATE_UNCOSTED_ARRIVAL), not buffered.
    expect(await prisma.livePerformanceBuffer.count({ where: { storeId: store.id } })).toBe(0);
    const order = await prisma.order.findFirstOrThrow({ where: { storeId: store.id } });
    expect(order.organizationId).toBe(org.id);
    expect(order.profitExcludedAt).not.toBeNull();
    expect(order.profitExclusionReason).toBe('LATE_UNCOSTED_ARRIVAL');
    // The write enqueued a recompute; draining it resolves the excluded order to an
    // EXCLUDED best-known statement (end-to-end order → queue → statement).
    const queued = await prisma.profitRecomputeRequest.findUnique({
      where: { orderId: order.id },
    });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    const stmt = await prisma.orderProfitStatement.findFirst({
      where: { orderId: order.id, view: ProfitStatementView.BEST_KNOWN },
    });
    expect(stmt?.status).toBe(ProfitStatus.EXCLUDED);
  });

  it('cost-missing + today → buffers (PENDING), no orders row (1A symmetry)', async () => {
    const { org, store, log } = await setupStoreAndSyncLog([]);
    // Variant resolves (the gap is the cost, not the variant) — NO cost profile.
    const product = await prisma.product.create({
      data: {
        organizationId: org.id,
        storeId: store.id,
        platformContentId: BigInt(Math.floor(Math.random() * 1_000_000)),
        productMainId: 'pm-EAN13-TODAY',
        title: 'Today No-cost Product',
      },
    });
    await prisma.productVariant.create({
      data: {
        organizationId: org.id,
        storeId: store.id,
        productId: product.id,
        platformVariantId: BigInt(Math.floor(Math.random() * 1_000_000)),
        barcode: 'EAN13-TODAY',
        stockCode: 'sk-EAN13-TODAY',
        salePrice: '100',
        listPrice: '120',
      },
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({
          hasMore: false,
          nextCursor: null,
          content: [
            makeShipmentPackage({
              orderDate: todayOrderDateGmt3(), // today → buffer, not orders
              lines: [
                {
                  lineId: 1,
                  barcode: 'EAN13-TODAY',
                  quantity: 1,
                  lineUnitPrice: 120,
                  lineGrossAmount: 120,
                  vatRate: 20,
                  commission: 10,
                },
              ],
            }),
          ],
        }),
      ),
    );

    await processOrdersChunk({ syncLog: log, cursor: null });

    // 1A: sync-worker mirrors the webhook — today's cost-missing → PENDING buffer.
    expect(await prisma.order.count({ where: { storeId: store.id } })).toBe(0);
    const entries = await prisma.livePerformanceBuffer.findMany({ where: { storeId: store.id } });
    expect(entries).toHaveLength(1);
    expect(entries[0]!.organizationId).toBe(org.id);
    expect(entries[0]!.status).toBe('PENDING');
  });

  it('idempotent: re-sync same page → no duplicate Order/OrderItem rows', async () => {
    const { store, log } = await setupStoreAndSyncLog(['EAN13-ORD-001']);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({
          hasMore: false,
          nextCursor: null,
          content: [makeShipmentPackage()],
        }),
      ),
    );
    await processOrdersChunk({ syncLog: log, cursor: null });
    vi.restoreAllMocks();

    expect(await prisma.order.count({ where: { storeId: store.id } })).toBe(1);
    expect(await prisma.orderItem.count()).toBe(1);

    // Second sync (same page, same data) — idempotent
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({
          hasMore: false,
          nextCursor: null,
          content: [makeShipmentPackage()],
        }),
      ),
    );
    await processOrdersChunk({ syncLog: log, cursor: null });

    expect(await prisma.order.count({ where: { storeId: store.id } })).toBe(1);
    expect(await prisma.orderItem.count()).toBe(1);
  });

  it('a newer package without whoPays keeps the stored seller agreement flag (sticky flag)', async () => {
    const { store, log } = await setupStoreAndSyncLog(['EAN13-ORD-001']);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({
          hasMore: false,
          nextCursor: null,
          content: [makeShipmentPackage({ whoPays: 1 })],
        }),
      ),
    );
    await processOrdersChunk({ syncLog: log, cursor: null });
    vi.restoreAllMocks();

    const created = await prisma.order.findFirstOrThrow({ where: { storeId: store.id } });
    expect(created.usesSellerCargoAgreement).toBe(true);

    // A later event of the same package that omits whoPays (sparse payload).
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({
          hasMore: false,
          nextCursor: null,
          content: [makeShipmentPackage({ lastModifiedDate: LAST_MODIFIED_MS + MS_HOUR })],
        }),
      ),
    );
    await processOrdersChunk({ syncLog: log, cursor: null });

    const updated = await prisma.order.findUniqueOrThrow({ where: { id: created.id } });
    expect(updated.platformLastModifiedAt?.getTime()).toBe(LAST_MODIFIED_MS + MS_HOUR);
    expect(updated.usesSellerCargoAgreement).toBe(true);
  });

  it('raw commission rate: a line without commission stays null, a line with one stores it', async () => {
    const { store, log } = await setupStoreAndSyncLog(['EAN13-RATE-YES', 'EAN13-RATE-NO']);

    const withRate = makeShipmentPackage({
      shipmentPackageId: 3734026901,
      orderNumber: '11101228501',
      lines: [
        {
          lineId: 11,
          barcode: 'EAN13-RATE-YES',
          quantity: 1,
          lineUnitPrice: 120,
          lineGrossAmount: 120,
          lineSellerDiscount: 0,
          vatRate: 20,
          commission: 17,
        },
      ],
    });
    // The payload omits `commission` (the sparse-webhook shape).
    const withoutRate = makeShipmentPackage({
      shipmentPackageId: 3734026902,
      orderNumber: '11101228502',
      lines: [
        {
          lineId: 12,
          barcode: 'EAN13-RATE-NO',
          quantity: 1,
          lineUnitPrice: 120,
          lineGrossAmount: 120,
          lineSellerDiscount: 0,
          vatRate: 20,
        },
      ],
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({ hasMore: false, nextCursor: null, content: [withRate, withoutRate] }),
      ),
    );
    await processOrdersChunk({ syncLog: log, cursor: null });

    const yesItem = await prisma.orderItem.findFirstOrThrow({
      where: { order: { storeId: store.id, platformOrderId: '3734026901' } },
    });
    expect(yesItem.orderCommissionRatePct?.toString()).toBe('17');

    const noItem = await prisma.orderItem.findFirstOrThrow({
      where: { order: { storeId: store.id, platformOrderId: '3734026902' } },
    });
    expect(noItem.orderCommissionRatePct).toBeNull();
  });

  it('cursor advance within chunk: hasMore + nextCursor → streamCursor updated, chunkIndex unchanged', async () => {
    const { log } = await setupStoreAndSyncLog(['EAN13-ORD-001']);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(
        makeStreamResponse({
          hasMore: true,
          nextCursor: 'opaque-token-xyz',
          content: [makeShipmentPackage()],
        }),
      ),
    );

    const result = await processOrdersChunk({ syncLog: log, cursor: null });

    expect(result.kind).toBe('continue');
    if (result.kind !== 'continue') return;
    const cursor = result.cursor as OrdersStreamWindowCursor;
    expect(cursor.kind).toBe('stream-window');
    expect(cursor.chunkIndex).toBe(0); // same chunk
    expect(cursor.streamCursor).toBe('opaque-token-xyz');
    expect(result.progress).toBe(1);
    expect(result.total).toBeNull(); // stream omits totalElements
  });

  it('chunk transition: hasMore=false on chunk 0 → chunkIndex=1, streamCursor reset', async () => {
    const { log } = await setupStoreAndSyncLog([]);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(makeStreamResponse({ hasMore: false, nextCursor: null, content: [] })),
    );

    const result = await processOrdersChunk({ syncLog: log, cursor: null });

    expect(result.kind).toBe('continue');
    if (result.kind !== 'continue') return;
    const cursor = result.cursor as OrdersStreamWindowCursor;
    expect(cursor.chunkIndex).toBe(1);
    expect(cursor.streamCursor).toBeNull();
    // endDate preserved across chunks (filter binding kuralı — doc line 77).
    expect(typeof cursor.endDate).toBe('number');
  });

  it('last chunk exhausted: hasMore=false on chunk N-1 → done', async () => {
    const { store, log } = await setupStoreAndSyncLog([]);
    const endDate = Date.now();
    const lastChunkIndex =
      computeStreamChunkCount({ storeCreatedAt: store.createdAt, endDate }) - 1;

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(makeStreamResponse({ hasMore: false, nextCursor: null, content: [] })),
    );

    const resumeCursor: OrdersStreamWindowCursor = {
      kind: 'stream-window',
      endDate,
      chunkIndex: lastChunkIndex,
      streamCursor: null,
    };
    const result = await processOrdersChunk({ syncLog: log, cursor: resumeCursor });

    expect(result.kind).toBe('done');
  });

  it('initial backfill window: cursor null → 14-day lastModified window on chunk 0', async () => {
    const { log } = await setupStoreAndSyncLog([]);

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(makeStreamResponse({ hasMore: false, nextCursor: null, content: [] })),
      );

    await processOrdersChunk({ syncLog: log, cursor: null });

    const url = fetchSpy.mock.calls[0]![0] as string;
    const parsed = new URL(url);
    // Vendor cap: lastModifiedStartDate/EndDate (NOT orderDate startDate/endDate)
    const lastModifiedStartDate = Number.parseInt(
      parsed.searchParams.get('lastModifiedStartDate')!,
      10,
    );
    const lastModifiedEndDate = Number.parseInt(
      parsed.searchParams.get('lastModifiedEndDate')!,
      10,
    );
    const windowDays = (lastModifiedEndDate - lastModifiedStartDate) / MS_PER_DAY;
    // Trendyol stream enforces ≤14d per call (STREAM_WINDOW_MAX_DAYS).
    // The handler chunks 90d into ceil(90/14)=7 sliding 14d slices.
    expect(windowDays).toBeCloseTo(STREAM_CHUNK_DAYS, 0);
    // Newest chunk ends at "now" — within a few seconds of test execution.
    expect(Math.abs(lastModifiedEndDate - Date.now())).toBeLessThan(5000);
    // No legacy startDate/endDate (page endpoint params) — stream uses
    // lastModifiedStartDate/EndDate exclusively.
    expect(parsed.searchParams.get('startDate')).toBeNull();
    expect(parsed.searchParams.get('endDate')).toBeNull();
  });

  it('legacy page-window cursor → treated as fresh start (BUG #9 migration)', async () => {
    const { log } = await setupStoreAndSyncLog([]);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(makeStreamResponse({ hasMore: false, nextCursor: null, content: [] })),
    );

    // Legacy `page-window` cursor from a SyncLog row written under the old
    // page-based handler. The new handler should ignore it and start fresh.
    const legacyCursor = {
      kind: 'page-window',
      startDate: Date.now() - 30 * MS_PER_DAY,
      endDate: Date.now(),
      n: 5,
    };

    const result = await processOrdersChunk({ syncLog: log, cursor: legacyCursor });

    expect(result.kind).toBe('continue');
    if (result.kind !== 'continue') return;
    const cursor = result.cursor as OrdersStreamWindowCursor;
    expect(cursor.kind).toBe('stream-window');
    expect(cursor.chunkIndex).toBe(1); // chunk 0 just processed (empty), advance to 1
  });
});

describe('upsertOrderWithSnapshot — standalone (direct call)', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
    await ensureFeeDefinitions();
  });

  it('writes Order with GROSS convention + OrderItem gross columns', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-DIRECT']);

    // mapTrendyolShipmentPackage output mock'u (GROSS) — pure DB write doğrulaması.
    const mappedOrder = {
      platformOrderId: '99999',
      platformOrderNumber: 'TY-99',
      orderDate: new Date('2026-05-19T10:00:00Z'),
      lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
      status: 'DELIVERED' as const,
      dematerialized: false,
      packagePending: false,
      saleGross: '120.00',
      saleVat: '20.00',
      listGross: '120.00',
      sellerDiscountGross: '0.00',
      promotionDisplays: null,
      agreedDeliveryDate: new Date('2026-05-20T00:00:00Z'),
      actualDeliveryDate: new Date('2026-05-19T18:00:00Z'),
      actualShipDate: new Date('2026-05-19T12:00:00Z'),
      fastDelivery: true,
      fastDeliveryType: 'FastDelivery',
      isExportSale: false,
      estimatedDeliveryStartDate: new Date('2026-05-20T08:00:00Z'),
      estimatedDeliveryEndDate: new Date('2026-05-20T18:00:00Z'),
      cargoProviderName: 'Trendyol Express Marketplace',
      cargoTrackingNumber: '7330000167510333',
      cargoDeci: '2.00',
      usesSellerCargoAgreement: false,
      platformCreatedBy: 'order-creation',
      originShipmentDate: new Date('2026-05-19T09:00:00Z'),
      lines: [
        {
          barcode: 'EAN13-DIRECT',
          quantity: 1,
          platformLineId: '10328256',
          lineListGross: '120.00',
          lineSaleGross: '120.00',
          lineSellerDiscountGross: '0.00',
          saleVatRate: '20',
          commissionRate: '10',
          commissionKnown: true,
        },
      ],
    };

    await upsertOrderWithSnapshot(store.id, org.id, mappedOrder);

    const order = await prisma.order.findFirstOrThrow({ where: { storeId: store.id } });
    expect(order.platformOrderId).toBe('99999');
    expect(order.fastDelivery).toBe(true);
    expect(new Decimal(order.saleGross!).toString()).toBe('120');
    expect(new Decimal(order.saleVat!).toString()).toBe('20');
    // PR-8 cargo enrichment lands on CREATE.
    expect(order.cargoProviderName).toBe('Trendyol Express Marketplace');
    expect(order.cargoTrackingNumber).toBe(7330000167510333n);
    expect(new Decimal(order.cargoDeci!.toString()).toString()).toBe('2');
    expect(order.usesSellerCargoAgreement).toBe(false);
    expect(order.platformCreatedBy).toBe('order-creation');
    expect(order.originShipmentDate?.toISOString()).toBe('2026-05-19T09:00:00.000Z');
    // Fast-delivery type + estimated window capture (2026-06-14, hibrit tasarım).
    expect(order.fastDeliveryType).toBe('FastDelivery');
    expect(order.estimatedDeliveryStartDate?.toISOString()).toBe('2026-05-20T08:00:00.000Z');
    expect(order.estimatedDeliveryEndDate?.toISOString()).toBe('2026-05-20T18:00:00.000Z');
    expect(order.actualShipDate?.toISOString()).toBe('2026-05-19T12:00:00.000Z');

    const item = await prisma.orderItem.findFirstOrThrow({ where: { orderId: order.id } });
    expect(new Decimal(item.lineSaleGross).toString()).toBe('120');
    expect(item.orderCommissionRatePct?.toString()).toBe('10');
    expect(item.productVariantId).not.toBeNull();
    // PR-8 line trail.
    expect(item.platformLineId).toBe(10328256n);
    expect(item.barcode).toBe('EAN13-DIRECT');
  });

  it('zeroes every stored VAT figure at the source for an export sale', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-EXPORT']);

    await upsertOrderWithSnapshot(store.id, org.id, {
      ...buildDirectMapped({
        platformOrderId: 'export-1',
        barcode: 'EAN13-EXPORT',
        lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
      }),
      isExportSale: true,
      sellerDiscountGross: '10.00',
    });

    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'export-1' },
      include: { items: true },
    });
    expect(order.isExportSale).toBe(true);
    // The export exemption zeroes the mapper's 20.00 sale VAT, the seller-discount VAT and
    // the line's 20% rate; the gross amounts stay as mapped.
    expect(order.saleVat?.toString()).toBe('0');
    expect(order.sellerDiscountVat?.toString()).toBe('0');
    expect(order.saleGross?.toString()).toBe('120');
    expect(order.items[0]?.saleVatRate.toString()).toBe('0');
  });

  it('links a shared barcode to the lowest variant id', async () => {
    const { org, store } = await setupStoreAndSyncLog();
    const lowVariantId = '00000000-0000-4000-8000-000000000001';
    const highVariantId = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
    const product = await prisma.product.create({
      data: {
        organizationId: org.id,
        storeId: store.id,
        platformContentId: BigInt(Math.floor(Math.random() * 1_000_000)),
        productMainId: 'pm-shared',
        title: 'Shared barcode product',
      },
    });
    // The HIGHER id is inserted first and carries the lower platformVariantId,
    // so an unordered lookup returns it by heap order and by the
    // (storeId, platformVariantId) index alike; only an explicit id order picks
    // the lower id (the variant the calculability gate in buildCalcCheckLines checks).
    for (const [index, id] of [highVariantId, lowVariantId].entries()) {
      await prisma.productVariant.create({
        data: {
          id,
          organizationId: org.id,
          storeId: store.id,
          productId: product.id,
          platformVariantId: BigInt(7_000 + index),
          barcode: 'EAN13-SHARED',
          stockCode: `sk-shared-${index}`,
          salePrice: '100',
          listPrice: '120',
        },
      });
    }

    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildDirectMapped({
        platformOrderId: 'shared-1',
        barcode: 'EAN13-SHARED',
        lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
      }),
    );

    const item = await prisma.orderItem.findFirstOrThrow({
      where: { order: { storeId: store.id, platformOrderId: 'shared-1' } },
    });
    expect(item.productVariantId).toBe(lowVariantId);
  });

  it('fills the raw commission rate when a later event brings the commission', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-TWOPHASE']);

    // The first event carries no commission of its own -> the raw column stays null.
    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildDirectMapped({
        platformOrderId: 'twophase-1',
        barcode: 'EAN13-TWOPHASE',
        lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
        commissionKnown: false,
        commissionRate: '0',
      }),
    );
    const before = await prisma.orderItem.findFirstOrThrow({
      where: { order: { storeId: store.id, platformOrderId: 'twophase-1' } },
    });
    expect(before.orderCommissionRatePct).toBeNull();

    // A newer event finally carries the line's own commission -> the raw column fills
    // on the existing item (no second item).
    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildDirectMapped({
        platformOrderId: 'twophase-1',
        barcode: 'EAN13-TWOPHASE',
        lastModifiedDate: new Date('2026-05-19T12:00:00Z'),
        commissionKnown: true,
        commissionRate: '20',
      }),
    );
    const after = await prisma.orderItem.findUniqueOrThrow({ where: { id: before.id } });
    expect(after.orderCommissionRatePct?.toString()).toBe('20');
    expect(await prisma.orderItem.count({ where: { orderId: before.orderId } })).toBe(1);
  });

  it('enqueues a profit recompute when an order is created or updated', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-ENQ']);
    const mapped = buildDirectMapped({
      platformOrderId: 'enq-1',
      barcode: 'EAN13-ENQ',
      lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
    });

    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'enq-1' },
    });
    const afterCreate = await prisma.profitRecomputeRequest.findUnique({
      where: { orderId: order.id },
    });
    expect(afterCreate?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);

    // Drain so the queue is empty, then a newer UPDATE must re-enqueue.
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);

    await upsertOrderWithSnapshot(store.id, org.id, {
      ...mapped,
      status: 'DELIVERED',
      lastModifiedDate: new Date('2026-05-19T13:00:00Z'),
    });
    const afterUpdate = await prisma.profitRecomputeRequest.findUnique({
      where: { orderId: order.id },
    });
    expect(afterUpdate?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
  });

  it('does not enqueue when an update carries the same lastModifiedDate', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-SAME-LMD']);
    const lmd = new Date('2026-05-19T11:00:00Z');
    const mapped = buildDirectMapped({
      platformOrderId: 'same-lmd',
      barcode: 'EAN13-SAME-LMD',
      lastModifiedDate: lmd,
    });

    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'same-lmd' },
    });
    // Drain the create's mark so the queue is empty before the re-delivery.
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);

    // A re-delivery carrying the SAME lastModifiedDate (the same event again, or the
    // 6-hourly ORDERS job re-reading an unchanged order) must not re-enqueue a recompute,
    // even though the idempotent upsert still runs.
    await upsertOrderWithSnapshot(store.id, org.id, { ...mapped, status: 'DELIVERED' });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);
  });

  it('enqueues when the ship date arrives with the same lastModifiedDate', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-SHIP-NEW']);
    const mapped = buildDirectMapped({
      platformOrderId: 'ship-new',
      barcode: 'EAN13-SHIP-NEW',
      lastModifiedDate: new Date(Date.now() - 2 * MS_HOUR),
    });

    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'ship-new' },
    });
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);

    // The first Shipped entry can arrive without moving lastModifiedDate. The Barem
    // table depends on that instant, so the order must still be recomputed.
    const shippedAt = new Date(Date.now() - MS_HOUR);
    await upsertOrderWithSnapshot(store.id, org.id, { ...mapped, actualShipDate: shippedAt });

    const queued = await prisma.profitRecomputeRequest.findUnique({ where: { orderId: order.id } });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.actualShipDate?.toISOString()).toBe(shippedAt.toISOString());
  });

  it('does not enqueue when the same ship date is re-delivered with the same lastModifiedDate', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-SHIP-SAME']);
    const shippedAt = new Date(Date.now() - 3 * MS_HOUR);
    const mapped: MappedOrder = {
      ...buildDirectMapped({
        platformOrderId: 'ship-same',
        barcode: 'EAN13-SHIP-SAME',
        status: 'SHIPPED',
        lastModifiedDate: new Date(Date.now() - 2 * MS_HOUR),
      }),
      actualShipDate: shippedAt,
    };

    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'ship-same' },
    });
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);

    // A fresh Date with the same instant: equality is by milliseconds, not identity.
    await upsertOrderWithSnapshot(store.id, org.id, {
      ...mapped,
      actualShipDate: new Date(shippedAt.getTime()),
    });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);
  });

  it('enqueues when a different ship date arrives with the same lastModifiedDate', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-SHIP-MOVED']);
    const firstShippedAt = new Date(Date.now() - 3 * MS_HOUR);
    const mapped: MappedOrder = {
      ...buildDirectMapped({
        platformOrderId: 'ship-moved',
        barcode: 'EAN13-SHIP-MOVED',
        status: 'SHIPPED',
        lastModifiedDate: new Date(Date.now() - 2 * MS_HOUR),
      }),
      actualShipDate: firstShippedAt,
    };

    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'ship-moved' },
    });
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);

    // A corrected Shipped instant can decide the Barem table the other way, so a changed
    // instant is recomputed even when lastModifiedDate did not move.
    const correctedShippedAt = new Date(firstShippedAt.getTime() + 30 * 60 * 1000);
    await upsertOrderWithSnapshot(store.id, org.id, {
      ...mapped,
      actualShipDate: correctedShippedAt,
    });

    const queued = await prisma.profitRecomputeRequest.findUnique({ where: { orderId: order.id } });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.actualShipDate?.toISOString()).toBe(correctedShippedAt.toISOString());
  });

  it('enqueues and stores a moved ship-by deadline that arrives with the same lastModifiedDate', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-DEADLINE-MOVED']);
    const firstDeadline = new Date(Date.now() - 4 * MS_HOUR);
    const mapped: MappedOrder = {
      ...buildDirectMapped({
        platformOrderId: 'deadline-moved',
        barcode: 'EAN13-DEADLINE-MOVED',
        lastModifiedDate: new Date(Date.now() - 2 * MS_HOUR),
      }),
      agreedDeliveryDate: firstDeadline,
    };

    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'deadline-moved' },
    });
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);

    // The ship-by deadline decides the Barem table together with the ship date, so a
    // moved deadline is stored and recomputed even when lastModifiedDate did not move.
    const movedDeadline = new Date(firstDeadline.getTime() + 24 * MS_HOUR);
    await upsertOrderWithSnapshot(store.id, org.id, {
      ...mapped,
      agreedDeliveryDate: movedDeadline,
    });

    const queued = await prisma.profitRecomputeRequest.findUnique({ where: { orderId: order.id } });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.agreedDeliveryDate?.toISOString()).toBe(movedDeadline.toISOString());

    // The same deadline again, or none at all, is not a change and keeps the stored one.
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    await upsertOrderWithSnapshot(store.id, org.id, {
      ...mapped,
      agreedDeliveryDate: new Date(movedDeadline.getTime()),
    });
    await upsertOrderWithSnapshot(store.id, org.id, { ...mapped, agreedDeliveryDate: null });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);
    const kept = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(kept.agreedDeliveryDate?.toISOString()).toBe(movedDeadline.toISOString());
  });

  it('keeps the stored ship date and does not enqueue when a same-lastModifiedDate update carries none', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-SHIP-NULL']);
    const shippedAt = new Date(Date.now() - 3 * MS_HOUR);
    const mapped: MappedOrder = {
      ...buildDirectMapped({
        platformOrderId: 'ship-null',
        barcode: 'EAN13-SHIP-NULL',
        status: 'SHIPPED',
        lastModifiedDate: new Date(Date.now() - 2 * MS_HOUR),
      }),
      actualShipDate: shippedAt,
    };

    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'ship-null' },
    });
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);

    await upsertOrderWithSnapshot(store.id, org.id, { ...mapped, actualShipDate: null });

    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.actualShipDate?.toISOString()).toBe(shippedAt.toISOString());
  });

  it('ignores an invalid ship date on create and on a same-lastModifiedDate update', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-SHIP-BAD']);
    const mapped: MappedOrder = {
      ...buildDirectMapped({
        platformOrderId: 'ship-bad',
        barcode: 'EAN13-SHIP-BAD',
        lastModifiedDate: new Date(Date.now() - 2 * MS_HOUR),
      }),
      actualShipDate: new Date(Number.NaN),
    };

    // An Invalid Date (a corrupt replayed snapshot) is stored as no ship date instead of
    // aborting the order write.
    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'ship-bad' },
    });
    expect(order.actualShipDate).toBeNull();
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });

    // The same corrupt value again neither writes nor counts as a ship date change.
    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.actualShipDate).toBeNull();
  });

  it('does not enqueue when the freshness guard skips a stale event', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-STALE']);
    const T1 = new Date('2026-05-19T10:00:00Z');
    const T2 = new Date('2026-05-19T12:00:00Z');

    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildDirectMapped({
        platformOrderId: 'stale-guard',
        barcode: 'EAN13-STALE',
        status: 'SHIPPED',
        lastModifiedDate: T2,
      }),
    );
    const order = await prisma.order.findFirstOrThrow({ where: { storeId: store.id } });
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);

    // A strictly-older event returns before any write — it enqueues nothing.
    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildDirectMapped({
        platformOrderId: 'stale-guard',
        barcode: 'EAN13-STALE',
        status: 'PROCESSING',
        lastModifiedDate: T1,
      }),
    );
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);
  });

  it('captures the store profit settings on the order at creation only', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-SET']);
    await prisma.store.update({
      where: { id: store.id },
      data: { profitSettings: { includeStopaj: false, includeNegativeNetVat: true } },
    });
    const mapped = buildDirectMapped({
      platformOrderId: 'set-1',
      barcode: 'EAN13-SET',
      lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
    });

    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const created = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'set-1' },
    });
    expect(created.snapshotIncludeStopaj).toBe(false);
    expect(created.snapshotIncludeNegativeNetVat).toBe(true);

    // The store setting changes, then an UPDATE lands — the snapshot must not move
    // (snapshot-at-create; settings changes are forward-only).
    await prisma.store.update({
      where: { id: store.id },
      data: { profitSettings: { includeStopaj: true, includeNegativeNetVat: false } },
    });
    await upsertOrderWithSnapshot(store.id, org.id, {
      ...mapped,
      status: 'DELIVERED',
      lastModifiedDate: new Date('2026-05-19T13:00:00Z'),
    });
    const updated = await prisma.order.findUniqueOrThrow({ where: { id: created.id } });
    expect(updated.snapshotIncludeStopaj).toBe(false);
    expect(updated.snapshotIncludeNegativeNetVat).toBe(true);
  });

  it('a new order is captured at intake', async () => {
    // Order profit snapshot (plan PR-2, Gorev 3): the create path captures the order's
    // product and seller inputs in its own transaction, before any recompute runs.
    const { org, store } = await setupStoreAndSyncLog(['EAN13-CAPTURE']);
    const variant = await prisma.productVariant.findFirstOrThrow({
      where: { storeId: store.id, barcode: 'EAN13-CAPTURE' },
    });

    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildDirectMapped({
        platformOrderId: 'capture-1',
        barcode: 'EAN13-CAPTURE',
        lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
      }),
    );

    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'capture-1' },
    });
    expect(order.profitSnapshotAt).not.toBeNull();
    expect(order.snapshotShippingTariffSource).not.toBeNull();
    // Captured before the drain: the recompute request is still queued.
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(1);

    const items = await prisma.orderItem.findMany({ where: { orderId: order.id } });
    expect(items).toHaveLength(1);
    expect(items[0]?.profitSnapshotAt).not.toBeNull();
    expect(items[0]?.snapshotProductVariantId).toBe(variant.id);
  });

  it('enqueues on create and drains a fully-costed order to an ESTIMATED statement', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-EST']);
    // Full computability for the loader: the factory cost profile carries its version
    // 1; plus a seeded shipping carrier and the variant's desi so the shipping estimate
    // resolves. Without all three the status would be NOT_COMPUTABLE.
    const carrier = await prisma.shippingCarrier.findFirstOrThrow({
      where: { platform: 'TRENDYOL', code: 'SENDEOMP' },
    });
    await prisma.store.update({
      where: { id: store.id },
      data: { defaultShippingCarrierId: carrier.id },
    });
    const variant = await prisma.productVariant.findFirstOrThrow({
      where: { storeId: store.id, barcode: 'EAN13-EST' },
    });
    await prisma.productVariant.update({
      where: { id: variant.id },
      data: { syncedDimensionalWeight: '1' },
    });
    // Fixture setup, not history: the variant had that desi on the (past) order's day.
    await clearSellerInputHistory(org.id);

    await upsertOrderWithSnapshot(store.id, org.id, {
      ...buildDirectMapped({
        platformOrderId: 'est-1',
        barcode: 'EAN13-EST',
        lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
      }),
      // The order names the seeded SENDEOMP carrier: an order never uses the store
      // default, and an unrecognized carrier blocks the profit (engine v12).
      cargoProviderName: 'Kolay Gelsin Marketplace',
    });
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'est-1' },
    });
    expect(
      (await prisma.profitRecomputeRequest.findUnique({ where: { orderId: order.id } }))?.reason,
    ).toBe(ProfitRecomputeReason.ORDER_CHANGED);

    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    const stmt = await prisma.orderProfitStatement.findFirst({
      where: { orderId: order.id, view: ProfitStatementView.BEST_KNOWN },
    });
    expect(stmt?.status).toBe(ProfitStatus.ESTIMATED);
  });

  it('sellerDiscountVat per-line GERÇEK saleVatRate ten türetilir — %10 satışta 1.00 (hardcoded %20 DEĞİL)', async () => {
    // Bug 2: sellerDiscountVat eskiden sellerDiscountGross × 20/120 ile sabit %20
    // varsayıyordu. %10 KDV oranlı ürünlerde (Türk bayrağı, kitap) bu yanlış değer
    // saklıyordu. Doğru: per-line lineSellerDiscountGross × saleVatRate/(100+saleVatRate).
    // %10 satır, indirim 11 → 11 × 10/110 = 1.00 (eski hatalı: 11 × 20/120 = 1.83).
    const { org, store } = await setupStoreAndSyncLog(['EAN13-VAT10']);

    const mappedOrder = {
      platformOrderId: '70010',
      platformOrderNumber: 'TY-VAT10',
      orderDate: new Date('2026-05-19T10:00:00Z'),
      lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
      status: 'DELIVERED' as const,
      dematerialized: false,
      packagePending: false,
      // Satış 99 (KDV-dahil) = net 90 + %10 KDV 9; liste 110, indirim 11.
      saleGross: '99.00',
      saleVat: '9.00',
      listGross: '110.00',
      sellerDiscountGross: '11.00',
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
      platformCreatedBy: 'order-creation',
      originShipmentDate: null,
      lines: [
        {
          barcode: 'EAN13-VAT10',
          quantity: 1,
          platformLineId: '70010001',
          lineListGross: '110.00',
          lineSaleGross: '99.00',
          lineSellerDiscountGross: '11.00',
          // %10 satış KDV oranı — Bug 2'nin can alıcı noktası.
          saleVatRate: '10',
          commissionRate: '10',
          commissionKnown: true,
        },
      ],
    };

    await upsertOrderWithSnapshot(store.id, org.id, mappedOrder);

    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: '70010' },
    });
    // 11 × 10/(100+10) = 1.00 (NOT 11 × 20/120 = 1.83).
    expect(new Decimal(order.sellerDiscountVat!).toString()).toBe('1');
    expect(new Decimal(order.sellerDiscountGross!).toString()).toBe('11');
  });

  it('sellerDiscountVat çok-satırlı: per-line oranlar karışık (%10 + %20) raw-aggregate', async () => {
    // İki satır: %10 oranlı indirim 11 → 1.00; %20 oranlı indirim 12 → 2.00. Toplam 3.00.
    // Karışık oran sabit %20 ile 11+12=23 × 20/120 = 3.83 verirdi (yanlış).
    const { org, store } = await setupStoreAndSyncLog(['EAN13-MIX-A', 'EAN13-MIX-B']);

    const mappedOrder = {
      platformOrderId: '70020',
      platformOrderNumber: 'TY-MIX',
      orderDate: new Date('2026-05-19T10:00:00Z'),
      lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
      status: 'DELIVERED' as const,
      dematerialized: false,
      packagePending: false,
      saleGross: '209.00',
      saleVat: '21.00',
      listGross: '232.00',
      sellerDiscountGross: '23.00',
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
      platformCreatedBy: 'order-creation',
      originShipmentDate: null,
      lines: [
        {
          barcode: 'EAN13-MIX-A',
          quantity: 1,
          platformLineId: '70020001',
          lineListGross: '110.00',
          lineSaleGross: '99.00',
          lineSellerDiscountGross: '11.00',
          saleVatRate: '10', // %10 → 11 × 10/110 = 1.00
          commissionRate: '10',
          commissionKnown: true,
        },
        {
          barcode: 'EAN13-MIX-B',
          quantity: 1,
          platformLineId: '70020002',
          lineListGross: '122.00',
          lineSaleGross: '110.00',
          lineSellerDiscountGross: '12.00',
          saleVatRate: '20', // %20 → 12 × 20/120 = 2.00
          commissionRate: '10',
          commissionKnown: true,
        },
      ],
    };

    await upsertOrderWithSnapshot(store.id, org.id, mappedOrder);

    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: '70020' },
    });
    // 1.00 + 2.00 = 3.00 (sabit %20 yanlış değeri 3.83 verirdi).
    expect(new Decimal(order.sellerDiscountVat!).toString()).toBe('3');
  });

  it('UPDATE refreshes cargo fields but never erases them with incoming nulls (PR-8)', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-DIRECT']);

    const base = {
      platformOrderId: '99998',
      platformOrderNumber: 'TY-98',
      orderDate: new Date('2026-05-19T10:00:00Z'),
      lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
      status: 'PROCESSING' as const,
      dematerialized: false,
      packagePending: false,
      saleGross: '120.00',
      saleVat: '20.00',
      listGross: '120.00',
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
      usesSellerCargoAgreement: false,
      platformCreatedBy: 'order-creation',
      lines: [
        {
          barcode: 'EAN13-DIRECT',
          quantity: 1,
          platformLineId: '10328999',
          lineListGross: '120.00',
          lineSaleGross: '120.00',
          lineSellerDiscountGross: '0.00',
          saleVatRate: '20',
          commissionRate: '10',
          commissionKnown: true,
        },
      ],
    };

    // First sync: tracking assigned at creation, deci not yet measured.
    await upsertOrderWithSnapshot(store.id, org.id, {
      ...base,
      cargoProviderName: 'Trendyol Express Marketplace',
      cargoTrackingNumber: '7330000167519999',
      cargoDeci: null,
      originShipmentDate: new Date('2026-05-19T09:00:00Z'),
    });

    // Later feed: deci measured now, but this payload omits provider/tracking
    // (mapped as nulls) — they must survive.
    await upsertOrderWithSnapshot(store.id, org.id, {
      ...base,
      cargoProviderName: null,
      cargoTrackingNumber: null,
      cargoDeci: '3.50',
      originShipmentDate: null,
      // Shipped event sonraki sync'te geldi → actualShipDate null→non-null tazelenmeli.
      actualShipDate: new Date('2026-05-19T13:00:00Z'),
    });

    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: '99998' },
    });
    expect(order.cargoProviderName).toBe('Trendyol Express Marketplace');
    expect(order.cargoTrackingNumber).toBe(7330000167519999n);
    expect(new Decimal(order.cargoDeci!.toString()).toString()).toBe('3.5');
    expect(order.originShipmentDate?.toISOString()).toBe('2026-05-19T09:00:00.000Z');
    // actualShipDate ilk sync'te null'dı; ikinci sync'te (Shipped event) yazıldı.
    expect(order.actualShipDate?.toISOString()).toBe('2026-05-19T13:00:00.000Z');
  });

  // Sticky seller-agreement flag (plan PR-6b, D10): a payload without whoPays carries
  // no information about the agreement, so it never clears a stored flag; a real
  // change is recomputed even when lastModifiedDate did not move.

  it('creates the order with a false seller agreement flag when the payload carries no whoPays', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-FLAG-CREATE']);

    await upsertOrderWithSnapshot(store.id, org.id, {
      ...buildDirectMapped({
        platformOrderId: 'flag-create',
        barcode: 'EAN13-FLAG-CREATE',
        lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
      }),
      usesSellerCargoAgreement: null,
    });

    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'flag-create' },
    });
    expect(order.usesSellerCargoAgreement).toBe(false);
  });

  it('keeps a stored seller agreement flag when an update carries no whoPays', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-FLAG-SPARSE']);
    const lmd = new Date('2026-05-19T11:00:00Z');
    const mapped: MappedOrder = {
      ...buildDirectMapped({
        platformOrderId: 'flag-sparse',
        barcode: 'EAN13-FLAG-SPARSE',
        lastModifiedDate: lmd,
      }),
      usesSellerCargoAgreement: true,
    };

    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'flag-sparse' },
    });
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });

    // The same event again without whoPays: no change, so nothing is queued.
    await upsertOrderWithSnapshot(store.id, org.id, { ...mapped, usesSellerCargoAgreement: null });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);

    // A newer sparse event: applied, but the stored flag survives.
    await upsertOrderWithSnapshot(store.id, org.id, {
      ...mapped,
      status: 'SHIPPED',
      lastModifiedDate: new Date(lmd.getTime() + MS_HOUR),
      usesSellerCargoAgreement: null,
    });
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.status).toBe('SHIPPED');
    expect(stored.usesSellerCargoAgreement).toBe(true);
  });

  it('requeues and stores the flag when whoPays turns the seller agreement on with the same lastModifiedDate', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-FLAG-ON']);
    const mapped = buildDirectMapped({
      platformOrderId: 'flag-on',
      barcode: 'EAN13-FLAG-ON',
      lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
    });

    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'flag-on' },
    });
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);

    // whoPays 1 arrives later without moving lastModifiedDate: the order is priced from
    // another tariff now, so it must be recomputed.
    await upsertOrderWithSnapshot(store.id, org.id, { ...mapped, usesSellerCargoAgreement: true });

    const queued = await prisma.profitRecomputeRequest.findUnique({ where: { orderId: order.id } });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.usesSellerCargoAgreement).toBe(true);
  });

  it('requeues and stores the flag when an explicit whoPays turns the seller agreement off with the same lastModifiedDate', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-FLAG-OFF']);
    const mapped: MappedOrder = {
      ...buildDirectMapped({
        platformOrderId: 'flag-off',
        barcode: 'EAN13-FLAG-OFF',
        lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
      }),
      usesSellerCargoAgreement: true,
    };

    await upsertOrderWithSnapshot(store.id, org.id, mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'flag-off' },
    });
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);

    await upsertOrderWithSnapshot(store.id, org.id, { ...mapped, usesSellerCargoAgreement: false });

    const queued = await prisma.profitRecomputeRequest.findUnique({ where: { orderId: order.id } });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(stored.usesSellerCargoAgreement).toBe(false);
  });
});

describe('upsertOrderWithSnapshot: a ship date arriving later decides the Barem table', () => {
  // A dedicated carrier whose single version carries both Barem tables (one wide band
  // each). Desi prices differ from both tables, so every assertion tells Barem table 1,
  // table 2 and the desi tariff apart. Shipping reference tables are never truncated, so
  // the carrier is created once and deleted after the block.
  const carrierCode = 'TEST_LATE_SHIP_BAREM';
  const cargoProviderName = 'Test Late Ship Barem Kargo Marketplace';

  async function deleteCarrier(): Promise<void> {
    // Versions, desi and Barem rows cascade.
    await prisma.shippingCarrier.deleteMany({
      where: { platform: 'TRENDYOL', code: carrierCode },
    });
  }

  beforeAll(async () => {
    await ensureDbReachable();
    await deleteCarrier();
    await createTestCarrierWithVersions({
      code: carrierCode,
      externalId: 990_401,
      orderCargoNames: [cargoProviderName],
      versions: [
        {
          // In force well before every order date below.
          effectiveFrom: new Date(Date.now() - 365 * MS_PER_DAY),
          supportsBaremDestek: true,
          maxBaremDesi: 10,
          desiRows: [
            { desi: 1, priceNet: '60.00' },
            { desi: 2, priceNet: '80.00' },
          ],
          baremRows: [
            {
              tier: BaremTier.TABLE_1,
              minOrderAmount: '0.00',
              maxOrderAmount: '5000.00',
              priceNet: '40.00',
            },
            {
              tier: BaremTier.TABLE_2,
              minOrderAmount: '0.00',
              maxOrderAmount: '5000.00',
              priceNet: '70.00',
            },
          ],
        },
      ],
    });
  });

  afterAll(async () => {
    await deleteCarrier();
  });

  beforeEach(async () => {
    await truncateAll();
    await ensureFeeDefinitions();
  });

  /**
   * A fully costed fast-delivery order on the two-tier carrier, inside the Barem limits
   * (desi 1, basket 120), not yet handed to the carrier. The order day is three business
   * days back; its ship-by deadline is 23:59 Istanbul of that day. Everything the intake
   * captures (variant desi, cost version, carrier) is in place before the first write.
   */
  async function seedPromisedOrder(
    platformOrderId: string,
    barcode: string,
  ): Promise<{ org: { id: string }; store: { id: string }; mapped: MappedOrder; agreed: Date }> {
    const { org, store } = await setupStoreAndSyncLog([barcode]);
    const variant = await prisma.productVariant.findFirstOrThrow({
      where: { storeId: store.id, barcode },
    });
    await prisma.productVariant.update({
      where: { id: variant.id },
      data: { syncedDimensionalWeight: '1' },
    });
    // Fixture setup, not history: the variant had that desi on the order's day, three
    // business days back.
    await clearSellerInputHistory(org.id);
    // The store's cost profile carries its version 1 from the factory.

    const orderDay = getBusinessDayRange(new Date(Date.now() - 3 * MS_PER_DAY));
    const orderDate = new Date(orderDay.start.getTime() + 12 * MS_HOUR);
    const agreed = new Date(orderDay.end.getTime() - MS_MINUTE);
    const mapped: MappedOrder = {
      ...buildDirectMapped({
        platformOrderId,
        barcode,
        lastModifiedDate: new Date(orderDate.getTime() + MS_HOUR),
      }),
      orderDate,
      agreedDeliveryDate: agreed,
      fastDelivery: true,
      fastDeliveryType: 'FastDelivery',
      cargoProviderName,
    };
    return { org, store, mapped, agreed };
  }

  async function shippingLine(orderId: string): Promise<{ amountGross: string; inputs: unknown }> {
    const lines = await prisma.profitLine.findMany({
      where: { orderId, type: ProfitLineType.SHIPPING, orderItemId: null },
    });
    expect(lines).toHaveLength(1);
    const line = lines[0];
    if (line === undefined) {
      throw new Error(`No shipping line for order ${orderId}`);
    }
    return {
      amountGross: new Decimal(line.amountGross.toString()).toString(),
      inputs: line.inputs,
    };
  }

  async function bestKnownNetProfit(orderId: string): Promise<Decimal> {
    const statement = await prisma.orderProfitStatement.findUniqueOrThrow({
      where: { orderId_view: { orderId, view: ProfitStatementView.BEST_KNOWN } },
    });
    expect(statement.status).toBe(ProfitStatus.ESTIMATED);
    if (statement.netProfit === null) {
      throw new Error(`No net profit for order ${orderId}`);
    }
    return new Decimal(statement.netProfit.toString());
  }

  /** Writes the order, drains its recompute and returns its stored id. */
  async function createAndCompute(seeded: {
    org: { id: string };
    store: { id: string };
    mapped: MappedOrder;
  }): Promise<string> {
    await upsertOrderWithSnapshot(seeded.store.id, seeded.org.id, seeded.mapped);
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: seeded.store.id, platformOrderId: seeded.mapped.platformOrderId },
    });
    const drained = await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(drained.failedOrderIds).toEqual([]);
    expect(await prisma.profitRecomputeRequest.count({ where: { orderId: order.id } })).toBe(0);
    return order.id;
  }

  /** Re-delivers the order with only its ship date set (same lastModifiedDate), then drains. */
  async function shipAndRecompute(
    seeded: { org: { id: string }; store: { id: string }; mapped: MappedOrder },
    orderId: string,
    actualShipDate: Date,
  ): Promise<void> {
    await upsertOrderWithSnapshot(seeded.store.id, seeded.org.id, {
      ...seeded.mapped,
      actualShipDate,
    });
    const queued = await prisma.profitRecomputeRequest.findUnique({ where: { orderId } });
    expect(queued?.reason).toBe(ProfitRecomputeReason.ORDER_CHANGED);
    const drained = await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
    expect(drained.failedOrderIds).toEqual([]);
  }

  it('moves a promised order from table 1 to table 2 when it ships after its ship-by deadline', async () => {
    const seeded = await seedPromisedOrder('late-ship', 'EAN13-LATE-SHIP');
    const orderId = await createAndCompute(seeded);

    // Not yet handed over: optimistically table 1, 40.00 net x 1.20 = 48.00 gross.
    const before = await shippingLine(orderId);
    expect(before.amountGross).toBe('48');
    expect(before.inputs).toMatchObject({
      tariffKind: 'BAREM',
      baremTier: BaremTier.TABLE_1,
      shipTiming: 'NOT_SHIPPED',
    });
    const netProfitBefore = await bestKnownNetProfit(orderId);

    await shipAndRecompute(seeded, orderId, new Date(seeded.agreed.getTime() + MS_HOUR));

    // Handed over an hour late: table 2, 70.00 net x 1.20 = 84.00 gross.
    const after = await shippingLine(orderId);
    expect(after.amountGross).toBe('84');
    expect(after.inputs).toMatchObject({
      tariffKind: 'BAREM',
      baremTier: BaremTier.TABLE_2,
      shipTiming: 'LATE',
    });
    expect((await bestKnownNetProfit(orderId)).lt(netProfitBefore)).toBe(true);
  });

  it('keeps a promised order at table 1 when it ships before its ship-by deadline', async () => {
    const seeded = await seedPromisedOrder('on-time-ship', 'EAN13-ON-TIME-SHIP');
    const orderId = await createAndCompute(seeded);
    const netProfitBefore = await bestKnownNetProfit(orderId);

    await shipAndRecompute(seeded, orderId, new Date(seeded.agreed.getTime() - MS_HOUR));

    const after = await shippingLine(orderId);
    expect(after.amountGross).toBe('48');
    expect(after.inputs).toMatchObject({
      tariffKind: 'BAREM',
      baremTier: BaremTier.TABLE_1,
      shipTiming: 'ON_TIME',
    });
    expect((await bestKnownNetProfit(orderId)).eq(netProfitBefore)).toBe(true);
  });
});

describe('upsertOrderWithSnapshot — out-of-order guard (freshness)', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
    await ensureFeeDefinitions();
  });

  const GUARD_BARCODE = 'EAN13-GUARD';
  // T1 < T2 — the marketplace lastModifiedDate of the older vs. newer event.
  const T1 = new Date('2026-05-19T10:00:00Z');
  const T2 = new Date('2026-05-19T12:00:00Z');

  function buildGuardMapped(over: {
    status: MappedOrder['status'];
    lastModifiedDate: Date;
    actualDeliveryDate?: Date | null;
    /** The line's raw commission rate %; defaults to '10'. */
    commissionRate?: string;
  }): MappedOrder {
    return {
      platformOrderId: 'guard-1',
      platformOrderNumber: 'TY-GUARD',
      orderDate: new Date('2026-05-19T09:00:00Z'),
      lastModifiedDate: over.lastModifiedDate,
      status: over.status,
      dematerialized: false,
      packagePending: false,
      saleGross: '120.00',
      saleVat: '20.00',
      listGross: '120.00',
      sellerDiscountGross: '0.00',
      promotionDisplays: null,
      agreedDeliveryDate: null,
      actualDeliveryDate: over.actualDeliveryDate ?? null,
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
      platformCreatedBy: 'order-creation',
      originShipmentDate: null,
      lines: [
        {
          barcode: GUARD_BARCODE,
          quantity: 1,
          platformLineId: '55501',
          lineListGross: '120.00',
          lineSaleGross: '120.00',
          lineSellerDiscountGross: '0.00',
          saleVatRate: '20',
          commissionRate: over.commissionRate ?? '10',
          commissionKnown: true,
        },
      ],
    };
  }

  it('(a) stale event (older lastModifiedDate) is dropped — no status regression, watermark stays', async () => {
    const { org, store } = await setupStoreAndSyncLog([GUARD_BARCODE]);

    // Fresh event at T2 → status SHIPPED, raw commission rate 20, watermark stamped at T2.
    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildGuardMapped({ status: 'SHIPPED', lastModifiedDate: T2, commissionRate: '20' }),
    );
    // Stale older event (T1 < T2) tries to regress the status back to PROCESSING and
    // the raw commission rate down to 5.
    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildGuardMapped({ status: 'PROCESSING', lastModifiedDate: T1, commissionRate: '5' }),
    );

    const order = await prisma.order.findFirstOrThrow({ where: { storeId: store.id } });
    // Guard dropped the whole write — status, watermark and raw rate are untouched.
    expect(order.status).toBe('SHIPPED');
    expect(order.platformLastModifiedAt?.toISOString()).toBe(T2.toISOString());
    const item = await prisma.orderItem.findFirstOrThrow({
      where: { organizationId: org.id, orderId: order.id },
    });
    expect(item.orderCommissionRatePct?.toString()).toBe('20');
  });

  it('(b) newer event is applied and advances the watermark', async () => {
    const { org, store } = await setupStoreAndSyncLog([GUARD_BARCODE]);

    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildGuardMapped({ status: 'PROCESSING', lastModifiedDate: T1 }),
    );
    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildGuardMapped({ status: 'SHIPPED', lastModifiedDate: T2 }),
    );

    const order = await prisma.order.findFirstOrThrow({ where: { storeId: store.id } });
    expect(order.status).toBe('SHIPPED');
    expect(order.platformLastModifiedAt?.toISOString()).toBe(T2.toISOString());
  });

  it('(c) legacy row with a null watermark accepts the incoming event regardless of its timestamp', async () => {
    const { org, store } = await setupStoreAndSyncLog([GUARD_BARCODE]);

    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildGuardMapped({ status: 'SHIPPED', lastModifiedDate: T2 }),
    );
    // Simulate a legacy row: clear the watermark the create just stamped.
    await prisma.order.updateMany({
      where: { storeId: store.id },
      data: { platformLastModifiedAt: null },
    });

    // Even an OLDER event (T1 < T2) is applied — there is no watermark to compare.
    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildGuardMapped({ status: 'DELIVERED', lastModifiedDate: T1, actualDeliveryDate: T1 }),
    );

    const order = await prisma.order.findFirstOrThrow({ where: { storeId: store.id } });
    expect(order.status).toBe('DELIVERED');
    expect(order.platformLastModifiedAt?.toISOString()).toBe(T1.toISOString());
  });

  it('(d) same lastModifiedDate re-delivery is applied (equality passes → idempotent upsert)', async () => {
    const { org, store } = await setupStoreAndSyncLog([GUARD_BARCODE]);

    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildGuardMapped({ status: 'SHIPPED', lastModifiedDate: T2 }),
    );
    // Same watermark, a status the re-delivery carries — equality must NOT block it.
    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildGuardMapped({ status: 'DELIVERED', lastModifiedDate: T2, actualDeliveryDate: T2 }),
    );

    const order = await prisma.order.findFirstOrThrow({ where: { storeId: store.id } });
    expect(order.status).toBe('DELIVERED');
    expect(order.platformLastModifiedAt?.toISOString()).toBe(T2.toISOString());
  });
});

describe('processOrdersChunk — forward-only cutoff (PR-A)', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    // Production default: no historical backfill. A freshly connected store
    // ⇒ cutoff = store.createdAt ⇒ a single chunk covering [createdAt, now].
    process.env = { ...ORIGINAL_ENV, SYNC_HISTORICAL_BACKFILL_DAYS: '0' };
    await truncateAll();
    await ensureFeeDefinitions();
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    vi.restoreAllMocks();
  });

  it('fresh store + backfill=0 → single chunk → done after first page', async () => {
    const { log } = await setupStoreAndSyncLog([], { storeCreatedAt: new Date() });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      jsonResponse(makeStreamResponse({ hasMore: false, nextCursor: null, content: [] })),
    );

    const result = await processOrdersChunk({ syncLog: log, cursor: null });

    // Only one chunk exists, so chunk 0 is the last → terminate immediately.
    expect(result.kind).toBe('done');
  });

  it('fresh store window floor is store.createdAt, not 14 days back', async () => {
    const storeCreatedAt = new Date(Date.now() - 2 * 60 * 60 * 1000); // 2h ago
    const { log } = await setupStoreAndSyncLog([], { storeCreatedAt });

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(makeStreamResponse({ hasMore: false, nextCursor: null, content: [] })),
      );

    await processOrdersChunk({ syncLog: log, cursor: null });

    const url = fetchSpy.mock.calls[0]![0] as string;
    const lastModifiedStartDate = Number.parseInt(
      new URL(url).searchParams.get('lastModifiedStartDate')!,
      10,
    );
    // Window floor is store.createdAt (≈2h ago), NOT now−14d.
    expect(Math.abs(lastModifiedStartDate - storeCreatedAt.getTime())).toBeLessThan(5000);
  });

  it('future-dated store.createdAt → no fetch, terminates immediately (chunkCount 0 guard)', async () => {
    // Pathological: store.createdAt after endDate (clock skew / seed data) ⇒
    // chunkCount 0. The handler must NOT call the vendor with an inverted window.
    const { log } = await setupStoreAndSyncLog([], {
      storeCreatedAt: new Date(Date.now() + 60 * 60 * 1000), // 1h in the future
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const result = await processOrdersChunk({ syncLog: log, cursor: null });

    expect(result.kind).toBe('done');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('processOrdersChunk — delta window (periodic sync)', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    process.env = { ...ORIGINAL_ENV, SYNC_SAFETY_NET_HOURS: '8' };
    await truncateAll();
    await ensureFeeDefinitions();
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
    vi.restoreAllMocks();
  });

  it('prior COMPLETED ORDERS sync → window floor is now − SAFETY_NET_HOURS, not createdAt', async () => {
    // setupStoreAndSyncLog backdates store.createdAt to 100d ago.
    const { org, store, log } = await setupStoreAndSyncLog([]);
    // A prior COMPLETED ORDERS sync (with a stamped completedAt) flips the
    // handler into delta mode. completedAt ≈ now → the safety-net floor still
    // wins, so the window floor is now − 8h (asserted below).
    await prisma.syncLog.create({
      data: {
        organizationId: org.id,
        storeId: store.id,
        syncType: 'ORDERS',
        status: 'COMPLETED',
        startedAt: new Date(),
        completedAt: new Date(),
      },
    });

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(makeStreamResponse({ hasMore: false, nextCursor: null, content: [] })),
      );

    await processOrdersChunk({ syncLog: log, cursor: null });

    const url = fetchSpy.mock.calls[0]![0] as string;
    const lastModifiedStartDate = Number.parseInt(
      new URL(url).searchParams.get('lastModifiedStartDate')!,
      10,
    );
    // 100d-old store, but delta mode ⇒ floor = now − 8h, NOT createdAt.
    expect(Math.abs(lastModifiedStartDate - (Date.now() - 8 * 60 * 60 * 1000))).toBeLessThan(
      60_000,
    );
  });

  it('no prior COMPLETED sync → initial mode (window floor at store.createdAt)', async () => {
    // Fresh store, only a RUNNING sync (the in-flight one) ⇒ NOT delta.
    const recentCreatedAt = new Date(Date.now() - 3 * 60 * 60 * 1000); // 3h ago
    const { log } = await setupStoreAndSyncLog([], { storeCreatedAt: recentCreatedAt });

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        jsonResponse(makeStreamResponse({ hasMore: false, nextCursor: null, content: [] })),
      );

    await processOrdersChunk({ syncLog: log, cursor: null });

    const url = fetchSpy.mock.calls[0]![0] as string;
    const lastModifiedStartDate = Number.parseInt(
      new URL(url).searchParams.get('lastModifiedStartDate')!,
      10,
    );
    // Initial mode: floor = createdAt (3h ago), not the 8h safety-net window.
    expect(Math.abs(lastModifiedStartDate - recentCreatedAt.getTime())).toBeLessThan(5000);
  });
});

describe('upsertOrderWithSnapshot — optimistic stock decrement (product freshness)', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
    await ensureFeeDefinitions();
  });

  // A real instant that falls squarely inside TODAY's business day, so the
  // business-today decrement gate (upsert-order.ts) fires deterministically.
  // Mid-day avoids the midnight boundary a raw `new Date()` could straddle
  // between the fixture build and the write.
  function todayInstant(): Date {
    return new Date(getBusinessDayRange().start.getTime() + 12 * MS_HOUR);
  }

  // Compact MappedOrder builder for stock cases — mirrors the direct-call block's
  // GROSS shape but lets each test drive per-line barcode/quantity/lineId. The
  // optimistic decrement only fires for a TODAY-dated order, so orderDate defaults
  // to today; the past-day case passes an explicit historical date to prove the
  // gate skips it.
  function buildStockMapped(args: {
    platformOrderId: string;
    lines: Array<{ barcode: string; quantity: number; platformLineId: string }>;
    orderDate?: Date;
  }): MappedOrder {
    return {
      platformOrderId: args.platformOrderId,
      platformOrderNumber: `TY-${args.platformOrderId}`,
      orderDate: args.orderDate ?? todayInstant(),
      lastModifiedDate: new Date('2026-05-19T11:00:00Z'),
      status: 'PROCESSING',
      dematerialized: false,
      packagePending: false,
      saleGross: '120.00',
      saleVat: '20.00',
      listGross: '120.00',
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
      platformCreatedBy: 'order-creation',
      originShipmentDate: null,
      lines: args.lines.map((line) => ({
        barcode: line.barcode,
        quantity: line.quantity,
        platformLineId: line.platformLineId,
        lineListGross: '120.00',
        lineSaleGross: '120.00',
        lineSellerDiscountGross: '0.00',
        saleVatRate: '20',
        commissionRate: '10',
        commissionKnown: true,
      })),
    };
  }

  // setupStoreAndSyncLog seeds variants at the quantity=0 default, so tests set a
  // known starting stock (variant.quantity + the denormalized Product.totalStock)
  // before exercising the decrement.
  async function seedStock(storeId: string, barcode: string, quantity: number): Promise<void> {
    await prisma.productVariant.updateMany({ where: { storeId, barcode }, data: { quantity } });
    const variant = await prisma.productVariant.findFirstOrThrow({ where: { storeId, barcode } });
    const total = await prisma.productVariant.aggregate({
      where: { productId: variant.productId },
      _sum: { quantity: true },
    });
    await prisma.product.update({
      where: { id: variant.productId },
      data: { totalStock: total._sum.quantity ?? 0 },
    });
  }

  it('(a) first insert decrements variant quantity + Product.totalStock; floors at 0 when line qty exceeds stock', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-STOCK-OK', 'EAN13-STOCK-FLOOR']);
    await seedStock(store.id, 'EAN13-STOCK-OK', 10);
    await seedStock(store.id, 'EAN13-STOCK-FLOOR', 2);

    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildStockMapped({
        platformOrderId: 'stock-a',
        lines: [
          { barcode: 'EAN13-STOCK-OK', quantity: 3, platformLineId: '9001' },
          { barcode: 'EAN13-STOCK-FLOOR', quantity: 5, platformLineId: '9002' },
        ],
      }),
    );

    const ok = await prisma.productVariant.findFirstOrThrow({
      where: { storeId: store.id, barcode: 'EAN13-STOCK-OK' },
    });
    expect(ok.quantity).toBe(7); // 10 − 3
    expect(
      (await prisma.product.findFirstOrThrow({ where: { id: ok.productId } })).totalStock,
    ).toBe(7);

    const floor = await prisma.productVariant.findFirstOrThrow({
      where: { storeId: store.id, barcode: 'EAN13-STOCK-FLOOR' },
    });
    expect(floor.quantity).toBe(0); // GREATEST(2 − 5, 0) — floored, never negative
    expect(
      (await prisma.product.findFirstOrThrow({ where: { id: floor.productId } })).totalStock,
    ).toBe(0);
  });

  it('(b) re-sync of the same order does not decrement a second time', async () => {
    const { org, store } = await setupStoreAndSyncLog(['EAN13-STOCK-RESYNC']);
    await seedStock(store.id, 'EAN13-STOCK-RESYNC', 10);
    const mapped = buildStockMapped({
      platformOrderId: 'stock-b',
      lines: [{ barcode: 'EAN13-STOCK-RESYNC', quantity: 2, platformLineId: '9101' }],
    });

    await upsertOrderWithSnapshot(store.id, org.id, mapped); // 10 → 8
    // Same lastModifiedDate → equality passes the freshness guard, the line hits
    // the existing-item `continue` branch → no second decrement.
    await upsertOrderWithSnapshot(store.id, org.id, mapped);

    const variant = await prisma.productVariant.findFirstOrThrow({
      where: { storeId: store.id, barcode: 'EAN13-STOCK-RESYNC' },
    });
    expect(variant.quantity).toBe(8); // still one decrement, not 6
    expect(
      (await prisma.product.findFirstOrThrow({ where: { id: variant.productId } })).totalStock,
    ).toBe(8);
  });

  it('(c) decrement targets only the matched variant — an unrelated sibling variant and an unmatched line are untouched', async () => {
    // Seed a matching variant (referenced by the order) alongside an unrelated
    // sibling variant (a catalog neighbor NOT in the order). The decrement must
    // hit only the matched variant; the sibling's quantity must be identical
    // afterwards, proving the movement is scoped to the resolved line's variant
    // and never spills to other catalog rows. An unknown-barcode line rides along
    // to re-assert that an unmatched line persists (barcode trail, null FK) and
    // moves no stock.
    const { org, store } = await setupStoreAndSyncLog(['EAN13-STOCK-MATCH', 'EAN13-STOCK-SIBLING']);
    await seedStock(store.id, 'EAN13-STOCK-MATCH', 10);
    await seedStock(store.id, 'EAN13-STOCK-SIBLING', 7);

    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildStockMapped({
        platformOrderId: 'stock-c',
        lines: [
          { barcode: 'EAN13-STOCK-MATCH', quantity: 3, platformLineId: '9201' },
          { barcode: 'EAN13-UNKNOWN-C', quantity: 4, platformLineId: '9202' },
        ],
      }),
    );

    // Matched variant decremented (10 − 3 = 7) + its denormalized totalStock.
    const matched = await prisma.productVariant.findFirstOrThrow({
      where: { storeId: store.id, barcode: 'EAN13-STOCK-MATCH' },
    });
    expect(matched.quantity).toBe(7);
    expect(
      (await prisma.product.findFirstOrThrow({ where: { id: matched.productId } })).totalStock,
    ).toBe(7);

    // Unrelated sibling variant is untouched — no spill from the matched line.
    const sibling = await prisma.productVariant.findFirstOrThrow({
      where: { storeId: store.id, barcode: 'EAN13-STOCK-SIBLING' },
    });
    expect(sibling.quantity).toBe(7); // unchanged from its seeded 7
    expect(
      (await prisma.product.findFirstOrThrow({ where: { id: sibling.productId } })).totalStock,
    ).toBe(7);

    // The unmatched line still persists (barcode trail) with a null variant FK,
    // moving no stock.
    const unmatched = await prisma.orderItem.findFirstOrThrow({
      where: {
        order: { storeId: store.id, platformOrderId: 'stock-c' },
        barcode: 'EAN13-UNKNOWN-C',
      },
    });
    expect(unmatched.productVariantId).toBeNull();
  });

  it('(d) past-day first insert does NOT decrement — bootstrap/backfill leaves stock to the scans', async () => {
    // A freshly connected store's bootstrap ORDERS sync (window [createdAt, now])
    // and dev/stage backfills first-insert historical orders. The optimistic
    // decrement mirrors LIVE sales only, so a past-business-day order must leave
    // catalog stock untouched — the authoritative catalog scan owns it.
    const { org, store } = await setupStoreAndSyncLog(['EAN13-STOCK-PAST']);
    await seedStock(store.id, 'EAN13-STOCK-PAST', 10);

    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildStockMapped({
        platformOrderId: 'stock-d',
        orderDate: new Date('2026-05-19T10:00:00Z'), // explicit past business day
        lines: [{ barcode: 'EAN13-STOCK-PAST', quantity: 3, platformLineId: '9301' }],
      }),
    );

    const variant = await prisma.productVariant.findFirstOrThrow({
      where: { storeId: store.id, barcode: 'EAN13-STOCK-PAST' },
    });
    expect(variant.quantity).toBe(10); // unchanged — no live decrement for a past-day order
    expect(
      (await prisma.product.findFirstOrThrow({ where: { id: variant.productId } })).totalStock,
    ).toBe(10);
  });

  it('(e) a buffer graduation (promotedFromBuffer) does NOT decrement — the buffered intake already did', async () => {
    // Owner ruling 2026-07-11: the optimistic decrement fires at buffer INTAKE, so
    // a buffer→orders promotion (promotedFromBuffer=true) must NOT decrement again
    // or the same units drop twice. This is the SAME today-dated order that case
    // (a) decrements on a direct insert — only the flag differs.
    const { org, store } = await setupStoreAndSyncLog(['EAN13-STOCK-PROMO']);
    await seedStock(store.id, 'EAN13-STOCK-PROMO', 10);

    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildStockMapped({
        platformOrderId: 'stock-e',
        lines: [{ barcode: 'EAN13-STOCK-PROMO', quantity: 3, platformLineId: '9401' }],
      }),
      undefined,
      { promotedFromBuffer: true },
    );

    const variant = await prisma.productVariant.findFirstOrThrow({
      where: { storeId: store.id, barcode: 'EAN13-STOCK-PROMO' },
    });
    expect(variant.quantity).toBe(10); // unchanged — the graduation moves no stock
    expect(
      (await prisma.product.findFirstOrThrow({ where: { id: variant.productId } })).totalStock,
    ).toBe(10);
    // But it IS a graduation — the promotion marker is stamped.
    const order = await prisma.order.findFirstOrThrow({
      where: { storeId: store.id, platformOrderId: 'stock-e' },
    });
    expect(order.promotedFromBufferAt).not.toBeNull();
  });

  it('(f) the aggregate refresh after a decrement counts only in-scope variants (an archived sibling stays out)', async () => {
    // Product aggregates follow the default listing scope (listed, not archived):
    // re-aggregating after the decrement must not add an archived sibling's
    // stock back into Product.totalStock.
    const { org, store } = await setupStoreAndSyncLog(['EAN13-STOCK-SCOPE']);
    await seedStock(store.id, 'EAN13-STOCK-SCOPE', 10);
    const matched = await prisma.productVariant.findFirstOrThrow({
      where: { storeId: store.id, barcode: 'EAN13-STOCK-SCOPE' },
    });
    await prisma.productVariant.create({
      data: {
        organizationId: org.id,
        storeId: store.id,
        productId: matched.productId,
        platformVariantId: BigInt(9_900_001),
        barcode: 'EAN13-STOCK-ARCHIVED',
        stockCode: 'sk-EAN13-STOCK-ARCHIVED',
        salePrice: '100',
        listPrice: '120',
        quantity: 50,
        status: ProductVariantStatus.ARCHIVED,
      },
    });

    await upsertOrderWithSnapshot(
      store.id,
      org.id,
      buildStockMapped({
        platformOrderId: 'stock-f',
        lines: [{ barcode: 'EAN13-STOCK-SCOPE', quantity: 3, platformLineId: '9501' }],
      }),
    );

    const after = await prisma.productVariant.findUniqueOrThrow({ where: { id: matched.id } });
    expect(after.quantity).toBe(7); // 10 - 3
    expect(
      (await prisma.product.findFirstOrThrow({ where: { id: matched.productId } })).totalStock,
    ).toBe(7); // the archived sibling's 50 units stay out
  });
});
