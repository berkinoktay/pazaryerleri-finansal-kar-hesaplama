/**
 * Integration tests for the engine reading the order profit snapshot (plan PR-2,
 * Gorev 3): `recomputeParcelProfit` captures the order's product and seller inputs
 * before it computes, and a captured order is priced with those inputs, not the live
 * ones. On a final order (seller-input marker set) a later desi correction, synced
 * rate, category rule, cost link, link quantity or cost amount, digital flag, product
 * category or brand, store shipping setting or carrier mapping edit therefore leaves its
 * stored profit as it is. While the marker is NULL the seller inputs (cost list and
 * desi) follow the order's business day (same-day edit window plan PR-1, P1-09): a
 * same-day cost, link quantity or desi change reaches the order on its next recompute.
 *
 * Every live value the suite changes is one the melontik parcel would otherwise
 * price with: the order rates are cleared (so item A resolves its commission from
 * the synced rate and item B from this suite's own category rule), the order uses
 * this suite's own carrier whose desi rows all carry distinct prices, and the new
 * cost version starts before the order date. The type on the cost profile row is the
 * one change that prices nothing: the engine reads the type of the chosen version, so
 * its test expects an uncaptured order to stay unchanged as well.
 *
 * The suite never truncates: shared reference tables (carriers, commission rules) are
 * touched only through this suite's own TEST_-prefixed carrier and its own category
 * id, which are deleted before every test and at the end. The tests of a profit rule
 * store its cutover and delete it after each test, so every other test runs with
 * no rule in force. Every test builds a fresh melontik organization; those are deleted at
 * the end (their rows cascade).
 *
 * Requires: `supabase start` + `pnpm db:test-setup` before running.
 */

import { prisma } from '@pazarsync/db';
import {
  CommissionRuleKind,
  CostChargeBasis,
  CostProfileType,
  Platform,
  ProfitIssueCode,
  ProfitLineType,
  ProfitRule,
  ProfitStatementView,
  ProfitStatus,
} from '@pazarsync/db/enums';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { PROFIT_ENGINE_VERSION } from '../../core/engine-version';
import { type ProfitLine } from '../../core/profit-line';
import { parseCostPins } from '../../core/seller-costs/cost-pins';
import { computeParcelProfit, type ComputedParcelProfit } from '../compute-parcel-profit';
import { profitContentHash } from '../content-hash';
import { recomputeParcelProfit, type RecomputeParcelResult } from '../recompute-parcel-profit';
import {
  acceptReturn,
  attachCostProfile,
  attachQuickCost,
  attachSharedExtraExpense,
  backdateSellerInputHistory,
  clearSellerInputHistory,
  editChargeBasis,
  ensureDbReachable,
  insertFinanceRecord,
  MELONTIK,
  type MelontikParcel,
  melontikSaleCycleRecordInputs,
  type SeedMelontikOptions,
  seedMelontikParcel,
  seedUncapturedTwin,
  sellFiveUnitsOfItemA,
  upsertCarrierWithTariffs,
} from './helpers/melontik-parcel';
import { perOrderExpenseRuleFrom, returnRuleFrom } from './helpers/profit-rule-cutovers';

/** This suite's own categories and brands; no seeded commission rule uses them. */
const TEST_CATEGORY_ID = 9_990_801n;
const TEST_BRAND_ID = 9_990_802n;
const TEST_OTHER_CATEGORY_ID = 9_990_803n;
const TEST_OTHER_BRAND_ID = 9_990_804n;
const SUITE_CATEGORY_IDS = [TEST_CATEGORY_ID, TEST_OTHER_CATEGORY_ID];

/** This suite's own carrier (TEST_-prefixed code, unused external id). */
const SNAPSHOT_CARRIER = {
  code: 'TEST_RECOMPUTE_SNAPSHOT',
  externalId: 990_301,
  // The order's cargo name matches only through the mapping list, never the display name.
  orderCargoName: 'Test Recompute Snapshot Kargo Marketplace',
} as const;

/** A distinct price per desi, so any desi change moves the shipping estimate. */
const SNAPSHOT_DESI_ROWS = [
  { desi: 1, priceNet: '50.00' },
  { desi: 2, priceNet: '60.00' },
  { desi: 3, priceNet: '70.00' },
  { desi: 4, priceNet: '80.00' },
  { desi: 5, priceNet: '90.00' },
] as const;

const CATEGORY_RATE = '18.00';
const CATEGORY_BRAND_RATE = '16.50';

/** A cost version start before the melontik order date (2026-10-28): in force at it. */
const BEFORE_ORDER_DATE = new Date('2026-10-01T00:00:00Z');

/** An instant on the melontik order's business day, an hour after the order. */
const ON_ORDER_DAY = new Date(MELONTIK.orderDate.getTime() + 60 * 60 * 1000);

/** A set seller-input marker: the day-close pass has made the order's seller inputs final. */
const FINAL: SeedMelontikOptions = { sellerInputsFinalAt: new Date() };

const createdOrganizationIds: string[] = [];

/** Removes this suite's carrier (versions cascade; orders' snapshot pointers clear) and its commission rules. */
async function deleteSuiteReferenceRows(): Promise<void> {
  await prisma.shippingCarrier.deleteMany({
    where: { platform: Platform.TRENDYOL, code: SNAPSHOT_CARRIER.code },
  });
  await prisma.marketplaceCommissionRate.deleteMany({
    where: { platform: Platform.TRENDYOL, categoryId: { in: SUITE_CATEGORY_IDS } },
  });
}

/** The category rule and the category+brand rule of this suite's category. */
async function seedSuiteCommissionRules(): Promise<void> {
  const common = {
    platform: Platform.TRENDYOL,
    categoryId: TEST_CATEGORY_ID,
    categoryName: 'Recompute snapshot test category',
    parentCategoryName: null,
    paymentTermDays: 60,
    segmentOverrides: {},
    fetchedAt: new Date(),
    sourceScreen: 'CategoryCommissionPaymentTerms',
  };
  await prisma.marketplaceCommissionRate.createMany({
    data: [
      {
        ...common,
        ruleKind: CommissionRuleKind.CATEGORY,
        brandId: null,
        brandName: null,
        baseRate: CATEGORY_RATE,
      },
      {
        ...common,
        ruleKind: CommissionRuleKind.CATEGORY_BRAND,
        brandId: TEST_BRAND_ID,
        brandName: 'Recompute snapshot test brand',
        baseRate: CATEGORY_BRAND_RATE,
      },
    ],
  });
}

/** Upserts this suite's carrier with its mapping list and distinct desi prices. */
function upsertSnapshotCarrier(orderCargoNames: readonly string[]): Promise<string> {
  return upsertCarrierWithTariffs({
    code: SNAPSHOT_CARRIER.code,
    externalId: SNAPSHOT_CARRIER.externalId,
    orderCargoNames,
    desiRows: SNAPSHOT_DESI_ROWS,
    baremRows: [],
  });
}

/**
 * The melontik parcel priced only by values this suite can change: the order uses
 * this suite's carrier, both order rates are cleared, item A's variant carries a
 * synced rate (15) and item B falls to this suite's category rule. `opts` reach the
 * melontik seed (the seller-input marker among them).
 */
async function seedSnapshotParcel(opts: SeedMelontikOptions = {}): Promise<MelontikParcel> {
  await upsertSnapshotCarrier([SNAPSHOT_CARRIER.orderCargoName]);
  const parcel = await seedMelontikParcel(opts);
  createdOrganizationIds.push(parcel.organizationId);
  await prisma.order.update({
    where: { id: parcel.orderId },
    data: { cargoProviderName: SNAPSHOT_CARRIER.orderCargoName },
  });
  await prisma.orderItem.updateMany({
    where: { organizationId: parcel.organizationId, orderId: parcel.orderId },
    data: { orderCommissionRatePct: null },
  });
  await prisma.product.updateMany({
    where: { organizationId: parcel.organizationId, storeId: parcel.storeId },
    data: { categoryId: TEST_CATEGORY_ID, brandId: TEST_BRAND_ID },
  });
  await prisma.productVariant.update({
    where: { id: parcel.variantA },
    data: { syncedCommissionRate: '15.00' },
  });
  return parcel;
}

/** Runs one recompute in its own transaction, as the queue drain does. */
function recompute(parcel: MelontikParcel): Promise<RecomputeParcelResult> {
  return prisma.$transaction(
    (tx) =>
      recomputeParcelProfit(tx, {
        organizationId: parcel.organizationId,
        orderId: parcel.orderId,
      }),
    { maxWait: 15000, timeout: 30000 },
  );
}

/** Both stored statement views of the order: status, net profit and content hash. */
function readStatements(orderId: string) {
  return prisma.orderProfitStatement.findMany({
    where: { orderId },
    orderBy: { view: 'asc' },
    select: { view: true, status: true, netProfit: true, contentHash: true },
  });
}

/** Both stored statement views' product cost, as text, in view order. */
async function readCostGross(
  orderId: string,
): Promise<{ readonly view: ProfitStatementView; readonly costGross: string }[]> {
  const rows = await prisma.orderProfitStatement.findMany({
    where: { orderId },
    orderBy: { view: 'asc' },
    select: { view: true, costGross: true },
  });
  return rows.map((row) => ({ view: row.view, costGross: row.costGross.toString() }));
}

/** The stored item-level line of the given type, if any. */
function readStoredItemLine(parcel: MelontikParcel, type: ProfitLineType, orderItemId: string) {
  return prisma.profitLine.findFirst({
    where: { orderId: parcel.orderId, organizationId: parcel.organizationId, type, orderItemId },
    select: { amountGross: true, inputs: true },
  });
}

/** The stored cost pins of the parcel's two items. */
async function readCostPins(parcel: MelontikParcel): Promise<{ id: string; pins: unknown }[]> {
  const rows = await prisma.orderItem.findMany({
    where: { orderId: parcel.orderId, organizationId: parcel.organizationId },
    orderBy: { id: 'asc' },
    select: { id: true, snapshotCostPins: true },
  });
  return rows.map((row) => ({ id: row.id, pins: row.snapshotCostPins }));
}

/**
 * The order's stored lines and both statement views: every figure and the lines'
 * inputs, without row ids, timestamps and the engine version, in a stable order.
 */
async function readStoredProfit(parcel: MelontikParcel) {
  const where = { orderId: parcel.orderId, organizationId: parcel.organizationId };
  const lines = await prisma.profitLine.findMany({
    where,
    orderBy: [{ type: 'asc' }, { certainty: 'asc' }, { amountGross: 'asc' }],
    omit: { id: true, engineVersion: true, createdAt: true, updatedAt: true },
  });
  const statements = await prisma.orderProfitStatement.findMany({
    where,
    orderBy: { view: 'asc' },
    omit: {
      id: true,
      engineVersion: true,
      computedAt: true,
      createdAt: true,
      updatedAt: true,
    },
  });
  return { lines, statements };
}

/** A quantity change of the variant's one cost link (the trigger stamps it now). */
async function setLinkQuantity(
  parcel: MelontikParcel,
  productVariantId: string,
  quantity: number,
): Promise<void> {
  await prisma.productVariantCostProfile.updateMany({
    where: { organizationId: parcel.organizationId, productVariantId },
    data: { quantity },
  });
}

/**
 * Gives a variant's purchase cost a new amount, as a new version in force at the order
 * date (versions are never edited in place).
 */
async function changePurchaseCost(
  parcel: MelontikParcel,
  productVariantId: string,
  amountGross: string,
): Promise<void> {
  const { organizationId } = parcel;
  const { profile } = await prisma.productVariantCostProfile.findFirstOrThrow({
    where: { organizationId, productVariantId, profile: { type: CostProfileType.COGS } },
    select: { profile: { select: { id: true, name: true } } },
  });
  await prisma.costProfile.update({
    where: { id: profile.id, organizationId },
    data: { amountGross },
  });
  await prisma.costProfileVersion.create({
    data: {
      profileId: profile.id,
      organizationId,
      version: 2,
      name: profile.name,
      type: CostProfileType.COGS,
      amountGross,
      vatRate: '10',
      changedFields: ['amountGross'],
      effectiveFrom: BEFORE_ORDER_DATE,
    },
  });
}

/** Moves the parcel's order to another order date (time-relative tests pass "now"-based dates). */
async function setOrderDate(parcel: MelontikParcel, orderDate: Date): Promise<void> {
  await prisma.order.update({
    where: { id: parcel.orderId, organizationId: parcel.organizationId },
    data: { orderDate },
  });
}

/** Computes an order on the read-only path (no capture, nothing written). */
function computeReadOnly(organizationId: string, orderId: string): Promise<ComputedParcelProfit> {
  return prisma.$transaction((tx) => computeParcelProfit(tx, { organizationId, orderId }));
}

/** The content hash the writer would store for a computed order. */
function contentHashOf(computed: ComputedParcelProfit): string {
  return profitContentHash({
    engineVersion: PROFIT_ENGINE_VERSION,
    settings: computed.settings,
    lines: computed.lines,
    allocations: computed.allocations,
    statements: [computed.estimate, computed.bestKnown],
  });
}

/** The computed line of the given type (and item, for an item-level line), if any. */
function findLine(
  computed: ComputedParcelProfit,
  type: ProfitLineType,
  orderItemId: string | null = null,
): ProfitLine | undefined {
  return computed.lines.find((line) => line.type === type && line.orderItemId === orderItemId);
}

/**
 * Adds a third item to the parcel's order after its capture: a new variant in this
 * suite's category and brand (no synced rate, desi 1, a cost in force at the order
 * date) and an order line without its own rate. Returns the new order item id.
 */
async function addUncapturedItem(parcel: MelontikParcel): Promise<string> {
  const product = await prisma.product.create({
    data: {
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      platformContentId: 100_003n,
      productMainId: 'main-bc-c',
      title: 'Melontik bc-c',
      categoryId: TEST_CATEGORY_ID,
      brandId: TEST_BRAND_ID,
    },
  });
  const variant = await prisma.productVariant.create({
    data: {
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      productId: product.id,
      platformVariantId: 200_003n,
      barcode: 'bc-c',
      stockCode: 'sku-bc-c',
      salePrice: '200.00',
      listPrice: '200.00',
      syncedDimensionalWeight: '1',
      isDigital: false,
    },
  });
  await attachCostProfile({
    organizationId: parcel.organizationId,
    storeId: parcel.storeId,
    productVariantId: variant.id,
    amountGross: '80.00',
    vatRate: '10',
    effectiveFrom: BEFORE_ORDER_DATE,
  });
  const item = await prisma.orderItem.create({
    data: {
      orderId: parcel.orderId,
      organizationId: parcel.organizationId,
      productVariantId: variant.id,
      quantity: 1,
      barcode: 'bc-c',
      lineListGross: '200.00',
      lineSaleGross: '200.00',
      lineSellerDiscountGross: '0.00',
      saleVatRate: '10',
      orderCommissionRatePct: null,
    },
  });
  return item.id;
}

/** One change of a live product or seller input. */
type LiveInputChange = (parcel: MelontikParcel) => Promise<void>;

/**
 * Every live product and seller input the parcel is priced with, each as one change.
 * On its own, each one moves the parcel's profit when the engine reads live values.
 */
const LIVE_INPUT_CHANGES = {
  // Product card: the seller corrects item A's desi 1 -> 3 (parcel desi 2 -> 4).
  // Owner rule (Berkin 2026-11-23): an order's desi is the one in force at the end of
  // its Istanbul business day, for an uncaptured order too. A correction made now is
  // after the melontik order's day end and would not move any order of that day, so
  // its history row is placed on the order's day: it is the desi that day ended with.
  desiCorrection: async (parcel) => {
    await prisma.productVariant.update({
      where: { id: parcel.variantA },
      data: { dimensionalWeightOverride: '3.00' },
    });
    await backdateSellerInputHistory(parcel.organizationId, ON_ORDER_DAY);
  },
  // Product sync: item A's synced commission rate 15 -> 25.
  syncedRate: async (parcel) => {
    await prisma.productVariant.update({
      where: { id: parcel.variantA },
      data: { syncedCommissionRate: '25.00' },
    });
  },
  // Shared reference: this suite's category rules (item B's rate) change.
  categoryRule: async () => {
    await prisma.marketplaceCommissionRate.updateMany({
      where: {
        platform: Platform.TRENDYOL,
        categoryId: TEST_CATEGORY_ID,
        ruleKind: CommissionRuleKind.CATEGORY,
      },
      data: { baseRate: '30.00' },
    });
    await prisma.marketplaceCommissionRate.updateMany({
      where: {
        platform: Platform.TRENDYOL,
        categoryId: TEST_CATEGORY_ID,
        ruleKind: CommissionRuleKind.CATEGORY_BRAND,
      },
      data: { baseRate: '28.00' },
    });
  },
  // Seller cost: item A's link is replaced by another profile.
  costLink: async (parcel) => {
    await prisma.productVariantCostProfile.deleteMany({
      where: { organizationId: parcel.organizationId, productVariantId: parcel.variantA },
    });
    await attachCostProfile({
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      productVariantId: parcel.variantA,
      amountGross: '300.00',
      vatRate: '10',
      effectiveFrom: BEFORE_ORDER_DATE,
    });
  },
  // Seller cost: item A's product contains 10 pieces of its cost instead of 1. The edit
  // is stamped now, after the melontik order's day; its rows are placed on that day (the
  // closed period ends there and the link's current one starts there).
  linkQuantity: async (parcel) => {
    await setLinkQuantity(parcel, parcel.variantA, 10);
    await backdateSellerInputHistory(parcel.organizationId, ON_ORDER_DAY);
    await prisma.productVariantCostProfile.updateMany({
      where: { organizationId: parcel.organizationId, productVariantId: parcel.variantA },
      data: { attachedAt: ON_ORDER_DAY },
    });
  },
  // Seller cost: item B's profile gets a new amount.
  costAmount: async (parcel) => {
    await changePurchaseCost(parcel, parcel.variantB, '199.00');
  },
  // Product card: item A becomes digital, so it leaves the parcel desi (2 -> 1).
  digitalFlag: async (parcel) => {
    await prisma.productVariant.update({
      where: { id: parcel.variantA },
      data: { isDigital: true },
    });
  },
  // Product card: the products move to another category with its own rule, so item B
  // resolves 22 from that rule instead of 16.5.
  productCategory: async (parcel) => {
    await prisma.marketplaceCommissionRate.create({
      data: {
        platform: Platform.TRENDYOL,
        ruleKind: CommissionRuleKind.CATEGORY,
        categoryId: TEST_OTHER_CATEGORY_ID,
        brandId: null,
        categoryName: 'Recompute snapshot other category',
        parentCategoryName: null,
        brandName: null,
        baseRate: '22.00',
        paymentTermDays: 60,
        segmentOverrides: {},
        fetchedAt: new Date(),
        sourceScreen: 'CategoryCommissionPaymentTerms',
      },
    });
    await prisma.product.updateMany({
      where: { organizationId: parcel.organizationId, storeId: parcel.storeId },
      data: { categoryId: TEST_OTHER_CATEGORY_ID },
    });
  },
  // Product card: the products move to another brand, so item B falls from the
  // category+brand rule (16.5) to the category rule (18).
  productBrand: async (parcel) => {
    await prisma.product.updateMany({
      where: { organizationId: parcel.organizationId, storeId: parcel.storeId },
      data: { brandId: TEST_OTHER_BRAND_ID },
    });
  },
  // The store's shipping tariff source is no live input of an order (PR-6b D1: the
  // order's own seller-agreement flag decides it), so it moves no order and is not here.
  // Carrier mapping: the order's cargo name is no longer on the carrier's list.
  carrierMapping: async () => {
    await upsertSnapshotCarrier([]);
  },
} satisfies Readonly<Record<string, LiveInputChange>>;

/**
 * Item A's profile row turns into an extra expense; its versions keep the type they
 * were written with. No live input: every order, captured or not, is priced with the
 * type of the version it chose, so this change moves nothing.
 */
async function changeProfileRowType(parcel: MelontikParcel): Promise<void> {
  const linkA = await prisma.productVariantCostProfile.findFirstOrThrow({
    where: { organizationId: parcel.organizationId, productVariantId: parcel.variantA },
    select: { profileId: true },
  });
  await prisma.costProfile.update({
    where: { id: linkA.profileId, organizationId: parcel.organizationId },
    data: { type: CostProfileType.OTHER },
  });
}

/** LIVE_INPUT_CHANGES as (name, change) pairs, in declaration order. */
const LIVE_INPUT_CHANGE_LIST: readonly (readonly [string, LiveInputChange])[] =
  Object.entries(LIVE_INPUT_CHANGES);

/** Applies every change of LIVE_INPUT_CHANGES, one after the other. */
async function changeLiveInputs(parcel: MelontikParcel): Promise<void> {
  for (const [, change] of LIVE_INPUT_CHANGE_LIST) {
    await change(parcel);
  }
}

describe('recomputeParcelProfit with the order profit snapshot', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await deleteSuiteReferenceRows();
    await seedSuiteCommissionRules();
  });

  afterAll(async () => {
    await deleteSuiteReferenceRows();
    await prisma.organization.deleteMany({ where: { id: { in: createdOrganizationIds } } });
  });

  it('a final stored order keeps its profit when product and seller inputs change after intake', async () => {
    const parcel = await seedSnapshotParcel(FINAL);

    const first = await recompute(parcel);
    expect(first.changed).toBe(true);
    expect(first.bestKnown.status).toBe(ProfitStatus.ESTIMATED);
    const before = await readStatements(parcel.orderId);
    expect(before.map((row) => row.view)).toEqual([
      ProfitStatementView.ESTIMATE,
      ProfitStatementView.BEST_KNOWN,
    ]);
    expect(before.every((row) => row.netProfit !== null)).toBe(true);

    await changeLiveInputs(parcel);

    const second = await recompute(parcel);
    expect(second.changed).toBe(false);
    const after = await readStatements(parcel.orderId);
    expect(after).toEqual(before);
  });

  // The control for the test above, one change at a time, each on a fresh parcel: the
  // change moves an uncaptured order priced live (its seller inputs at its day end),
  // while the captured final order keeps its stored profit.
  it.each(LIVE_INPUT_CHANGE_LIST)(
    'the %s change moves an uncaptured order but not a captured final one',
    async (_name, change) => {
      const parcel = await seedSnapshotParcel(FINAL);
      const twinOrderId = await seedUncapturedTwin(parcel);
      await recompute(parcel);
      const capturedBefore = await readStatements(parcel.orderId);
      const twinBefore = contentHashOf(await computeReadOnly(parcel.organizationId, twinOrderId));

      await change(parcel);

      const twinAfter = contentHashOf(await computeReadOnly(parcel.organizationId, twinOrderId));
      expect(twinAfter).not.toBe(twinBefore);
      // The read-only path captured nothing: the twin is still priced live.
      const twin = await prisma.order.findFirstOrThrow({
        where: { id: twinOrderId, organizationId: parcel.organizationId },
        select: { profitSnapshotAt: true },
      });
      expect(twin.profitSnapshotAt).toBeNull();

      const second = await recompute(parcel);
      expect(second.changed).toBe(false);
      expect(await readStatements(parcel.orderId)).toEqual(capturedBefore);
    },
  );

  it("a change of the profile row's type alone moves neither an uncaptured order nor a captured one", async () => {
    const parcel = await seedSnapshotParcel(FINAL);
    const twinOrderId = await seedUncapturedTwin(parcel);
    await recompute(parcel);
    const capturedBefore = await readStatements(parcel.orderId);
    const twinBefore = contentHashOf(await computeReadOnly(parcel.organizationId, twinOrderId));

    await changeProfileRowType(parcel);

    const twinAfter = contentHashOf(await computeReadOnly(parcel.organizationId, twinOrderId));
    expect(twinAfter).toBe(twinBefore);

    const second = await recompute(parcel);
    expect(second.changed).toBe(false);
    expect(await readStatements(parcel.orderId)).toEqual(capturedBefore);
  });

  it('the read path and the persisted path agree for a captured order', async () => {
    const parcel = await seedSnapshotParcel();
    await recompute(parcel);
    const stored = await readStatements(parcel.orderId);

    // The read path writes nothing, so it would show live values if it ignored the
    // capture; change them first.
    await changeLiveInputs(parcel);

    const computed = await prisma.$transaction((tx) =>
      computeParcelProfit(tx, {
        organizationId: parcel.organizationId,
        orderId: parcel.orderId,
      }),
    );
    const storedByView = new Map(stored.map((row) => [row.view, row]));
    const views = [
      { view: ProfitStatementView.ESTIMATE, statement: computed.estimate },
      { view: ProfitStatementView.BEST_KNOWN, statement: computed.bestKnown },
    ];
    for (const { view, statement } of views) {
      const row = storedByView.get(view);
      expect(row?.status).toBe(statement.status);
      // Both sides are decimal.js values; toString() gives the same normalized text
      // for equal amounts. Null on both sides would hide a mismatch, so rule it out.
      expect(row?.netProfit).not.toBeNull();
      expect(statement.netProfit).not.toBeNull();
      expect(row?.netProfit?.toString()).toBe(statement.netProfit?.toString());
    }
  });

  it('an uncaptured order is captured on its first recompute', async () => {
    const parcel = await seedSnapshotParcel();
    const orderBefore = await prisma.order.findUniqueOrThrow({
      where: { id: parcel.orderId },
      select: { profitSnapshotAt: true },
    });
    expect(orderBefore.profitSnapshotAt).toBeNull();
    const itemsBefore = await prisma.orderItem.findMany({
      where: { orderId: parcel.orderId },
      select: { profitSnapshotAt: true },
    });
    expect(itemsBefore).toHaveLength(2);
    expect(itemsBefore.every((item) => item.profitSnapshotAt === null)).toBe(true);

    await recompute(parcel);

    const orderAfter = await prisma.order.findUniqueOrThrow({
      where: { id: parcel.orderId },
      select: { profitSnapshotAt: true, snapshotCarrierId: true },
    });
    expect(orderAfter.profitSnapshotAt).not.toBeNull();
    expect(orderAfter.snapshotCarrierId).not.toBeNull();
    const itemsAfter = await prisma.orderItem.findMany({
      where: { orderId: parcel.orderId },
      select: { profitSnapshotAt: true, snapshotCostPins: true },
    });
    expect(itemsAfter).toHaveLength(2);
    expect(itemsAfter.every((item) => item.profitSnapshotAt !== null)).toBe(true);
    expect(itemsAfter.every((item) => parseCostPins(item.snapshotCostPins).length === 1)).toBe(
      true,
    );
  });

  it('a captured order reads a later-added uncaptured item live', async () => {
    // Item B was captured with this suite's category rules (18 / 16.5 -> 16.5).
    const parcel = await seedSnapshotParcel();
    await recompute(parcel);

    // A third item joins after the capture, in the same category and brand; then the
    // category rules change (30 / 28).
    const itemC = await addUncapturedItem(parcel);
    await LIVE_INPUT_CHANGES.categoryRule();

    const computed = await computeReadOnly(parcel.organizationId, parcel.orderId);
    // The captured item keeps the rate of its capture moment...
    expect(findLine(computed, ProfitLineType.COMMISSION, parcel.itemB)?.inputs).toMatchObject({
      ratePct: '16.5',
      rateSource: 'CATEGORY_BRAND',
    });
    // ...while the uncaptured item resolves from the current rule.
    expect(findLine(computed, ProfitLineType.COMMISSION, itemC)?.inputs).toMatchObject({
      ratePct: '28',
      rateSource: 'CATEGORY_BRAND',
    });
    const addedItem = await prisma.orderItem.findFirstOrThrow({
      where: { id: itemC, organizationId: parcel.organizationId },
      select: { profitSnapshotAt: true },
    });
    expect(addedItem.profitSnapshotAt).toBeNull();
  });

  it("a cost linked after the order's business day leaves BEST_KNOWN not computable with MISSING_COST", async () => {
    const parcel = await seedSnapshotParcel();
    // Item A's only profile was archived before the order: no cost in force for it.
    const linkA = await prisma.productVariantCostProfile.findFirstOrThrow({
      where: { organizationId: parcel.organizationId, productVariantId: parcel.variantA },
      select: { profileId: true },
    });
    await prisma.costProfile.update({
      where: { id: linkA.profileId, organizationId: parcel.organizationId },
      data: { archivedAt: BEFORE_ORDER_DATE },
    });
    await prisma.costProfileVersion.create({
      data: {
        profileId: linkA.profileId,
        organizationId: parcel.organizationId,
        version: 2,
        name: 'COGS bc-a',
        type: CostProfileType.COGS,
        amountGross: MELONTIK.items.a.costGross,
        vatRate: MELONTIK.costVatRate,
        changedFields: ['archivedAt'],
        effectiveFrom: BEFORE_ORDER_DATE,
        archivedAt: BEFORE_ORDER_DATE,
      },
    });

    const first = await recompute(parcel);
    expect(first.bestKnown.status).toBe(ProfitStatus.NOT_COMPUTABLE);

    // The seller attaches a new profile now, long after the order's day ended.
    await attachCostProfile({
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      productVariantId: parcel.variantA,
      amountGross: MELONTIK.items.a.costGross,
      vatRate: MELONTIK.costVatRate,
      attachedAt: new Date(),
    });

    const second = await recompute(parcel);
    expect(second.bestKnown.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(second.bestKnown.netProfit).toBeNull();
    const computed = await computeReadOnly(parcel.organizationId, parcel.orderId);
    expect(computed.bestKnown.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(computed.bestKnown.issues).toContainEqual(
      expect.objectContaining({ code: ProfitIssueCode.MISSING_COST, orderItemId: parcel.itemA }),
    );
    expect(findLine(computed, ProfitLineType.COST_COGS, parcel.itemA)).toBeUndefined();
  });

  it('a captured carrier that was later deactivated still prices the order', async () => {
    const parcel = await seedSnapshotParcel();
    const twinOrderId = await seedUncapturedTwin(parcel);
    await recompute(parcel);
    const stored = await readStatements(parcel.orderId);

    await prisma.shippingCarrier.update({
      where: { platform_code: { platform: Platform.TRENDYOL, code: SNAPSHOT_CARRIER.code } },
      data: { active: false },
    });

    // The captured order still prices its parcel desi (2) with the carrier's tariff.
    const computed = await computeReadOnly(parcel.organizationId, parcel.orderId);
    expect(findLine(computed, ProfitLineType.SHIPPING)?.inputs).toMatchObject({
      tariffKind: 'DESI',
      carrierCode: SNAPSHOT_CARRIER.code,
      desi: '2',
    });
    const storedBestKnown = stored.find((row) => row.view === ProfitStatementView.BEST_KNOWN);
    expect(storedBestKnown?.netProfit).not.toBeNull();
    expect(computed.bestKnown.netProfit?.toString()).toBe(storedBestKnown?.netProfit?.toString());
    const second = await recompute(parcel);
    expect(second.changed).toBe(false);

    // Control: an uncaptured order no longer recognizes the inactive carrier, so it gets
    // no shipping line and a blocking CARRIER_NOT_RECOGNIZED issue.
    const twin = await computeReadOnly(parcel.organizationId, twinOrderId);
    expect(findLine(twin, ProfitLineType.SHIPPING)).toBeUndefined();
    expect(twin.bestKnown.issues.map((issue) => issue.code)).toContain(
      ProfitIssueCode.CARRIER_NOT_RECOGNIZED,
    );
  });

  // Same-day edit window (plan PR-1): the engine's uncaptured-item path reads the desi
  // in force at the order's day end, like its cost.
  it('an uncaptured order prices the desi in force at its day end', async () => {
    const parcel = await seedSnapshotParcel();
    const before = await computeReadOnly(parcel.organizationId, parcel.orderId);
    expect(findLine(before, ProfitLineType.SHIPPING)?.inputs).toMatchObject({ desi: '2' });

    // Corrected now, after the order's day end: not the desi that day ended with.
    await prisma.productVariant.update({
      where: { id: parcel.variantA },
      data: { dimensionalWeightOverride: '3.00' },
    });
    const afterDayEnd = await computeReadOnly(parcel.organizationId, parcel.orderId);
    expect(findLine(afterDayEnd, ProfitLineType.SHIPPING)?.inputs).toMatchObject({ desi: '2' });

    // Positive control: the same correction placed on the order's day moves it.
    await backdateSellerInputHistory(parcel.organizationId, ON_ORDER_DAY);
    const onOrderDay = await computeReadOnly(parcel.organizationId, parcel.orderId);
    expect(findLine(onOrderDay, ProfitLineType.SHIPPING)?.inputs).toMatchObject({ desi: '4' });
    // The read-only path captured nothing.
    const order = await prisma.order.findFirstOrThrow({
      where: { id: parcel.orderId, organizationId: parcel.organizationId },
      select: { profitSnapshotAt: true },
    });
    expect(order.profitSnapshotAt).toBeNull();
  });

  it("today's order shows the new amount in both statement views after an amount edit and one recompute", async () => {
    const parcel = await seedSnapshotParcel();
    await setOrderDate(parcel, new Date());
    await recompute(parcel);
    expect(await readCostGross(parcel.orderId)).toEqual([
      { view: ProfitStatementView.ESTIMATE, costGross: '398' },
      { view: ProfitStatementView.BEST_KNOWN, costGross: '398' },
    ]);

    // The seller edits item B's cost 165 -> 199 now: a new version starts at the
    // database's transaction instant (the column default), on the order's day.
    const linkB = await prisma.productVariantCostProfile.findFirstOrThrow({
      where: { organizationId: parcel.organizationId, productVariantId: parcel.variantB },
      select: { profileId: true },
    });
    await prisma.costProfile.update({
      where: { id: linkB.profileId, organizationId: parcel.organizationId },
      data: { amountGross: '199.00' },
    });
    await prisma.costProfileVersion.create({
      data: {
        profileId: linkB.profileId,
        organizationId: parcel.organizationId,
        version: 2,
        name: 'COGS bc-b',
        type: CostProfileType.COGS,
        amountGross: '199.00',
        vatRate: MELONTIK.costVatRate,
        changedFields: ['amountGross'],
      },
    });

    const second = await recompute(parcel);
    expect(second.changed).toBe(true);
    expect(await readCostGross(parcel.orderId)).toEqual([
      { view: ProfitStatementView.ESTIMATE, costGross: '432' },
      { view: ProfitStatementView.BEST_KNOWN, costGross: '432' },
    ]);
    const costB = await readStoredItemLine(parcel, ProfitLineType.COST_COGS, parcel.itemB);
    expect(costB?.amountGross.toString()).toBe('199');
  });

  it("detach of today's order's only cost makes it MISSING_COST; re-attach makes it computable again", async () => {
    const parcel = await seedSnapshotParcel();
    await setOrderDate(parcel, new Date());
    const first = await recompute(parcel);
    expect(first.bestKnown.status).toBe(ProfitStatus.ESTIMATED);
    const linkA = await prisma.productVariantCostProfile.findFirstOrThrow({
      where: { organizationId: parcel.organizationId, productVariantId: parcel.variantA },
      select: { profileId: true },
    });

    // The seller detaches item A's only cost now, on the order's day.
    await prisma.productVariantCostProfile.deleteMany({
      where: { organizationId: parcel.organizationId, productVariantId: parcel.variantA },
    });
    const detached = await recompute(parcel);
    expect(detached.bestKnown.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    const computed = await computeReadOnly(parcel.organizationId, parcel.orderId);
    expect(computed.bestKnown.issues).toContainEqual(
      expect.objectContaining({ code: ProfitIssueCode.MISSING_COST, orderItemId: parcel.itemA }),
    );
    expect(await readStoredItemLine(parcel, ProfitLineType.COST_COGS, parcel.itemA)).toBeNull();

    // Re-attached the same day (the database stamps the link now).
    await prisma.productVariantCostProfile.create({
      data: {
        organizationId: parcel.organizationId,
        productVariantId: parcel.variantA,
        profileId: linkA.profileId,
      },
    });
    const reattached = await recompute(parcel);
    expect(reattached.bestKnown.status).toBe(ProfitStatus.ESTIMATED);
    const costA = await readStoredItemLine(parcel, ProfitLineType.COST_COGS, parcel.itemA);
    expect(costA?.amountGross.toString()).toBe('233');
  });

  // Cost entry redesign, slice 1: a quick amount is the variant's link to its own
  // LISTING_OWN profile; the engine prices it like any COGS profile.
  it("today's order of a variant whose only cost is a quick amount gets amount x quantity as COST_COGS and pins the own version", async () => {
    const parcel = await seedSnapshotParcel();
    await setOrderDate(parcel, new Date());
    // Item A's variant loses its SHARED COGS profile; the removal is fixture setup, not
    // history. Then the variant gets a quick amount, and item A sells three units.
    await prisma.productVariantCostProfile.deleteMany({
      where: { organizationId: parcel.organizationId, productVariantId: parcel.variantA },
    });
    await clearSellerInputHistory(parcel.organizationId);
    const quick = await attachQuickCost({
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      productVariantId: parcel.variantA,
      amountGross: '41.50',
      vatRate: MELONTIK.costVatRate,
    });
    await prisma.orderItem.update({
      where: { id: parcel.itemA, organizationId: parcel.organizationId },
      data: { quantity: 3 },
    });

    const result = await recompute(parcel);

    expect(result.bestKnown.status).toBe(ProfitStatus.ESTIMATED);
    const costA = await readStoredItemLine(parcel, ProfitLineType.COST_COGS, parcel.itemA);
    expect(costA?.amountGross.toString()).toBe('124.5');
    expect(costA?.inputs).toMatchObject({
      versionId: quick.versionId,
      unitAmountGross: '41.50',
      quickAmount: true,
    });
    const itemA = await prisma.orderItem.findFirstOrThrow({
      where: { id: parcel.itemA, organizationId: parcel.organizationId },
      select: { snapshotCostPins: true },
    });
    expect(itemA.snapshotCostPins).toEqual([{ versionId: quick.versionId, quantity: 1 }]);
  });

  it('a same-day quantity edit rewrites the cost line of an open order to amount x 10 x ordered quantity', async () => {
    const parcel = await seedSnapshotParcel();
    await setOrderDate(parcel, new Date());
    await prisma.orderItem.update({
      where: { id: parcel.itemB, organizationId: parcel.organizationId },
      data: { quantity: 2 },
    });
    await recompute(parcel);
    // Item A 233 x 1, item B 165 x 2.
    expect((await readCostGross(parcel.orderId)).map((row) => row.costGross)).toEqual([
      '563',
      '563',
    ]);

    await setLinkQuantity(parcel, parcel.variantB, 10);

    const second = await recompute(parcel);
    expect(second.changed).toBe(true);
    const lineB = await prisma.profitLine.findFirstOrThrow({
      where: {
        orderId: parcel.orderId,
        organizationId: parcel.organizationId,
        type: ProfitLineType.COST_COGS,
        orderItemId: parcel.itemB,
      },
      select: { amountGross: true, amountVat: true, inputs: true },
    });
    // 165 x 10 x 2, the 10% VAT taken from that amount.
    expect(lineB.amountGross.toString()).toBe('3300');
    expect(lineB.amountVat.toString()).toBe('300');
    expect(lineB.inputs).toMatchObject({ linkQuantity: '10' });
    // Item A's line stays at 233, so both views hold 3533.
    expect((await readCostGross(parcel.orderId)).map((row) => row.costGross)).toEqual([
      '3533',
      '3533',
    ]);
    // Nothing changed since: the next recompute finds the same content.
    const third = await recompute(parcel);
    expect(third.changed).toBe(false);
  });

  it('a final order keeps its pins and amounts after a quantity edit and after an engine recompute', async () => {
    const parcel = await seedSnapshotParcel(FINAL);
    // Positive control: an uncaptured order of the same items on the same day.
    const twinOrderId = await seedUncapturedTwin(parcel);
    await recompute(parcel);
    const statementsBefore = await readStatements(parcel.orderId);
    const costBefore = await readCostGross(parcel.orderId);
    const pinsBefore = await readCostPins(parcel);
    expect(costBefore.map((row) => row.costGross)).toEqual(['398', '398']);

    // The new quantity is in force at the order's day end, so the day boundary alone
    // would give 10: only the final marker keeps the order on 1.
    await LIVE_INPUT_CHANGES.linkQuantity(parcel);

    const afterEdit = await recompute(parcel);
    expect(afterEdit.changed).toBe(false);
    expect(await readStatements(parcel.orderId)).toEqual(statementsBefore);
    expect(await readCostPins(parcel)).toEqual(pinsBefore);

    // An engine bump requeues final orders too: the stored statements look like an
    // earlier engine's, so this recompute writes them again.
    await prisma.orderProfitStatement.updateMany({
      where: { orderId: parcel.orderId, organizationId: parcel.organizationId },
      data: { engineVersion: PROFIT_ENGINE_VERSION - 1, contentHash: 'earlier-engine' },
    });
    const afterBump = await recompute(parcel);
    expect(afterBump.changed).toBe(true);
    expect(await readStatements(parcel.orderId)).toEqual(statementsBefore);
    expect(await readCostGross(parcel.orderId)).toEqual(costBefore);
    expect(await readCostPins(parcel)).toEqual(pinsBefore);

    // The edit did reach the uncaptured order of the same day: item A 233 x 10.
    const twin = await computeReadOnly(parcel.organizationId, twinOrderId);
    const twinCosts = twin.lines.filter((line) => line.type === ProfitLineType.COST_COGS);
    expect(twinCosts.map((line) => line.amount.gross.toFixed(2)).sort()).toEqual([
      '165.00',
      '2330.00',
    ]);
  });

  it('a final order gains the new inputs through an engine recompute and keeps every figure', async () => {
    const parcel = await seedSnapshotParcel(FINAL);
    await sellFiveUnitsOfItemA(parcel);
    await attachSharedExtraExpense(parcel, CostChargeBasis.PER_UNIT);
    await recompute(parcel);
    const before = await readStoredProfit(parcel);
    // (233 + 4) x 5 and 165 + 4.
    expect(before.statements.map((row) => row.costGross.toFixed(2))).toEqual([
      '1354.00',
      '1354.00',
    ]);

    /** Every stored item cost line as 'item id|version id', sorted. */
    const recordedVersions = async (): Promise<string[]> => {
      const rows = await prisma.$queryRaw<{ orderItemId: string; versionId: string | null }[]>`
        SELECT order_item_id::text AS "orderItemId", inputs->>'versionId' AS "versionId"
        FROM profit_lines
        WHERE order_id = ${parcel.orderId}::uuid
          AND organization_id = ${parcel.organizationId}::uuid
          AND type IN ('COST_COGS', 'COST_OTHER')`;
      return rows.map((row) => `${row.orderItemId}|${row.versionId ?? 'none'}`).sort();
    };

    // The order as an earlier engine left it: its cost lines name no version, amount or
    // quick amount, and its statements carry that engine's version.
    await prisma.$executeRaw`
      UPDATE profit_lines
      SET inputs = inputs - 'versionId' - 'unitAmountGross' - 'quickAmount'
      WHERE order_id = ${parcel.orderId}::uuid
        AND organization_id = ${parcel.organizationId}::uuid`;
    await prisma.orderProfitStatement.updateMany({
      where: { orderId: parcel.orderId, organizationId: parcel.organizationId },
      data: { engineVersion: PROFIT_ENGINE_VERSION - 1, contentHash: 'earlier-engine' },
    });
    expect(await recordedVersions()).toEqual(
      [parcel.itemA, parcel.itemA, parcel.itemB, parcel.itemB].map((id) => `${id}|none`).sort(),
    );

    expect((await recompute(parcel)).changed).toBe(true);

    expect(await readStoredProfit(parcel)).toEqual(before);
    const pinned = (await readCostPins(parcel)).flatMap((item) =>
      parseCostPins(item.pins).map((pin) => `${item.id}|${pin.versionId}`),
    );
    expect(pinned).toHaveLength(4);
    expect(await recordedVersions()).toEqual(pinned.sort());
  });

  // Owner decision 4: a final order's seller inputs never move again, while
  // marketplace data keeps updating it.
  it('a final order with a later seller change keeps its cost lines while a finance record still changes the settlement line', async () => {
    const parcel = await seedSnapshotParcel(FINAL);
    const first = await recompute(parcel);
    expect(first.bestKnown.status).toBe(ProfitStatus.ESTIMATED);
    const costBefore = await readCostGross(parcel.orderId);
    expect(costBefore.map((row) => row.costGross)).toEqual(['398', '398']);

    // Seller change: item B's cost gets a new amount in force at the order's day end.
    await LIVE_INPUT_CHANGES.costAmount(parcel);
    // Marketplace data: the sale-cycle settlement records arrive.
    for (const record of melontikSaleCycleRecordInputs(parcel)) {
      await insertFinanceRecord(record);
    }

    const second = await recompute(parcel);
    // Positive control: the settlement records changed the best-known statement.
    expect(second.changed).toBe(true);
    expect(second.bestKnown.status).toBe(ProfitStatus.PARTIALLY_SETTLED);
    // The final order's cost lines are as captured.
    expect(await readCostGross(parcel.orderId)).toEqual(costBefore);
    const costB = await readStoredItemLine(parcel, ProfitLineType.COST_COGS, parcel.itemB);
    expect(costB?.amountGross.toString()).toBe('165');
  });

  describe('an extra expense whose charge basis changes', () => {
    afterEach(async () => {
      await prisma.profitRuleCutover.deleteMany({ where: { rule: ProfitRule.PER_ORDER_EXPENSE } });
    });

    /** The stored lines of the extra expense as [type, gross], the largest first. */
    async function readExpenseLines(orderId: string): Promise<string[][]> {
      const rows = await prisma.profitLine.findMany({
        where: {
          orderId,
          type: { in: [ProfitLineType.COST_OTHER, ProfitLineType.SELLER_ORDER_EXPENSE] },
        },
        orderBy: { amountGross: 'desc' },
        select: { type: true, amountGross: true },
      });
      return rows.map((row) => [row.type, row.amountGross.toFixed(2)]);
    }

    // Item A sells five units and item B one: 4.00 a unit is 24.00 in two item lines.
    const PER_UNIT_LINES = [
      [ProfitLineType.COST_OTHER, '20.00'],
      [ProfitLineType.COST_OTHER, '4.00'],
    ];
    const PER_ORDER_LINES = [[ProfitLineType.SELLER_ORDER_EXPENSE, '4.00']];

    it('a same-day basis change reprices the open order', async () => {
      const now = new Date();
      await perOrderExpenseRuleFrom(now);
      const parcel = await seedSnapshotParcel();
      await setOrderDate(parcel, now);
      await sellFiveUnitsOfItemA(parcel);
      const profileId = await attachSharedExtraExpense(parcel, CostChargeBasis.PER_UNIT);
      const edit = { organizationId: parcel.organizationId, profileId };

      await recompute(parcel);
      expect(await readExpenseLines(parcel.orderId)).toEqual(PER_UNIT_LINES);
      expect((await readCostGross(parcel.orderId)).map((row) => row.costGross)).toEqual([
        '1354',
        '1354',
      ]);

      await editChargeBasis({ ...edit, chargeBasis: CostChargeBasis.PER_ORDER });
      expect((await recompute(parcel)).changed).toBe(true);
      expect(await readExpenseLines(parcel.orderId)).toEqual(PER_ORDER_LINES);
      expect((await readCostGross(parcel.orderId)).map((row) => row.costGross)).toEqual([
        '1334',
        '1334',
      ]);

      await editChargeBasis({ ...edit, chargeBasis: CostChargeBasis.PER_UNIT });
      expect((await recompute(parcel)).changed).toBe(true);
      expect(await readExpenseLines(parcel.orderId)).toEqual(PER_UNIT_LINES);
      expect((await readCostGross(parcel.orderId)).map((row) => row.costGross)).toEqual([
        '1354',
        '1354',
      ]);
    });

    it("a basis change stamped after the day end leaves the earlier day's open order at 24.00", async () => {
      await perOrderExpenseRuleFrom(MELONTIK.orderDate);
      const parcel = await seedSnapshotParcel();
      await sellFiveUnitsOfItemA(parcel);
      const profileId = await attachSharedExtraExpense(parcel, CostChargeBasis.PER_UNIT);
      await recompute(parcel);

      // Stamped now by the database, long after the melontik order's day ended.
      await editChargeBasis({
        organizationId: parcel.organizationId,
        profileId,
        chargeBasis: CostChargeBasis.PER_ORDER,
      });
      expect((await recompute(parcel)).changed).toBe(false);
      expect(await readExpenseLines(parcel.orderId)).toEqual(PER_UNIT_LINES);

      // Positive control: the same edit placed on the order's day reprices it.
      await prisma.costProfileVersion.updateMany({
        where: { organizationId: parcel.organizationId, profileId, version: 2 },
        data: { effectiveFrom: ON_ORDER_DAY },
      });
      expect((await recompute(parcel)).changed).toBe(true);
      expect(await readExpenseLines(parcel.orderId)).toEqual(PER_ORDER_LINES);
    });

    it('a final order keeps its lines after a basis change and after an engine recompute', async () => {
      await perOrderExpenseRuleFrom(MELONTIK.orderDate);
      const parcel = await seedSnapshotParcel(FINAL);
      await sellFiveUnitsOfItemA(parcel);
      const profileId = await attachSharedExtraExpense(parcel, CostChargeBasis.PER_ORDER);
      // Positive control: an uncaptured order of the same items on the same day.
      const twinOrderId = await seedUncapturedTwin(parcel);
      await recompute(parcel);
      const statementsBefore = await readStatements(parcel.orderId);
      const pinsBefore = await readCostPins(parcel);
      expect(await readExpenseLines(parcel.orderId)).toEqual(PER_ORDER_LINES);

      // In force at the order's day end, so only the final marker keeps the order as it is.
      await editChargeBasis({
        organizationId: parcel.organizationId,
        profileId,
        chargeBasis: CostChargeBasis.PER_UNIT,
        effectiveFrom: ON_ORDER_DAY,
      });
      expect((await recompute(parcel)).changed).toBe(false);
      expect(await readExpenseLines(parcel.orderId)).toEqual(PER_ORDER_LINES);
      expect(await readCostPins(parcel)).toEqual(pinsBefore);

      // An engine bump requeues final orders too: the stored statements look like an
      // earlier engine's, so this recompute writes them again.
      await prisma.orderProfitStatement.updateMany({
        where: { orderId: parcel.orderId, organizationId: parcel.organizationId },
        data: { engineVersion: PROFIT_ENGINE_VERSION - 1, contentHash: 'earlier-engine' },
      });
      expect((await recompute(parcel)).changed).toBe(true);
      expect(await readStatements(parcel.orderId)).toEqual(statementsBefore);
      expect(await readExpenseLines(parcel.orderId)).toEqual(PER_ORDER_LINES);
      expect(await readCostPins(parcel)).toEqual(pinsBefore);

      // The edit did reach the uncaptured order of the same day.
      const twin = await computeReadOnly(parcel.organizationId, twinOrderId);
      expect(findLine(twin, ProfitLineType.SELLER_ORDER_EXPENSE)).toBeUndefined();
      expect(
        twin.lines
          .filter((line) => line.type === ProfitLineType.COST_OTHER)
          .map((line) => line.amount.gross.toFixed(2))
          .sort(),
      ).toEqual(['20.00', '4.00']);
    });
  });

  describe('an accepted return under the return cost rule', () => {
    /** The melontik order's business day ends exactly at a cutover set from this date. */
    const NEXT_DAY = new Date(MELONTIK.orderDate.getTime() + 24 * 60 * 60 * 1000);

    afterEach(async () => {
      await prisma.profitRuleCutover.deleteMany({
        where: { rule: ProfitRule.RETURN_PURCHASE_COST_ONLY },
      });
    });

    /** The stored cost return lines with their gross and inputs, the largest first. */
    async function readCostReturns(parcel: MelontikParcel) {
      const rows = await prisma.profitLine.findMany({
        where: {
          orderId: parcel.orderId,
          organizationId: parcel.organizationId,
          type: ProfitLineType.COST_RETURN,
        },
        orderBy: { amountGross: 'desc' },
        select: { amountGross: true, inputs: true },
      });
      return rows.map((row) => ({ amountGross: row.amountGross.toFixed(2), inputs: row.inputs }));
    }

    it('a final order of the cutover day returns the purchase cost it was frozen with', async () => {
      await returnRuleFrom(MELONTIK.orderDate);
      const parcel = await seedSnapshotParcel(FINAL);
      await sellFiveUnitsOfItemA(parcel);
      await attachSharedExtraExpense(parcel, CostChargeBasis.PER_UNIT);
      // Positive control: an uncaptured order of the same items on the same day.
      const twinOrderId = await seedUncapturedTwin(parcel);
      await recompute(parcel);
      expect((await readCostGross(parcel.orderId)).map((row) => row.costGross)).toEqual([
        '1354',
        '1354',
      ]);

      // In force at the order's day end, so only the final marker keeps the order on 233.00.
      await changePurchaseCost(parcel, parcel.variantA, '300.00');
      await acceptReturn(parcel, parcel.itemA, 2);
      expect((await recompute(parcel)).changed).toBe(true);

      const returned = await readCostReturns(parcel);
      expect(returned).toHaveLength(1);
      expect(returned[0]).toMatchObject({
        amountGross: '466.00',
        inputs: { returnOf: ProfitLineType.COST_COGS },
      });
      expect((await readCostGross(parcel.orderId)).map((row) => row.costGross)).toEqual([
        '888',
        '888',
      ]);

      // The new amount did reach the uncaptured order of the same day: item A 300 x 5.
      const twin = await computeReadOnly(parcel.organizationId, twinOrderId);
      expect(
        twin.lines
          .filter((line) => line.type === ProfitLineType.COST_COGS)
          .map((line) => line.amount.gross.toFixed(2))
          .sort(),
      ).toEqual(['1500.00', '165.00']);
    });

    it('a final returned order of an earlier day keeps its lines and figures through an engine recompute', async () => {
      const parcel = await seedSnapshotParcel(FINAL);
      await sellFiveUnitsOfItemA(parcel);
      await attachSharedExtraExpense(parcel, CostChargeBasis.PER_UNIT);
      await acceptReturn(parcel, parcel.itemA, 2);
      await recompute(parcel);
      const before = await readStoredProfit(parcel);
      expect(before.statements.map((row) => row.costGross.toFixed(2))).toEqual([
        '880.00',
        '880.00',
      ]);
      expect(await readCostReturns(parcel)).toEqual([
        { amountGross: '466.00', inputs: { returnOf: ProfitLineType.COST_COGS } },
        { amountGross: '8.00', inputs: { returnOf: ProfitLineType.COST_OTHER } },
      ]);

      // The rule starts on a later day, and an engine bump requeues final orders too: the
      // stored statements look like an earlier engine's, so this recompute writes them again.
      await returnRuleFrom(NEXT_DAY);
      await prisma.orderProfitStatement.updateMany({
        where: { orderId: parcel.orderId, organizationId: parcel.organizationId },
        data: { engineVersion: PROFIT_ENGINE_VERSION - 1, contentHash: 'earlier-engine' },
      });
      expect((await recompute(parcel)).changed).toBe(true);
      expect(await readStoredProfit(parcel)).toEqual(before);

      // Positive control: the same order under a rule from its own day keeps the expense spent.
      await returnRuleFrom(MELONTIK.orderDate);
      expect((await recompute(parcel)).changed).toBe(true);
      expect((await readCostReturns(parcel)).map((row) => row.amountGross)).toEqual(['466.00']);
    });
  });
});
