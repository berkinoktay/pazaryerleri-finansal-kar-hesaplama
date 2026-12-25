import { randomUUID } from 'node:crypto';

import { prisma, type Prisma } from '@pazarsync/db';
import {
  CostChargeBasis,
  CostProfileType,
  type BaremTier,
  type OrderStatus,
} from '@pazarsync/db/enums';

import { TRENDYOL_CARGO_OUTBOUND_ITEM_TYPE } from '../../../marketplaces/trendyol/settlement-records';

/**
 * Shared setup for the profit persistence integration tests (loader + writer).
 * Reproduces the real melontik order 11761487239 of the Phase 2A golden parcel in
 * the isolated test database: an org with TRY accounting, a Trendyol store on a
 * dedicated shipping carrier, matching fee definitions, two variants with TRY COGS
 * profiles, and the two-item order. Records, claims and tariffs are added by the
 * individual tests; this module only builds the deterministic base.
 */

/** Pins the golden melontik numbers so both tests assert against one source. */
export const MELONTIK = {
  orderDate: new Date('2026-10-28T09:00:00Z'),
  businessDate: '2026-10-28',
  carrierCode: 'TEST_MELONTIK',
  carrierExternalId: 990001,
  // The carrier name Trendyol writes on the order; matches the melontik carrier's display
  // name so the order resolves to it (the store default is not used on an order).
  cargoProviderName: 'Test Melontik Kargo',
  desiNet: '81.95',
  paymentOrderId: '58450612',
  items: {
    a: {
      barcode: 'bc-a',
      listGross: '529.00',
      sellerDiscountGross: '37.72',
      saleGross: '491.28', // listGross - sellerDiscountGross
      saleVatRate: '10',
      commissionRate: '19',
      costGross: '233.00',
    },
    b: {
      barcode: 'bc-b',
      listGross: '409.68',
      sellerDiscountGross: '29.21',
      saleGross: '380.47',
      saleVatRate: '10',
      commissionRate: '19',
      costGross: '165.00',
    },
  },
  costVatRate: '10',
  costEffectiveFrom: new Date('2026-01-01T00:00:00Z'),
} as const;

export async function ensureDbReachable(): Promise<void> {
  try {
    await prisma.$queryRaw`SELECT 1`;
  } catch (error) {
    throw new Error(
      `Cannot reach test database at DATABASE_URL=${process.env['DATABASE_URL']}. ` +
        `Run \`supabase start\` and \`pnpm db:push\` before integration tests. ` +
        `Original error: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * Truncates every tenant table the persistence tests touch, including the four
 * Phase 3A tables. Shipping reference tables and the micro-export tiers are NOT
 * truncated: they are read-only fixtures seeded once by globalSetup. The profit rule
 * cutovers are, so every test starts with no rule in force (the old cost rule) and
 * opts in with `helpers/profit-rule-cutovers.ts`.
 */
export async function truncateAll(): Promise<void> {
  await prisma.$executeRawUnsafe(
    `TRUNCATE TABLE
       profit_line_allocations,
       profit_lines,
       order_profit_statements,
       profit_recompute_queue,
       marketplace_finance_records,
       order_claim_items,
       order_claims,
       order_items,
       orders,
       cost_link_removals,
       variant_desi_changes,
       product_variant_cost_profiles,
       cost_profile_versions,
       cost_profiles,
       product_variants,
       products,
       commission_tariff_items,
       commission_tariff_periods,
       commission_tariffs,
       own_shipping_tariff_rows,
       own_shipping_tariff_versions,
       marketplace_commission_rate,
       fee_definitions,
       profit_rule_cutovers,
       member_store_access,
       stores,
       organization_members,
       organizations,
       user_profiles
     RESTART IDENTITY CASCADE`,
  );
}

/**
 * Start of the single tariff version a test carrier gets, matching the migrated
 * catalogue: open towards the past so every order date finds a tariff.
 */
const TEST_TARIFF_VERSION_START = new Date('2000-01-01T00:00:00.000Z');

/** The Barem attributes a test carrier's tariff version carries. */
interface TestBaremAttributes {
  readonly supportsBaremDestek: boolean;
  readonly maxBaremDesi: number;
  readonly maxBaremEligibleDeliveryDuration: number;
  /** Prices the return of a table 1 order at table 1; omitted = the column default (false). */
  readonly baremAppliesToReturns?: boolean;
}

/**
 * Upserts the carrier's tariff version starting at `effectiveFrom` (default
 * TEST_TARIFF_VERSION_START) with the given Barem attributes, and returns the
 * version id.
 */
async function upsertTestTariffVersion(
  carrierId: string,
  barem: TestBaremAttributes,
  effectiveFrom: Date = TEST_TARIFF_VERSION_START,
): Promise<string> {
  const version = await prisma.shippingTariffVersion.upsert({
    where: {
      carrierId_effectiveFrom: { carrierId, effectiveFrom },
    },
    create: { carrierId, effectiveFrom, ...barem },
    update: barem,
    select: { id: true },
  });
  return version.id;
}

/**
 * Upserts the dedicated melontik carrier (code 'TEST_MELONTIK'), its one tariff
 * version starting 2000-01-01 (outside the Barem program) and that version's desi
 * rows '1' and '2' at 81.95 net, no Barem. Idempotent: the shipping tables survive
 * truncation and globalSetup may prune strays, so every run re-ensures it. Returns
 * the carrier id.
 */
export async function upsertMelontikCarrier(): Promise<string> {
  const carrier = await prisma.shippingCarrier.upsert({
    where: { platform_code: { platform: 'TRENDYOL', code: MELONTIK.carrierCode } },
    create: {
      platform: 'TRENDYOL',
      externalId: MELONTIK.carrierExternalId,
      code: MELONTIK.carrierCode,
      displayName: 'Test Melontik Kargo',
    },
    update: {},
  });
  const versionId = await upsertTestTariffVersion(carrier.id, {
    supportsBaremDestek: false,
    maxBaremDesi: 10,
    maxBaremEligibleDeliveryDuration: 1,
  });

  for (const desi of [1, 2]) {
    await prisma.shippingDesiTariff.upsert({
      where: { versionId_desi: { versionId, desi } },
      create: { versionId, desi, priceNet: MELONTIK.desiNet },
      update: { priceNet: MELONTIK.desiNet },
    });
  }
  return carrier.id;
}

/**
 * Seeds the fee definitions matching the golden fee params (PSF, stoppage, VATs).
 * Fee definitions are global reference data keyed by (platform, feeType,
 * effectiveFrom), so a test that seeds two organizations would re-insert the same
 * rows; `skipDuplicates` makes the repeat a no-op.
 */
export async function seedMelontikFeeDefinitions(): Promise<void> {
  await prisma.feeDefinition.createMany({
    skipDuplicates: true,
    data: [
      {
        platform: 'TRENDYOL',
        feeType: 'PLATFORM_SERVICE',
        displayName: 'Platform Hizmet Bedeli',
        calculationKind: 'FIXED',
        fixedAmountNet: '10.99',
        defaultVatRate: '20.00',
        effectiveFrom: new Date('2024-01-01T00:00:00Z'),
      },
      {
        platform: 'TRENDYOL',
        feeType: 'PLATFORM_SERVICE_FAST',
        displayName: 'Platform Hizmet Bedeli (Bugun Kargoda)',
        calculationKind: 'FIXED',
        fixedAmountNet: '6.99',
        defaultVatRate: '20.00',
        effectiveFrom: new Date('2024-01-01T00:00:00Z'),
      },
      {
        platform: 'ALL',
        feeType: 'STOPPAGE',
        displayName: 'E-ticaret Stopaji',
        calculationKind: 'RATE_OF_SALE',
        rateOfSale: '0.0100',
        defaultVatRate: '0.00',
        effectiveFrom: new Date('2024-01-01T00:00:00Z'),
      },
      {
        platform: 'ALL',
        feeType: 'COMMISSION_INVOICE',
        displayName: 'Komisyon KDV',
        calculationKind: 'FIXED',
        defaultVatRate: '20.00',
        effectiveFrom: new Date('2024-01-01T00:00:00Z'),
      },
      {
        platform: 'TRENDYOL',
        feeType: 'SHIPPING',
        displayName: 'Kargo Bedeli',
        calculationKind: 'FORMULA',
        defaultVatRate: '20.00',
        effectiveFrom: new Date('2024-01-01T00:00:00Z'),
      },
    ],
  });
}

const DEFAULT_STORE_PROFIT_SETTINGS: Prisma.InputJsonValue = {
  includeStopaj: true,
  includeNegativeNetVat: true,
};

/** Creates an organization and a Trendyol store on `carrierId`. */
export async function createTrendyolOrg(opts: {
  readonly carrierId: string;
  readonly profitSettings?: Prisma.InputJsonValue;
}): Promise<{ organizationId: string; storeId: string }> {
  const org = await prisma.organization.create({
    data: {
      name: 'Melontik Org',
      slug: `melontik-${randomUUID().slice(0, 8)}`,
    },
  });
  const store = await prisma.store.create({
    data: {
      organizationId: org.id,
      name: 'Melontik Store',
      platform: 'TRENDYOL',
      environment: 'PRODUCTION',
      externalAccountId: randomUUID(),
      status: 'ACTIVE',
      credentials: 'test-encrypted-blob',
      shippingTariffSource: 'TRENDYOL_CONTRACT',
      defaultShippingCarrierId: opts.carrierId,
      profitSettings: opts.profitSettings ?? DEFAULT_STORE_PROFIT_SETTINGS,
    },
  });
  return { organizationId: org.id, storeId: store.id };
}

/**
 * Far-past default for a fixture cost's version `effectiveFrom` and link `attachedAt`,
 * so a cost is in force for any order date unless a test opts into a later instant.
 */
export const COST_FIXTURE_EPOCH = new Date('2000-01-01T00:00:00Z');

/**
 * Creates one product + variant + TRY COGS profile for one melontik item. The cost's
 * version and link date from COST_FIXTURE_EPOCH, so the cost is in force at any
 * order date.
 */
async function createVariantWithCost(params: {
  readonly organizationId: string;
  readonly storeId: string;
  readonly barcode: string;
  readonly saleGross: string;
  readonly costGross: string;
  readonly platformSuffix: number;
}): Promise<string> {
  const { organizationId, storeId, barcode, saleGross, costGross, platformSuffix } = params;
  const product = await prisma.product.create({
    data: {
      organizationId,
      storeId,
      platformContentId: BigInt(100000 + platformSuffix),
      productMainId: `main-${barcode}`,
      title: `Melontik ${barcode}`,
      categoryId: BigInt(369),
    },
  });
  const variant = await prisma.productVariant.create({
    data: {
      organizationId,
      storeId,
      productId: product.id,
      platformVariantId: BigInt(200000 + platformSuffix),
      barcode,
      stockCode: `sku-${barcode}`,
      salePrice: saleGross,
      listPrice: saleGross,
      syncedDimensionalWeight: '1',
      isDigital: false,
    },
  });
  const profile = await prisma.costProfile.create({
    data: {
      organizationId,
      storeId,
      name: `COGS ${barcode}`,
      type: 'COGS',
      amountGross: costGross,
      vatRate: MELONTIK.costVatRate,
    },
  });
  await prisma.costProfileVersion.create({
    data: {
      profileId: profile.id,
      organizationId,
      version: 1,
      name: `COGS ${barcode}`,
      type: 'COGS',
      amountGross: costGross,
      vatRate: MELONTIK.costVatRate,
      changedFields: [],
      changedAt: MELONTIK.costEffectiveFrom,
      effectiveFrom: COST_FIXTURE_EPOCH,
    },
  });
  await prisma.productVariantCostProfile.create({
    data: {
      organizationId,
      productVariantId: variant.id,
      profileId: profile.id,
      attachedAt: COST_FIXTURE_EPOCH,
    },
  });
  return variant.id;
}

export interface SeedMelontikOptions {
  readonly storeProfitSettings?: Prisma.InputJsonValue;
  readonly snapshotIncludeStopaj?: boolean | null;
  readonly snapshotIncludeNegativeNetVat?: boolean | null;
  readonly status?: OrderStatus;
  readonly cargoTrackingNumber?: bigint | null;
  /** Marks the order as a micro-export (international) sale. */
  readonly isExportSale?: boolean;
  /** Same-day/fast delivery flags, used by the service-fee tier tests. */
  readonly fastDelivery?: boolean;
  readonly fastDeliveryType?: string | null;
  /** Override the stored lineSaleGross to prove the loader ignores it. */
  readonly lineSaleGrossA?: string;
  readonly lineSaleGrossB?: string;
  /**
   * Override item A's stored seller discount. A discount larger than the list gross
   * drives the loader's computed sale (list - discount) negative, so the snapshot
   * assertion rejects the parcel -- a deterministic recompute failure for the queue
   * backoff tests.
   */
  readonly lineSellerDiscountGrossA?: string;
  /**
   * The order's seller-input marker. Omitted or null = the order's seller inputs
   * still follow its business day; a date = the day-close pass made them final.
   */
  readonly sellerInputsFinalAt?: Date | null;
}

export interface MelontikParcel {
  readonly organizationId: string;
  readonly storeId: string;
  readonly orderId: string;
  readonly platformOrderId: string;
  readonly itemA: string;
  readonly itemB: string;
  readonly variantA: string;
  readonly variantB: string;
  readonly carrierId: string;
}

/** Builds the full melontik base scenario and returns every id the tests need. */
export async function seedMelontikParcel(opts: SeedMelontikOptions = {}): Promise<MelontikParcel> {
  const carrierId = await upsertMelontikCarrier();
  await seedMelontikFeeDefinitions();
  const { organizationId, storeId } = await createTrendyolOrg({
    carrierId,
    profitSettings: opts.storeProfitSettings,
  });

  const variantA = await createVariantWithCost({
    organizationId,
    storeId,
    barcode: MELONTIK.items.a.barcode,
    saleGross: MELONTIK.items.a.saleGross,
    costGross: MELONTIK.items.a.costGross,
    platformSuffix: 1,
  });
  const variantB = await createVariantWithCost({
    organizationId,
    storeId,
    barcode: MELONTIK.items.b.barcode,
    saleGross: MELONTIK.items.b.saleGross,
    costGross: MELONTIK.items.b.costGross,
    platformSuffix: 2,
  });

  const platformOrderId = `melontik-${randomUUID().slice(0, 8)}`;
  const order = await prisma.order.create({
    data: {
      organizationId,
      storeId,
      platformOrderId,
      orderDate: MELONTIK.orderDate,
      status: opts.status ?? 'DELIVERED',
      isExportSale: opts.isExportSale ?? false,
      fastDelivery: opts.fastDelivery ?? false,
      fastDeliveryType: opts.fastDeliveryType ?? null,
      usesSellerCargoAgreement: false,
      cargoProviderName: MELONTIK.cargoProviderName,
      cargoTrackingNumber: opts.cargoTrackingNumber ?? null,
      snapshotIncludeStopaj: opts.snapshotIncludeStopaj ?? null,
      snapshotIncludeNegativeNetVat: opts.snapshotIncludeNegativeNetVat ?? null,
      sellerInputsFinalAt: opts.sellerInputsFinalAt ?? null,
    },
  });

  const itemA = await createOrderItem({
    orderId: order.id,
    organizationId,
    variantId: variantA,
    item: MELONTIK.items.a,
    lineSaleGrossOverride: opts.lineSaleGrossA,
    lineSellerDiscountGrossOverride: opts.lineSellerDiscountGrossA,
  });
  const itemB = await createOrderItem({
    orderId: order.id,
    organizationId,
    variantId: variantB,
    item: MELONTIK.items.b,
    lineSaleGrossOverride: opts.lineSaleGrossB,
  });

  return {
    organizationId,
    storeId,
    orderId: order.id,
    platformOrderId,
    itemA,
    itemB,
    variantA,
    variantB,
    carrierId,
  };
}

interface MelontikItemSpec {
  readonly barcode: string;
  readonly listGross: string;
  readonly sellerDiscountGross: string;
  readonly saleGross: string;
  readonly saleVatRate: string;
  readonly commissionRate: string;
  readonly costGross: string;
}

async function createOrderItem(params: {
  readonly orderId: string;
  readonly organizationId: string;
  readonly variantId: string;
  readonly item: MelontikItemSpec;
  readonly lineSaleGrossOverride?: string;
  readonly lineSellerDiscountGrossOverride?: string;
}): Promise<string> {
  const {
    orderId,
    organizationId,
    variantId,
    item,
    lineSaleGrossOverride,
    lineSellerDiscountGrossOverride,
  } = params;
  const created = await prisma.orderItem.create({
    data: {
      orderId,
      organizationId,
      productVariantId: variantId,
      quantity: 1,
      barcode: item.barcode,
      lineListGross: item.listGross,
      lineSaleGross: lineSaleGrossOverride ?? item.saleGross,
      lineSellerDiscountGross: lineSellerDiscountGrossOverride ?? item.sellerDiscountGross,
      saleVatRate: item.saleVatRate,
      // The golden parcel's commission resolves from the ORDER source: the raw
      // order commission column carries the spec's rate.
      orderCommissionRatePct: item.commissionRate,
    },
  });
  return created.id;
}

/** The columns a raw-finance-record insert accepts; tests set only the ones they need. */
export interface FinanceRecordInput {
  readonly storeId: string;
  readonly organizationId: string;
  readonly family: 'SETTLEMENT' | 'OTHER_FINANCIAL' | 'CARGO_INVOICE_ITEM';
  readonly transactionType: string;
  readonly recordId: string;
  readonly shipmentPackageId?: string | null;
  readonly orderNumber?: string | null;
  readonly barcode?: string | null;
  readonly paymentOrderId?: string | null;
  readonly parcelUniqueId?: string | null;
  readonly invoiceSerial?: string | null;
  readonly debt?: string | null;
  readonly credit?: string | null;
  readonly commissionAmount?: string | null;
  readonly amountGross?: string | null;
  readonly desi?: string | null;
  readonly transactionDate?: Date | null;
}

/** Inserts one raw marketplace_finance_records row, always a TRENDYOL record. */
export async function insertFinanceRecord(input: FinanceRecordInput): Promise<void> {
  await prisma.marketplaceFinanceRecord.create({
    data: {
      organizationId: input.organizationId,
      storeId: input.storeId,
      platform: 'TRENDYOL',
      family: input.family,
      transactionType: input.transactionType,
      recordId: input.recordId,
      shipmentPackageId: input.shipmentPackageId ?? null,
      orderNumber: input.orderNumber ?? null,
      barcode: input.barcode ?? null,
      paymentOrderId: input.paymentOrderId ?? null,
      parcelUniqueId: input.parcelUniqueId ?? null,
      invoiceSerial: input.invoiceSerial ?? null,
      debt: input.debt ?? null,
      credit: input.credit ?? null,
      commissionAmount: input.commissionAmount ?? null,
      amountGross: input.amountGross ?? null,
      desi: input.desi ?? null,
      transactionDate: input.transactionDate ?? null,
      payload: {},
      fetchedAt: new Date(),
    },
  });
}

/**
 * The golden melontik sale-cycle finance records: one sale and one seller discount
 * per item plus the shared payment order, matched to the parcel by shipmentPackageId
 * and paymentOrderId. Mirrors the Phase 2A golden settlement records so the writer
 * reconciles the parcel to the same 191.79 as the pure module does.
 */
export function melontikSaleCycleRecordInputs(parcel: MelontikParcel): FinanceRecordInput[] {
  const base = { storeId: parcel.storeId, organizationId: parcel.organizationId } as const;
  return [
    {
      ...base,
      family: 'SETTLEMENT',
      transactionType: 'Sale',
      recordId: 'sale-a',
      shipmentPackageId: parcel.platformOrderId,
      barcode: MELONTIK.items.a.barcode,
      credit: '529.00',
      commissionAmount: '100.51',
      paymentOrderId: MELONTIK.paymentOrderId,
    },
    {
      ...base,
      family: 'SETTLEMENT',
      transactionType: 'Discount',
      recordId: 'disc-a',
      shipmentPackageId: parcel.platformOrderId,
      barcode: MELONTIK.items.a.barcode,
      debt: '37.72',
      commissionAmount: '7.17',
    },
    {
      ...base,
      family: 'SETTLEMENT',
      transactionType: 'Sale',
      recordId: 'sale-b',
      shipmentPackageId: parcel.platformOrderId,
      barcode: MELONTIK.items.b.barcode,
      credit: '409.68',
      commissionAmount: '77.84',
      paymentOrderId: MELONTIK.paymentOrderId,
    },
    {
      ...base,
      family: 'SETTLEMENT',
      transactionType: 'Discount',
      recordId: 'disc-b',
      shipmentPackageId: parcel.platformOrderId,
      barcode: MELONTIK.items.b.barcode,
      debt: '29.21',
      commissionAmount: '5.55',
    },
    {
      ...base,
      family: 'OTHER_FINANCIAL',
      transactionType: 'PaymentOrder',
      recordId: 'po-1',
      paymentOrderId: MELONTIK.paymentOrderId,
    },
  ];
}

/** The golden outbound cargo-invoice item, matched to the parcel by parcelUniqueId. */
export function melontikCargoInvoiceInput(
  parcel: MelontikParcel,
  parcelUniqueId: string,
): FinanceRecordInput {
  return {
    storeId: parcel.storeId,
    organizationId: parcel.organizationId,
    family: 'CARGO_INVOICE_ITEM',
    transactionType: TRENDYOL_CARGO_OUTBOUND_ITEM_TYPE,
    recordId: 'cargo-1',
    parcelUniqueId,
    invoiceSerial: 'INV1',
    amountGross: '98.34',
    desi: '2',
  };
}

export interface CarrierTariffSpec {
  readonly code: string;
  readonly externalId: number;
  /** The carrier display name; defaults to the code. The order loader matches the
   * order's cargoProviderName against this, so a test that needs a name distinct from
   * the code (as real carriers have) sets it explicitly. */
  readonly displayName?: string;
  /** The exact cargoProviderName values Trendyol writes on orders for this carrier
   * (the getProviders "Name"). The order loader matches the order's cargoProviderName
   * against these OR the display name. Defaults to [] (backward compatible). */
  readonly orderCargoNames?: readonly string[];
  /** Barem attributes of the carrier's tariff version; default outside Barem, 10 desi. */
  readonly supportsBaremDestek?: boolean;
  readonly maxBaremDesi?: number;
  readonly desiRows: readonly { desi: number; priceNet: string }[];
  readonly baremRows: readonly {
    /** The Barem price table of the band; defaults to table 1. */
    tier?: BaremTier;
    minOrderAmount: string;
    maxOrderAmount: string;
    priceNet: string;
  }[];
}

/** The identity and order-name fields of a test carrier. */
type TestCarrierIdentity = Pick<
  CarrierTariffSpec,
  'code' | 'externalId' | 'displayName' | 'orderCargoNames'
>;

/** Upserts a test carrier row (no tariff) and returns its id. */
async function upsertTestCarrier(spec: TestCarrierIdentity): Promise<string> {
  const orderCargoNames = spec.orderCargoNames === undefined ? [] : [...spec.orderCargoNames];
  const carrier = await prisma.shippingCarrier.upsert({
    where: { platform_code: { platform: 'TRENDYOL', code: spec.code } },
    create: {
      platform: 'TRENDYOL',
      externalId: spec.externalId,
      code: spec.code,
      displayName: spec.displayName ?? spec.code,
      orderCargoNames,
    },
    update: {
      displayName: spec.displayName ?? spec.code,
      orderCargoNames,
    },
  });
  return carrier.id;
}

/** The Barem price table a test Barem row is written to unless it names its own. */
const TEST_BAREM_TIER: BaremTier = 'TABLE_1';

/** Upserts the given desi and Barem rows into the version `versionId`. */
async function upsertTestVersionRows(
  versionId: string,
  desiRows: CarrierTariffSpec['desiRows'],
  baremRows: CarrierTariffSpec['baremRows'],
): Promise<void> {
  for (const row of desiRows) {
    await prisma.shippingDesiTariff.upsert({
      where: { versionId_desi: { versionId, desi: row.desi } },
      create: { versionId, desi: row.desi, priceNet: row.priceNet },
      update: { priceNet: row.priceNet },
    });
  }
  for (const row of baremRows) {
    const tier = row.tier ?? TEST_BAREM_TIER;
    await prisma.shippingBaremTariff.upsert({
      where: {
        versionId_tier_minOrderAmount_maxOrderAmount: {
          versionId,
          tier,
          minOrderAmount: row.minOrderAmount,
          maxOrderAmount: row.maxOrderAmount,
        },
      },
      create: {
        versionId,
        tier,
        minOrderAmount: row.minOrderAmount,
        maxOrderAmount: row.maxOrderAmount,
        priceNet: row.priceNet,
      },
      update: { priceNet: row.priceNet },
    });
  }
}

/**
 * Upserts a dedicated carrier (its code should be TEST-prefixed so globalSetup
 * prunes it), its one tariff version starting 2000-01-01 (with the spec's Barem
 * attributes) and the given desi and Barem rows in that version. Idempotent: the
 * shipping reference tables survive truncation, so every run re-ensures the
 * carrier, its version and its rows. Lets a test exercise the tariff read without
 * mutating the shared melontik carrier. Returns the carrier id.
 */
export async function upsertCarrierWithTariffs(spec: CarrierTariffSpec): Promise<string> {
  const carrierId = await upsertTestCarrier(spec);
  const versionId = await upsertTestTariffVersion(carrierId, {
    supportsBaremDestek: spec.supportsBaremDestek ?? false,
    maxBaremDesi: spec.maxBaremDesi ?? 10,
    maxBaremEligibleDeliveryDuration: 1,
  });
  await upsertTestVersionRows(versionId, spec.desiRows, spec.baremRows);
  return carrierId;
}

/** One dated tariff version of a test carrier: its start, Barem attributes and rows. */
export interface TestTariffVersionSpec {
  readonly effectiveFrom: Date;
  readonly supportsBaremDestek: boolean;
  readonly maxBaremDesi: number;
  /** The Barem delivery window in days; defaults to 1. */
  readonly maxBaremEligibleDeliveryDuration?: number;
  /** Prices the return of a table 1 order at table 1; defaults to false. */
  readonly baremAppliesToReturns?: boolean;
  readonly desiRows: CarrierTariffSpec['desiRows'];
  readonly baremRows: CarrierTariffSpec['baremRows'];
}

export interface VersionedCarrierTariffSpec extends TestCarrierIdentity {
  readonly versions: readonly TestTariffVersionSpec[];
}

/**
 * Upserts a dedicated carrier (TEST-prefixed code) with one tariff version per entry
 * of `spec.versions`, each starting at its own instant with its own Barem attributes
 * and rows. Idempotent like upsertCarrierWithTariffs; the caller deletes the carrier
 * when done (its versions and rows cascade). Returns the carrier id.
 */
export async function upsertCarrierWithTariffVersions(
  spec: VersionedCarrierTariffSpec,
): Promise<string> {
  const carrierId = await upsertTestCarrier(spec);
  for (const version of spec.versions) {
    const versionId = await upsertTestTariffVersion(
      carrierId,
      {
        supportsBaremDestek: version.supportsBaremDestek,
        maxBaremDesi: version.maxBaremDesi,
        maxBaremEligibleDeliveryDuration: version.maxBaremEligibleDeliveryDuration ?? 1,
        baremAppliesToReturns: version.baremAppliesToReturns ?? false,
      },
      version.effectiveFrom,
    );
    await upsertTestVersionRows(versionId, version.desiRows, version.baremRows);
  }
  return carrierId;
}

/** Creates one more Trendyol store in an existing org (for store-isolation tests). */
export async function createAdditionalStore(params: {
  readonly organizationId: string;
  readonly name?: string;
}): Promise<string> {
  const store = await prisma.store.create({
    data: {
      organizationId: params.organizationId,
      name: params.name ?? 'Other Store',
      platform: 'TRENDYOL',
      environment: 'PRODUCTION',
      externalAccountId: randomUUID(),
      status: 'ACTIVE',
      credentials: 'x',
      shippingTariffSource: 'TRENDYOL_CONTRACT',
    },
  });
  return store.id;
}

/**
 * Writes one own shipping tariff version and its rows directly (the test sets the
 * version number and, optionally, backdates `effectiveFrom`; omitted, the database
 * writes the transaction start). The rows copy the version's organization and store, as
 * the composite foreign key requires.
 */
export async function createOwnTariffVersion(params: {
  readonly organizationId: string;
  readonly storeId: string;
  readonly version: number;
  readonly effectiveFrom?: Date;
  readonly rows: ReadonlyArray<{ readonly desi: number; readonly priceNet: string }>;
}): Promise<void> {
  const version = await prisma.ownShippingTariffVersion.create({
    data: {
      organizationId: params.organizationId,
      storeId: params.storeId,
      version: params.version,
      ...(params.effectiveFrom === undefined ? {} : { effectiveFrom: params.effectiveFrom }),
    },
  });
  if (params.rows.length === 0) {
    return;
  }
  await prisma.ownShippingTariffRow.createMany({
    data: params.rows.map((row) => ({
      organizationId: version.organizationId,
      storeId: version.storeId,
      versionId: version.id,
      desi: row.desi,
      priceNet: row.priceNet,
    })),
  });
}

/**
 * Creates a bare order (no items) in an existing org + store with a given order
 * date. Enough for the queue tests, which read the orders table only: the store-
 * and sweep-scope cases need several orders, dated apart, in one store without the
 * full parcel setup.
 */
export async function seedBareOrder(params: {
  readonly organizationId: string;
  readonly storeId: string;
  readonly orderDate?: Date;
  readonly status?: OrderStatus;
  /** See SeedMelontikOptions.sellerInputsFinalAt. */
  readonly sellerInputsFinalAt?: Date | null;
  /** The order's seller cargo agreement flag (default false). */
  readonly usesSellerCargoAgreement?: boolean;
}): Promise<string> {
  const order = await prisma.order.create({
    data: {
      organizationId: params.organizationId,
      storeId: params.storeId,
      platformOrderId: `bare-${randomUUID().slice(0, 8)}`,
      orderDate: params.orderDate ?? MELONTIK.orderDate,
      status: params.status ?? 'DELIVERED',
      isExportSale: false,
      fastDelivery: false,
      fastDeliveryType: null,
      usesSellerCargoAgreement: params.usesSellerCargoAgreement ?? false,
      sellerInputsFinalAt: params.sellerInputsFinalAt ?? null,
    },
  });
  return order.id;
}

/**
 * Deletes the organization's rows from both seller-input history logs: "the writes
 * so far were fixture setup, not history". Once the history triggers exist, a test
 * that arranges a past-dated order's fixture with a desi UPDATE, a link DELETE or a
 * link quantity UPDATE gets a log row stamped now, after that order's day end, so the
 * day-end reconstruction would return the value from before the arrangement. A quantity
 * UPDATE also moves the live link's own `attached_at` to now, which this does not undo.
 */
export async function clearSellerInputHistory(organizationId: string): Promise<void> {
  await prisma.costLinkRemoval.deleteMany({ where: { organizationId } });
  await prisma.variantDesiChange.deleteMany({ where: { organizationId } });
}

/**
 * Restamps the organization's seller-input history rows (`detached_at`,
 * `changed_at`) to `at`: "the writes so far happened at `at`". The live link of a
 * quantity change keeps the `attached_at` the change gave it.
 */
export async function backdateSellerInputHistory(organizationId: string, at: Date): Promise<void> {
  await prisma.costLinkRemoval.updateMany({
    where: { organizationId },
    data: { detachedAt: at },
  });
  await prisma.variantDesiChange.updateMany({
    where: { organizationId },
    data: { changedAt: at },
  });
}

/**
 * Attaches an extra single-version profile to a variant and returns the profile id. The
 * role defaults to COGS (a product cost); `type: CostProfileType.OTHER` makes it an extra
 * expense, which alone may be charged once per order (`chargeBasis`). The version's `effectiveFrom` and the link's `attachedAt` default to
 * COST_FIXTURE_EPOCH.
 */
export async function attachCostProfile(params: {
  readonly organizationId: string;
  readonly storeId: string;
  readonly productVariantId: string;
  readonly amountGross: string;
  readonly vatRate: string;
  readonly type?: CostProfileType;
  /** How the profile and its version are charged (default per unit). */
  readonly chargeBasis?: CostChargeBasis;
  readonly changedAt?: Date;
  readonly effectiveFrom?: Date;
  readonly attachedAt?: Date;
  /** The link's quantity (default 1). The database refuses another value on an extra expense. */
  readonly quantity?: number;
}): Promise<string> {
  const type = params.type ?? CostProfileType.COGS;
  const chargeBasis = params.chargeBasis ?? CostChargeBasis.PER_UNIT;
  const profile = await prisma.costProfile.create({
    data: {
      organizationId: params.organizationId,
      storeId: params.storeId,
      name: `${type} ${randomUUID().slice(0, 8)}`,
      type,
      chargeBasis,
      amountGross: params.amountGross,
      vatRate: params.vatRate,
    },
  });
  await prisma.costProfileVersion.create({
    data: {
      profileId: profile.id,
      organizationId: params.organizationId,
      version: 1,
      name: profile.name,
      type,
      chargeBasis,
      amountGross: params.amountGross,
      vatRate: params.vatRate,
      changedFields: [],
      changedAt: params.changedAt ?? MELONTIK.costEffectiveFrom,
      effectiveFrom: params.effectiveFrom ?? COST_FIXTURE_EPOCH,
    },
  });
  await prisma.productVariantCostProfile.create({
    data: {
      organizationId: params.organizationId,
      productVariantId: params.productVariantId,
      profileId: profile.id,
      quantity: params.quantity ?? 1,
      attachedAt: params.attachedAt ?? COST_FIXTURE_EPOCH,
    },
  });
  return profile.id;
}

/**
 * A second order in the parcel's store with the same items (same variants, amounts
 * and order rates) and the same cargo name. Until it is recomputed it has no capture and
 * the engine prices it with the live values: the control for a captured order.
 */
export async function seedUncapturedTwin(parcel: MelontikParcel): Promise<string> {
  const source = await prisma.order.findFirstOrThrow({
    where: { id: parcel.orderId, organizationId: parcel.organizationId },
    include: { items: true },
  });
  const twin = await prisma.order.create({
    data: {
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      platformOrderId: `twin-${randomUUID().slice(0, 8)}`,
      orderDate: source.orderDate,
      status: source.status,
      isExportSale: source.isExportSale,
      fastDelivery: source.fastDelivery,
      fastDeliveryType: source.fastDeliveryType,
      usesSellerCargoAgreement: source.usesSellerCargoAgreement,
      cargoProviderName: source.cargoProviderName,
    },
  });
  for (const item of source.items) {
    await prisma.orderItem.create({
      data: {
        orderId: twin.id,
        organizationId: parcel.organizationId,
        productVariantId: item.productVariantId,
        quantity: item.quantity,
        barcode: item.barcode,
        lineListGross: item.lineListGross,
        lineSaleGross: item.lineSaleGross,
        lineSellerDiscountGross: item.lineSellerDiscountGross,
        saleVatRate: item.saleVatRate,
        orderCommissionRatePct: item.orderCommissionRatePct,
      },
    });
  }
  return twin.id;
}

/**
 * Makes item A sell five units next to item B's one. Each unit of both products weighs a
 * fifth of a desi, so the parcel stays inside the test carriers' tariff rows.
 */
export async function sellFiveUnitsOfItemA(parcel: MelontikParcel): Promise<void> {
  const { organizationId } = parcel;
  await prisma.orderItem.update({
    where: { id: parcel.itemA, organizationId },
    data: { quantity: 5 },
  });
  await prisma.productVariant.updateMany({
    where: { organizationId, id: { in: [parcel.variantA, parcel.variantB] } },
    data: { syncedDimensionalWeight: '0.20' },
  });
  // Fixture setup, not history: the products only ever had this desi.
  await clearSellerInputHistory(organizationId);
}

/**
 * Attaches one extra expense (4.00 unless `amountGross` says otherwise, VAT 20) to both
 * products of the parcel, charged by `chargeBasis`, and returns its profile id. It is in
 * force at any order date.
 */
export async function attachSharedExtraExpense(
  parcel: MelontikParcel,
  chargeBasis: CostChargeBasis,
  amountGross = '4.00',
): Promise<string> {
  const { organizationId, storeId } = parcel;
  const profileId = await attachCostProfile({
    organizationId,
    storeId,
    productVariantId: parcel.variantA,
    amountGross,
    vatRate: '20',
    type: CostProfileType.OTHER,
    chargeBasis,
  });
  await prisma.productVariantCostProfile.create({
    data: {
      organizationId,
      productVariantId: parcel.variantB,
      profileId,
      attachedAt: COST_FIXTURE_EPOCH,
    },
  });
  return profileId;
}

/**
 * The seller's edit of how a profile is charged: the profile row takes the new basis and a
 * new version carries it, with every other field of the version before it. Without
 * `effectiveFrom` the database stamps the version now, as it does for a real edit.
 */
export async function editChargeBasis(params: {
  readonly organizationId: string;
  readonly profileId: string;
  readonly chargeBasis: CostChargeBasis;
  readonly effectiveFrom?: Date;
}): Promise<void> {
  const { organizationId, profileId, chargeBasis } = params;
  const latest = await prisma.costProfileVersion.findFirstOrThrow({
    where: { organizationId, profileId },
    orderBy: { version: 'desc' },
  });
  await prisma.costProfile.update({
    where: { id: profileId, organizationId },
    data: { chargeBasis },
  });
  await prisma.costProfileVersion.create({
    data: {
      profileId,
      organizationId,
      version: latest.version + 1,
      name: latest.name,
      type: latest.type,
      chargeBasis,
      amountGross: latest.amountGross,
      vatRate: latest.vatRate,
      changedFields: ['chargeBasis'],
      ...(params.effectiveFrom === undefined ? {} : { effectiveFrom: params.effectiveFrom }),
    },
  });
}

/** Records `units` accepted return units of an item, claimed now. */
export async function acceptReturn(
  parcel: MelontikParcel,
  orderItemId: string,
  units: number,
): Promise<void> {
  const claim = await prisma.orderClaim.create({
    data: {
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      orderId: parcel.orderId,
      marketplaceClaimId: `claim-${randomUUID().slice(0, 8)}`,
      claimDate: new Date(),
      resolved: true,
    },
  });
  await prisma.orderClaimItem.createMany({
    data: Array.from({ length: units }, () => ({
      claimId: claim.id,
      orderItemId,
      marketplaceClaimItemId: `acc-${randomUUID()}`,
      reasonCode: 'DAMAGEDITEM',
      reasonName: 'reason',
      status: 'Accepted',
      acceptedBySeller: true,
      resolved: true,
    })),
  });
}

/** The rows a quick amount consists of. */
export interface QuickCostRows {
  readonly profileId: string;
  readonly versionId: string;
}

/**
 * Gives a variant a quick amount (cost entry redesign, slice 1): its own LISTING_OWN
 * profile (nameless COGS, owned by the variant), that profile's version 1 (nameless)
 * and the variant's link to it. The version's `effectiveFrom` and the link's
 * `attachedAt` are COST_FIXTURE_EPOCH, so the amount is in force at any order date.
 * The variant must not link a SHARED COGS profile any more: the purchase-source
 * trigger refuses a quick amount next to one.
 */
export async function attachQuickCost(params: {
  readonly organizationId: string;
  readonly storeId: string;
  readonly productVariantId: string;
  readonly amountGross: string;
  readonly vatRate: string;
}): Promise<QuickCostRows> {
  const profile = await prisma.costProfile.create({
    data: {
      organizationId: params.organizationId,
      storeId: params.storeId,
      scope: 'LISTING_OWN',
      ownerVariantId: params.productVariantId,
      name: null,
      type: 'COGS',
      amountGross: params.amountGross,
      vatRate: params.vatRate,
    },
  });
  const version = await prisma.costProfileVersion.create({
    data: {
      profileId: profile.id,
      organizationId: params.organizationId,
      version: 1,
      name: null,
      type: 'COGS',
      amountGross: params.amountGross,
      vatRate: params.vatRate,
      changedFields: [],
      changedAt: COST_FIXTURE_EPOCH,
      effectiveFrom: COST_FIXTURE_EPOCH,
    },
  });
  await prisma.productVariantCostProfile.create({
    data: {
      organizationId: params.organizationId,
      productVariantId: params.productVariantId,
      profileId: profile.id,
      attachedAt: COST_FIXTURE_EPOCH,
    },
  });
  return { profileId: profile.id, versionId: version.id };
}
