import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  BufferEntryStatus,
  CostProfileType,
  OrderStatus,
  ProductVariantStatus,
} from '@pazarsync/db/enums';
import {
  type CostPin,
  drainProfitRecomputeQueue,
  parseCostPins,
  recomputeParcelProfit,
  sameCostPins,
} from '@pazarsync/profit';
import { getBusinessDateAnchor } from '@pazarsync/utils';

import { CostProfileNotArchivedError, CostProfileNotFoundError, NotFoundError } from '@/lib/errors';
import {
  archiveCostProfile,
  restoreCostProfile,
  updateCostProfile,
} from '@/services/cost-profile.service';
import {
  getTodayOrderImpact,
  TODAY_IMPACT_PRODUCT_SAMPLE_LIMIT,
  type TodayOrderImpact,
  type TodayOrderImpactChange,
} from '@/services/today-order-impact.service';

import { seedCalculableTrendyolOrder } from '../../helpers/calculable-order';
import { completedBusinessDayInstant, openBusinessDayInstant } from '../../helpers/completed-day';
import { ensureDbReachable, prisma, truncateAll } from '../../helpers/db';
import {
  COST_FIXTURE_EPOCH,
  createBufferEntry,
  createCostProfile,
  createMembership,
  createOrder,
  createOrderItem,
  createOrganization,
  createProduct,
  createProductVariant,
  createQuickCost,
  createStore,
  createUserProfile,
  type CreateOrderOverrides,
} from '../../helpers/factories';

interface StoreFixture {
  orgId: string;
  storeId: string;
}

async function newStore(orgId?: string): Promise<StoreFixture> {
  const organizationId = orgId ?? (await createOrganization()).id;
  const store = await createStore(organizationId);
  return { orgId: organizationId, storeId: store.id };
}

/** A product of the store with one variant (one size). */
async function productWithVariant(
  { orgId, storeId }: StoreFixture,
  title = 'Test Product',
): Promise<{ productId: string; variantId: string }> {
  const product = await createProduct(orgId, storeId, { title });
  const variant = await createProductVariant(orgId, storeId, product.id);
  return { productId: product.id, variantId: variant.id };
}

/** Another size (variant) of an existing product. */
async function addSize({ orgId, storeId }: StoreFixture, productId: string): Promise<string> {
  const variant = await createProductVariant(orgId, storeId, productId);
  return variant.id;
}

/** A cost link in force since the fixture epoch, filed under `orgId`. */
async function link(orgId: string, profileId: string, variantId: string): Promise<void> {
  await prisma.productVariantCostProfile.create({
    data: {
      organizationId: orgId,
      profileId,
      productVariantId: variantId,
      attachedAt: COST_FIXTURE_EPOCH,
    },
  });
}

interface ListingState {
  status: ProductVariantStatus;
  delistedAt: Date | null;
}

/** Sets the catalog listing state of a variant (createProductVariant has no override for it). */
async function setListingState(variantId: string, state: ListingState): Promise<void> {
  await prisma.productVariant.update({ where: { id: variantId }, data: state });
}

/** Archives a profile row directly (no version, nothing queued): the preview reads archivedAt. */
async function archiveProfile(profileId: string): Promise<void> {
  await prisma.costProfile.update({ where: { id: profileId }, data: { archivedAt: new Date() } });
}

/** One of today's orders of the store with one item of `variantId`. */
async function sellVariantToday(
  { orgId, storeId }: StoreFixture,
  variantId: string,
  overrides: CreateOrderOverrides = {},
): Promise<string> {
  const order = await createOrder(orgId, storeId, {
    orderDate: openBusinessDayInstant(),
    ...overrides,
  });
  await createOrderItem(order.id, orgId, { productVariantId: variantId });
  return order.id;
}

/** A variant with explicit desi columns (the synced column defaults to 0, not null). */
async function variantWithDesi(
  fixture: StoreFixture,
  desi: { override: string | null; synced: string | null; isDigital?: boolean },
): Promise<string> {
  const { variantId } = await productWithVariant(fixture);
  await prisma.productVariant.update({
    where: { id: variantId },
    data: {
      dimensionalWeightOverride: desi.override,
      syncedDimensionalWeight: desi.synced,
      isDigital: desi.isDigital ?? false,
    },
  });
  return variantId;
}

function impactOf(
  { orgId, storeId }: StoreFixture,
  change: TodayOrderImpactChange,
): Promise<TodayOrderImpact> {
  return getTodayOrderImpact({ organizationId: orgId, storeId, change });
}

const BUFFER_LINE_GROSS = '50.00';
const SHARED_BARCODE = 'BC-SHARED';
// Fixed ids: the lower one is inserted LAST, so only an explicit id order (not the
// insertion order) names it as the barcode's variant.
const LOW_VARIANT_ID = '00000000-0000-4000-8000-000000000001';
const HIGH_VARIANT_ID = 'ffffffff-ffff-4fff-bfff-ffffffffffff';

async function barcodeOf(variantId: string): Promise<string> {
  const variant = await prisma.productVariant.findUniqueOrThrow({
    where: { id: variantId },
    select: { barcode: true },
  });
  return variant.barcode;
}

/** A buffered (waiting) order of the store with one line per barcode; today and PENDING by default. */
async function bufferOrder(
  { orgId, storeId }: StoreFixture,
  barcodes: readonly string[],
  overrides: { status?: BufferEntryStatus; orderDate?: Date } = {},
): Promise<void> {
  await createBufferEntry(orgId, storeId, {
    orderDate: overrides.orderDate ?? getBusinessDateAnchor(),
    status: overrides.status ?? BufferEntryStatus.PENDING,
    mappedOrder: {
      lines: barcodes.map((barcode) => ({
        barcode,
        quantity: 1,
        lineSaleGross: BUFFER_LINE_GROSS,
      })),
    },
  });
}

/**
 * Two variants of one product of the store that share SHARED_BARCODE. A buffered line
 * names the barcode's lowest-id variant (findFirstVariantByBarcode), so it names
 * `lowId` and never `highId`. `highDesi` is written together with the high variant's
 * id, so the low variant stays the last row written.
 */
async function variantsSharingBarcode(
  fixture: StoreFixture,
  highDesi: { dimensionalWeightOverride?: string; syncedDimensionalWeight?: null } = {},
): Promise<{ lowId: string; highId: string }> {
  const product = await createProduct(fixture.orgId, fixture.storeId, { title: 'Shared barcode' });
  const high = await createProductVariant(fixture.orgId, fixture.storeId, product.id, {
    barcode: SHARED_BARCODE,
  });
  await prisma.productVariant.update({
    where: { id: high.id },
    data: { id: HIGH_VARIANT_ID, ...highDesi },
  });
  const low = await createProductVariant(fixture.orgId, fixture.storeId, product.id, {
    barcode: SHARED_BARCODE,
  });
  await prisma.productVariant.update({ where: { id: low.id }, data: { id: LOW_VARIANT_ID } });
  return { lowId: LOW_VARIANT_ID, highId: HIGH_VARIANT_ID };
}

/**
 * Buffered orders around a bare variant of the store whose barcode is `bareBarcode`.
 * Counted (3): one waiting entry of today on it per waiting status, PENDING (two lines
 * on it, counted once), PROMOTING and FAILED. Not counted, each unlike a counted entry
 * in one respect only: PERMANENT_FAILED; the last completed day; another store of the
 * organization; SHARED_BARCODE, whose first variant (`lowId`) is outside the bare set
 * while `highId` is in it.
 */
async function bufferAroundBareVariant(shop: StoreFixture, bareBarcode: string): Promise<void> {
  const otherStore = await newStore(shop.orgId);
  await bufferOrder(shop, [bareBarcode, bareBarcode]);
  await bufferOrder(shop, [bareBarcode], { status: BufferEntryStatus.PROMOTING });
  await bufferOrder(shop, [bareBarcode], { status: BufferEntryStatus.FAILED });

  await bufferOrder(shop, [bareBarcode], { status: BufferEntryStatus.PERMANENT_FAILED });
  await bufferOrder(shop, [bareBarcode], {
    orderDate: getBusinessDateAnchor(completedBusinessDayInstant(1)),
  });
  await bufferOrder(otherStore, [bareBarcode]);
  await bufferOrder(shop, [SHARED_BARCODE]);
}

interface OrdersOnOneProfile {
  userId: string;
  orgId: string;
  storeId: string;
  profileId: string;
  firstOrderId: string;
  secondOrderId: string;
  yesterdayOrderId: string;
  unrelatedOrderId: string;
  orderIds: string[];
}

/**
 * Four calculable orders of one store, each recomputed once. The first, the second and
 * yesterday's order (a completed day, seller inputs not final yet) carry a variant
 * linked to one profile only; the unrelated order keeps its own profile. Each link is
 * in force since the fixture epoch, so it was in force at yesterday's day end too (a
 * link stamped now would make the yesterday control vacuous).
 */
async function seedOrdersOnOneProfile(): Promise<OrdersOnOneProfile> {
  const user = await createUserProfile();
  const org = await createOrganization();
  await createMembership(org.id, user.id);
  const store = await createStore(org.id);

  const firstOrderId = await seedCalculableTrendyolOrder(org.id, store.id);
  const secondOrderId = await seedCalculableTrendyolOrder(org.id, store.id);
  const yesterdayOrderId = await seedCalculableTrendyolOrder(org.id, store.id);
  const unrelatedOrderId = await seedCalculableTrendyolOrder(org.id, store.id);

  const variantOf = async (orderId: string): Promise<string> => {
    const item = await prisma.orderItem.findFirstOrThrow({
      where: { organizationId: org.id, orderId },
    });
    if (item.productVariantId === null) throw new Error('expected the item to carry a variant');
    return item.productVariantId;
  };
  const sharedLink = await prisma.productVariantCostProfile.findFirstOrThrow({
    where: { organizationId: org.id, productVariantId: await variantOf(firstOrderId) },
  });
  const profileId = sharedLink.profileId;

  // The second and yesterday's orders move onto the first order's profile.
  for (const orderId of [secondOrderId, yesterdayOrderId]) {
    const variantId = await variantOf(orderId);
    await prisma.productVariantCostProfile.deleteMany({
      where: { organizationId: org.id, productVariantId: variantId },
    });
    await link(org.id, profileId, variantId);
  }
  // Yesterday's order: a completed day, seller inputs not final yet (marker null).
  await prisma.order.update({
    where: { id: yesterdayOrderId },
    data: { orderDate: completedBusinessDayInstant(1) },
  });

  const orderIds = [firstOrderId, secondOrderId, yesterdayOrderId, unrelatedOrderId];
  for (const orderId of orderIds) {
    await prisma.$transaction(
      (tx) => recomputeParcelProfit(tx, { organizationId: org.id, orderId }),
      { maxWait: 15_000, timeout: 30_000 },
    );
  }

  return {
    userId: user.id,
    orgId: org.id,
    storeId: store.id,
    profileId,
    firstOrderId,
    secondOrderId,
    yesterdayOrderId,
    unrelatedOrderId,
    orderIds,
  };
}

/** The cost pins on each seeded order's items. */
async function pinnedByOrder(seeded: OrdersOnOneProfile): Promise<Map<string, CostPin[]>> {
  const items = await prisma.orderItem.findMany({
    where: { organizationId: seeded.orgId, orderId: { in: seeded.orderIds } },
    select: { orderId: true, snapshotCostPins: true },
  });
  return new Map(items.map((item) => [item.orderId, parseCostPins(item.snapshotCostPins)]));
}

/** The orders whose cost pins differ between two reads. */
function ordersWithChangedPins(
  before: ReadonlyMap<string, CostPin[]>,
  after: ReadonlyMap<string, CostPin[]>,
): Set<string> {
  return new Set(
    [...after]
      .filter(([orderId, pins]) => !sameCostPins(before.get(orderId) ?? [], pins))
      .map(([orderId]) => orderId),
  );
}

/**
 * Drains the recompute queue and fails on any failed recompute. A failed recompute rolls
 * back, keeps the order's earlier pins and leaves its queue row, and the drain does not
 * throw, so without this check an unchanged pin would prove nothing.
 */
async function drainWithoutFailures(): Promise<void> {
  const drained = await drainProfitRecomputeQueue(prisma, { batchSize: 10 });
  expect(drained.failedOrderIds).toEqual([]);
}

describe('today-order impact service', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  // --- counting ------------------------------------------------------------

  it("counts today's orders of every variant linked to the profile", async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop, 'Product A');
    const b = await productWithVariant(shop, 'Product B');
    await link(shop.orgId, profile.id, a.variantId);
    await link(shop.orgId, profile.id, b.variantId);

    await sellVariantToday(shop, a.variantId);
    await sellVariantToday(shop, a.variantId);
    await sellVariantToday(shop, b.variantId);
    const both = await sellVariantToday(shop, a.variantId);
    await createOrderItem(both, shop.orgId, { productVariantId: b.variantId });

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: profile.id });

    expect(impact.changedOrderCount).toBe(4);
    expect(impact.uncalculableOrderCount).toBe(0);
    // An edit leaves no variant without a cost: every changed order is told as recalculated.
    expect(impact.recalculatedOrderCount).toBe(4);
  });

  it('counts an order once when it carries two linked variants', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop, 'Product A');
    const b = await productWithVariant(shop, 'Product B');
    await link(shop.orgId, profile.id, a.variantId);
    await link(shop.orgId, profile.id, b.variantId);
    const orderId = await sellVariantToday(shop, a.variantId);
    await createOrderItem(orderId, shop.orgId, { productVariantId: b.variantId });

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: profile.id });

    expect(impact.changedOrderCount).toBe(1);
  });

  it('does not count a non-final order of the last completed day', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    await link(shop.orgId, profile.id, a.variantId);
    // Yesterday's order whose seller inputs are not final yet (marker null).
    await sellVariantToday(shop, a.variantId, { orderDate: completedBusinessDayInstant(1) });
    await sellVariantToday(shop, a.variantId);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: profile.id });

    expect(impact.changedOrderCount).toBe(1);
    expect(impact.recalculatedOrderCount).toBe(1); // today's order only
  });

  it('does not count a cancelled order of today', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    await link(shop.orgId, profile.id, a.variantId);
    await sellVariantToday(shop, a.variantId, { status: OrderStatus.CANCELLED });
    await sellVariantToday(shop, a.variantId);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: profile.id });

    expect(impact.changedOrderCount).toBe(1);
    expect(impact.recalculatedOrderCount).toBe(1); // the order that is not cancelled
  });

  it('an archived profile changes nothing', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop, 'Product A');
    const b = await productWithVariant(shop, 'Product B');
    await link(shop.orgId, profile.id, a.variantId);
    await link(shop.orgId, profile.id, b.variantId);
    await sellVariantToday(shop, a.variantId);
    const change: TodayOrderImpactChange = { kind: 'COST_PROFILE_EDIT', profileId: profile.id };

    // Positive control: while active, the order is counted and the edit reaches both products.
    const active = await impactOf(shop, change);
    expect(active.changedOrderCount).toBe(1);
    expect(active.sharedAcrossProducts).toBe(true);

    await prisma.costProfile.update({
      where: { id: profile.id },
      data: { archivedAt: new Date() },
    });
    const impact = await impactOf(shop, change);

    expect(impact.changedOrderCount).toBe(0);
    expect(impact.uncalculableOrderCount).toBe(0);
    // The flag an edit asks on: false, so saving an archived profile never asks.
    expect(impact.sharedAcrossProducts).toBe(false);
  });

  it('an order row filed under another organization is not counted', async () => {
    const shop = await newStore();
    const orgB = await createOrganization();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    await link(shop.orgId, profile.id, a.variantId);
    // Org B's id on the order, org A's store, and an item filed under org A
    // pointing at org A's variant: only the order's organization predicate drops it.
    const foreign = await createOrder(orgB.id, shop.storeId, {
      orderDate: openBusinessDayInstant(),
    });
    await createOrderItem(foreign.id, shop.orgId, { productVariantId: a.variantId });
    await sellVariantToday(shop, a.variantId);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: profile.id });

    expect(impact.changedOrderCount).toBe(1);
  });

  it('an order of another store of the organization is not counted', async () => {
    const shop = await newStore();
    const otherStore = await newStore(shop.orgId);
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    await link(shop.orgId, profile.id, a.variantId);
    // An order of the second store whose item points at the first store's variant.
    await sellVariantToday(otherStore, a.variantId);
    await sellVariantToday(shop, a.variantId);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: profile.id });

    expect(impact.changedOrderCount).toBe(1);
  });

  it('an item row filed under another organization does not make its order count', async () => {
    const shop = await newStore();
    const orgB = await createOrganization();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    await link(shop.orgId, profile.id, a.variantId);
    // Org A's order of today whose only item is filed under org B.
    const order = await createOrder(shop.orgId, shop.storeId, {
      orderDate: openBusinessDayInstant(),
    });
    await createOrderItem(order.id, orgB.id, { productVariantId: a.variantId });
    await sellVariantToday(shop, a.variantId);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: profile.id });

    expect(impact.changedOrderCount).toBe(1);
  });

  it('an item row filed under another organization neither counts nor excludes its order', async () => {
    const shop = await newStore();
    const orgB = await createOrganization();
    const detached = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const kept = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const bare = await productWithVariant(shop, 'Only detached');
    const alsoKept = await productWithVariant(shop, 'Also kept');
    await link(shop.orgId, detached.id, bare.variantId);
    await link(shop.orgId, detached.id, alsoKept.variantId);
    await link(shop.orgId, kept.id, alsoKept.variantId);

    // A kept line of org A next to a bare line filed under org B: only the organization
    // predicate of the exclusion keeps the foreign row from leaving the order out.
    const foreignBareLine = await sellVariantToday(shop, alsoKept.variantId);
    await createOrderItem(foreignBareLine, orgB.id, { productVariantId: bare.variantId });
    // Org A's order whose only line, on a changed variant, is filed under org B.
    const foreignOnly = await createOrder(shop.orgId, shop.storeId, {
      orderDate: openBusinessDayInstant(),
    });
    await createOrderItem(foreignOnly.id, orgB.id, { productVariantId: alsoKept.variantId });
    // Positive control: the same two lines, both filed under org A, leave the order out.
    const ownBareLine = await sellVariantToday(shop, alsoKept.variantId);
    await createOrderItem(ownBareLine, shop.orgId, { productVariantId: bare.variantId });

    const impact = await impactOf(shop, {
      kind: 'COST_DETACH',
      profileIds: [detached.id],
      variantIds: [bare.variantId, alsoKept.variantId],
    });

    expect(impact.changedOrderCount).toBe(2);
    expect(impact.uncalculableOrderCount).toBe(1); // the order with the own bare line
    expect(impact.recalculatedOrderCount).toBe(1); // the order with the foreign bare line
  });

  // --- products of a cost edit ----------------------------------------------

  it('variants of one product are not other products', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    const secondSize = await addSize(shop, a.productId);
    const thirdSize = await addSize(shop, a.productId);
    for (const variantId of [a.variantId, secondSize, thirdSize]) {
      await link(shop.orgId, profile.id, variantId);
    }

    const impact = await impactOf(shop, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profile.id,
      originVariantId: secondSize,
    });

    expect(impact.linkedProductCount).toBe(1);
    expect(impact.otherProductCount).toBe(0);
    expect(impact.sharedAcrossProducts).toBe(false);
    expect(impact.otherProducts).toEqual([]);
  });

  it("a second product is listed and the origin's product is not", async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop, 'Product A');
    const b = await productWithVariant(shop, 'Product B');
    await prisma.product.update({
      where: { id: b.productId },
      data: { imageUrls: ['https://cdn.example.test/b-1.jpg', 'https://cdn.example.test/b-2.jpg'] },
    });
    await link(shop.orgId, profile.id, a.variantId);
    await link(shop.orgId, profile.id, b.variantId);

    const impact = await impactOf(shop, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profile.id,
      originVariantId: a.variantId,
    });

    expect(impact.linkedProductCount).toBe(2);
    expect(impact.otherProductCount).toBe(1);
    expect(impact.sharedAcrossProducts).toBe(true);
    expect(impact.otherProducts).toEqual([
      {
        productId: b.productId,
        title: 'Product B',
        imageUrl: 'https://cdn.example.test/b-1.jpg',
      },
    ]);
  });

  it('without an origin a profile is shared from two products on, and lists both', async () => {
    const shop = await newStore();
    const shared = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const single = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop, 'Product A');
    const b = await productWithVariant(shop, 'Product B');
    await link(shop.orgId, shared.id, a.variantId);
    await link(shop.orgId, shared.id, b.variantId);
    await link(shop.orgId, single.id, a.variantId);

    const sharedImpact = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: shared.id });
    expect(sharedImpact.otherProductCount).toBe(2);
    expect(sharedImpact.sharedAcrossProducts).toBe(true);
    expect(sharedImpact.otherProducts.map((product) => product.productId)).toEqual([
      a.productId,
      b.productId,
    ]);

    const singleImpact = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: single.id });
    expect(singleImpact.linkedProductCount).toBe(1);
    expect(singleImpact.sharedAcrossProducts).toBe(false);
  });

  it("a link row that points at another organization's variant adds no product", async () => {
    const shop = await newStore();
    const foreignShop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const origin = await productWithVariant(shop, 'Origin product');
    const second = await productWithVariant(shop, 'Second product');
    await link(shop.orgId, profile.id, origin.variantId);
    await link(shop.orgId, profile.id, second.variantId);

    // Org B's product and a variant filed under org B but in org A's store, so the
    // store predicate cannot hide a missing organization predicate. The link row is
    // org A's (two single-column foreign keys, no insert guard).
    const foreignProduct = await createProduct(foreignShop.orgId, foreignShop.storeId, {
      title: 'Foreign product',
    });
    const foreignVariant = await createProductVariant(
      foreignShop.orgId,
      shop.storeId,
      foreignProduct.id,
    );
    await link(shop.orgId, profile.id, foreignVariant.id);
    await sellVariantToday(foreignShop, foreignVariant.id);

    await sellVariantToday(shop, origin.variantId);
    await sellVariantToday(shop, second.variantId);
    const ownOrdersToday = 2;

    const impact = await impactOf(shop, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profile.id,
      originVariantId: origin.variantId,
    });

    expect(impact.linkedProductCount).toBe(2); // origin product + own second product
    expect(impact.otherProducts.map((product) => product.title)).not.toContain('Foreign product');
    expect(impact.otherProducts.map((product) => product.title)).toEqual(['Second product']);
    expect(impact.changedOrderCount).toBe(ownOrdersToday);
  });

  it("a link row that points at another store's variant adds no product", async () => {
    const shop = await newStore();
    const otherStore = await newStore(shop.orgId);
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const origin = await productWithVariant(shop, 'Origin product');
    const second = await productWithVariant(shop, 'Second product');
    await link(shop.orgId, profile.id, origin.variantId);
    await link(shop.orgId, profile.id, second.variantId);

    // A variant of another store of the same organization, linked by an org A row.
    const foreign = await productWithVariant(otherStore, 'Foreign product');
    await link(shop.orgId, profile.id, foreign.variantId);
    await sellVariantToday(otherStore, foreign.variantId);

    await sellVariantToday(shop, origin.variantId);
    await sellVariantToday(shop, second.variantId);
    const ownOrdersToday = 2;

    const impact = await impactOf(shop, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profile.id,
      originVariantId: origin.variantId,
    });

    expect(impact.linkedProductCount).toBe(2); // origin product + own second product
    expect(impact.otherProducts.map((product) => product.title)).not.toContain('Foreign product');
    expect(impact.otherProducts.map((product) => product.title)).toEqual(['Second product']);
    expect(impact.changedOrderCount).toBe(ownOrdersToday);
  });

  it('returns at most five sample products and the full count', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const variantIds: string[] = [];
    for (let index = 1; index <= 7; index += 1) {
      const product = await productWithVariant(shop, `Product ${index}`);
      await link(shop.orgId, profile.id, product.variantId);
      variantIds.push(product.variantId);
    }

    const impact = await impactOf(shop, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profile.id,
      originVariantId: variantIds[0],
    });

    expect(impact.otherProducts).toHaveLength(TODAY_IMPACT_PRODUCT_SAMPLE_LIMIT);
    expect(impact.otherProductCount).toBe(6);
    expect(impact.linkedProductCount).toBe(7);
    // Ordered by title; the origin's product (Product 1) is left out.
    expect(impact.otherProducts.map((product) => product.title)).toEqual([
      'Product 2',
      'Product 3',
      'Product 4',
      'Product 5',
      'Product 6',
    ]);
  });

  // --- variants of a cost edit ----------------------------------------------

  it('linkedVariantCount counts two sizes of one product plus one other product as 3', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop, 'Product A');
    const secondSizeOfA = await addSize(shop, a.productId);
    const b = await productWithVariant(shop, 'Product B');
    for (const variantId of [a.variantId, secondSizeOfA, b.variantId]) {
      await link(shop.orgId, profile.id, variantId);
    }

    const impact = await impactOf(shop, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profile.id,
      originVariantId: secondSizeOfA,
    });

    expect(impact.linkedVariantCount).toBe(3);
    expect(impact.linkedProductCount).toBe(2);
    expect(impact.otherProductCount).toBe(1);
  });

  it('linkedVariantCount counts the two sizes of the only linked product as 2', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop, 'Product A');
    const secondSizeOfA = await addSize(shop, a.productId);
    await link(shop.orgId, profile.id, a.variantId);
    await link(shop.orgId, profile.id, secondSizeOfA);

    const impact = await impactOf(shop, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profile.id,
      originVariantId: a.variantId,
    });

    expect(impact.linkedVariantCount).toBe(2);
    expect(impact.linkedProductCount).toBe(1);
    expect(impact.otherProductCount).toBe(0);
  });

  it('linkedVariantCount and linkedNotOnSaleVariantCount are 0 for an archived profile', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop, 'Product A');
    const secondSizeOfA = await addSize(shop, a.productId);
    await setListingState(secondSizeOfA, {
      status: ProductVariantStatus.NOT_ON_SALE,
      delistedAt: null,
    });
    await link(shop.orgId, profile.id, a.variantId);
    await link(shop.orgId, profile.id, secondSizeOfA);
    const change: TodayOrderImpactChange = {
      kind: 'COST_PROFILE_EDIT',
      profileId: profile.id,
      originVariantId: a.variantId,
    };

    // Positive control: while active, both sizes are counted, the closed one as not on sale.
    const active = await impactOf(shop, change);
    expect(active.linkedVariantCount).toBe(2);
    expect(active.linkedNotOnSaleVariantCount).toBe(1);

    await prisma.costProfile.update({
      where: { id: profile.id },
      data: { archivedAt: new Date() },
    });
    const impact = await impactOf(shop, change);

    expect(impact.linkedVariantCount).toBe(0);
    expect(impact.linkedNotOnSaleVariantCount).toBe(0);
  });

  it('linkedVariantCount and linkedNotOnSaleVariantCount are 0 for a kind without a product impact, though it reaches variants', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop, 'Product A');
    const secondSizeOfA = await addSize(shop, a.productId);
    await setListingState(secondSizeOfA, {
      status: ProductVariantStatus.NOT_ON_SALE,
      delistedAt: null,
    });
    await link(shop.orgId, profile.id, a.variantId);
    await link(shop.orgId, profile.id, secondSizeOfA);
    await sellVariantToday(shop, a.variantId);
    await sellVariantToday(shop, secondSizeOfA);

    const archive = await impactOf(shop, { kind: 'COST_PROFILE_ARCHIVE', profileId: profile.id });
    const quickSet = await impactOf(shop, {
      kind: 'QUICK_COST_SET',
      variantIds: [a.variantId, secondSizeOfA],
    });

    // Both kinds reach the two sold sizes (one of them not on sale), yet neither
    // computes a product impact.
    expect(archive.changedOrderCount).toBe(2);
    expect(archive.linkedVariantCount).toBe(0);
    expect(archive.linkedNotOnSaleVariantCount).toBe(0);
    expect(quickSet.changedOrderCount).toBe(2);
    expect(quickSet.linkedVariantCount).toBe(0);
    expect(quickSet.linkedNotOnSaleVariantCount).toBe(0);
  });

  // --- not-on-sale variants of a cost edit ---------------------------------

  it('linkedNotOnSaleVariantCount counts every linked variant that is not ON_SALE or is delisted', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const states: readonly ListingState[] = [
      { status: ProductVariantStatus.ON_SALE, delistedAt: null },
      { status: ProductVariantStatus.NOT_ON_SALE, delistedAt: null },
      { status: ProductVariantStatus.LOCKED, delistedAt: null },
      { status: ProductVariantStatus.BLACKLISTED, delistedAt: null },
      { status: ProductVariantStatus.ARCHIVED, delistedAt: null },
      // Delisted: the status keeps its last value when the variant leaves the feed.
      { status: ProductVariantStatus.ON_SALE, delistedAt: new Date() },
      { status: ProductVariantStatus.ON_SALE, delistedAt: null },
    ];
    for (const [index, state] of states.entries()) {
      const { variantId } = await productWithVariant(shop, `Product ${index + 1}`);
      await setListingState(variantId, state);
      await link(shop.orgId, profile.id, variantId);
    }

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: profile.id });

    expect(impact.linkedVariantCount).toBe(7);
    expect(impact.linkedNotOnSaleVariantCount).toBe(5);
  });

  it('linkedNotOnSaleVariantCount is 0 when every linked variant is on sale', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop, 'Product A');
    const secondSizeOfA = await addSize(shop, a.productId);
    const b = await productWithVariant(shop, 'Product B');
    for (const variantId of [a.variantId, secondSizeOfA, b.variantId]) {
      await setListingState(variantId, { status: ProductVariantStatus.ON_SALE, delistedAt: null });
      await link(shop.orgId, profile.id, variantId);
    }

    const impact = await impactOf(shop, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profile.id,
      originVariantId: a.variantId,
    });

    expect(impact.linkedVariantCount).toBe(3);
    expect(impact.linkedNotOnSaleVariantCount).toBe(0);
  });

  it('a not-on-sale variant of another store or organization with a link row adds nothing to either count', async () => {
    const shop = await newStore();
    const foreignShop = await newStore();
    const otherStore = await newStore(shop.orgId);
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const onSale = await productWithVariant(shop, 'On sale product');
    const closed = await productWithVariant(shop, 'Closed product');
    await setListingState(closed.variantId, {
      status: ProductVariantStatus.NOT_ON_SALE,
      delistedAt: null,
    });
    await link(shop.orgId, profile.id, onSale.variantId);
    await link(shop.orgId, profile.id, closed.variantId);

    // A variant filed under org B but in org A's store, so the store predicate cannot
    // hide a missing organization predicate; the link row is org A's.
    const foreignProduct = await createProduct(foreignShop.orgId, foreignShop.storeId, {
      title: 'Foreign product',
    });
    const foreignVariant = await createProductVariant(
      foreignShop.orgId,
      shop.storeId,
      foreignProduct.id,
    );
    await setListingState(foreignVariant.id, {
      status: ProductVariantStatus.LOCKED,
      delistedAt: null,
    });
    await link(shop.orgId, profile.id, foreignVariant.id);

    // A delisted variant of another store of the same organization, linked by an org A row.
    const otherStoreVariant = await productWithVariant(otherStore, 'Other store product');
    await setListingState(otherStoreVariant.variantId, {
      status: ProductVariantStatus.ON_SALE,
      delistedAt: new Date(),
    });
    await link(shop.orgId, profile.id, otherStoreVariant.variantId);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: profile.id });

    expect(impact.linkedVariantCount).toBe(2); // the two own variants
    expect(impact.linkedNotOnSaleVariantCount).toBe(1); // the own closed variant
  });

  // --- archive and detach ----------------------------------------------------

  it("archiving the only profile leaves today's orders bare", async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    await link(shop.orgId, profile.id, a.variantId);
    await sellVariantToday(shop, a.variantId);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_ARCHIVE', profileId: profile.id });

    expect(impact.changedOrderCount).toBe(1);
    expect(impact.uncalculableOrderCount).toBe(1);
    // The order is told once, as left without a cost.
    expect(impact.recalculatedOrderCount).toBe(0);
    expect(impact.linkedProductCount).toBe(0);
    expect(impact.sharedAcrossProducts).toBe(false);
    expect(impact.otherProducts).toEqual([]);
  });

  it('a variant that keeps another active profile is changed, not bare', async () => {
    const shop = await newStore();
    const archived = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const kept = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    await link(shop.orgId, archived.id, a.variantId);
    await link(shop.orgId, kept.id, a.variantId);
    await sellVariantToday(shop, a.variantId);
    const change: TodayOrderImpactChange = {
      kind: 'COST_PROFILE_ARCHIVE',
      profileId: archived.id,
    };

    const keptActive = await impactOf(shop, change);
    expect(keptActive.changedOrderCount).toBe(1);
    expect(keptActive.uncalculableOrderCount).toBe(0);
    expect(keptActive.recalculatedOrderCount).toBe(1);

    // The other profile is already archived: it covers nothing.
    await prisma.costProfile.update({ where: { id: kept.id }, data: { archivedAt: new Date() } });
    const keptArchived = await impactOf(shop, change);
    expect(keptArchived.uncalculableOrderCount).toBe(1);
    expect(keptArchived.recalculatedOrderCount).toBe(0);
  });

  it('detach: bare only when no active profile remains', async () => {
    const shop = await newStore();
    const detached = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const kept = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const onlyDetached = await productWithVariant(shop, 'Only detached');
    const alsoKept = await productWithVariant(shop, 'Also kept');
    await link(shop.orgId, detached.id, onlyDetached.variantId);
    await link(shop.orgId, detached.id, alsoKept.variantId);
    await link(shop.orgId, kept.id, alsoKept.variantId);
    await sellVariantToday(shop, onlyDetached.variantId);
    await sellVariantToday(shop, alsoKept.variantId);

    const impact = await impactOf(shop, {
      kind: 'COST_DETACH',
      profileIds: [detached.id],
      variantIds: [onlyDetached.variantId, alsoKept.variantId],
    });

    expect(impact.changedOrderCount).toBe(2);
    expect(impact.uncalculableOrderCount).toBe(1);
    expect(impact.recalculatedOrderCount).toBe(1); // the order of the variant that keeps a cost
  });

  it('archiving an extra-expense profile reports no bare variant and no uncalculable order', async () => {
    const shop = await newStore();
    const packaging = await createCostProfile(shop.orgId, {
      storeId: shop.storeId,
      type: CostProfileType.OTHER,
    });
    const a = await productWithVariant(shop);
    await link(shop.orgId, packaging.id, a.variantId);
    await sellVariantToday(shop, a.variantId);
    await bufferOrder(shop, [await barcodeOf(a.variantId)]);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_ARCHIVE', profileId: packaging.id });

    // The extra expense never made the variant costed: the change leaves nothing without a
    // purchase cost, and the order had no profit to recalculate either.
    expect(impact.changedOrderCount).toBe(1);
    expect(impact.uncalculableOrderCount).toBe(0);
    expect(impact.recalculatedOrderCount).toBe(0);
  });

  it.each(['COST_PROFILE_EDIT', 'COST_PROFILE_RESTORE', 'COST_DETACH'] as const)(
    '%s of an extra expense tells only the orders that have a purchase cost as recalculated',
    async (kind) => {
      const shop = await newStore();
      const packaging = await createCostProfile(shop.orgId, {
        storeId: shop.storeId,
        type: CostProfileType.OTHER,
      });
      const purchase = await createCostProfile(shop.orgId, { storeId: shop.storeId });
      const uncosted = await productWithVariant(shop, 'Extra expense only');
      const costed = await productWithVariant(shop, 'With a purchase cost');
      await link(shop.orgId, packaging.id, uncosted.variantId);
      await link(shop.orgId, packaging.id, costed.variantId);
      await link(shop.orgId, purchase.id, costed.variantId);
      await sellVariantToday(shop, uncosted.variantId);
      await sellVariantToday(shop, costed.variantId);
      if (kind === 'COST_PROFILE_RESTORE') await archiveProfile(packaging.id);

      const impact = await impactOf(
        shop,
        kind === 'COST_DETACH'
          ? {
              kind,
              profileIds: [packaging.id],
              variantIds: [uncosted.variantId, costed.variantId],
            }
          : { kind, profileId: packaging.id },
      );

      expect(impact.changedOrderCount).toBe(2);
      expect(impact.uncalculableOrderCount).toBe(0);
      expect(impact.recalculatedOrderCount).toBe(1);
    },
  );

  it('a detach blames only the variant that loses its purchase cost', async () => {
    const shop = await newStore();
    const purchase = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const packaging = await createCostProfile(shop.orgId, {
      storeId: shop.storeId,
      type: CostProfileType.OTHER,
    });
    const loses = await productWithVariant(shop, 'Loses its purchase cost');
    const hadNone = await productWithVariant(shop, 'Had no purchase cost');
    await link(shop.orgId, purchase.id, loses.variantId);
    await link(shop.orgId, packaging.id, hadNone.variantId);
    await sellVariantToday(shop, loses.variantId);
    await sellVariantToday(shop, hadNone.variantId);

    const impact = await impactOf(shop, {
      kind: 'COST_DETACH',
      profileIds: [purchase.id, packaging.id],
      variantIds: [loses.variantId, hadNone.variantId],
    });

    expect(impact.changedOrderCount).toBe(2);
    expect(impact.uncalculableOrderCount).toBe(1);
    expect(impact.recalculatedOrderCount).toBe(0);
  });

  it('archiving the only product cost profile of a variant that also has an extra expense reports the variant bare', async () => {
    const shop = await newStore();
    const purchase = await createCostProfile(shop.orgId, {
      storeId: shop.storeId,
      type: CostProfileType.COGS,
    });
    const packaging = await createCostProfile(shop.orgId, {
      storeId: shop.storeId,
      type: CostProfileType.OTHER,
    });
    const a = await productWithVariant(shop);
    await link(shop.orgId, purchase.id, a.variantId);
    await link(shop.orgId, packaging.id, a.variantId);
    await sellVariantToday(shop, a.variantId);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_ARCHIVE', profileId: purchase.id });

    expect(impact.changedOrderCount).toBe(1);
    expect(impact.uncalculableOrderCount).toBe(1);
    expect(impact.recalculatedOrderCount).toBe(0);
  });

  it('detaching an extra expense from a variant that has a product cost reports nothing bare', async () => {
    const shop = await newStore();
    const purchase = await createCostProfile(shop.orgId, {
      storeId: shop.storeId,
      type: CostProfileType.COGS,
    });
    const packaging = await createCostProfile(shop.orgId, {
      storeId: shop.storeId,
      type: CostProfileType.OTHER,
    });
    const a = await productWithVariant(shop);
    await link(shop.orgId, purchase.id, a.variantId);
    await link(shop.orgId, packaging.id, a.variantId);
    await sellVariantToday(shop, a.variantId);

    const impact = await impactOf(shop, {
      kind: 'COST_DETACH',
      profileIds: [packaging.id],
      variantIds: [a.variantId],
    });

    // The detach still reprices the order (the extra expense priced it), and the product
    // cost keeps the variant costed.
    expect(impact.changedOrderCount).toBe(1);
    expect(impact.uncalculableOrderCount).toBe(0);
    expect(impact.recalculatedOrderCount).toBe(1);
  });

  it('detach: an order carrying a bare line and a kept line is told once', async () => {
    const shop = await newStore();
    const detached = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const kept = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const onlyDetached = await productWithVariant(shop, 'Only detached');
    const alsoKept = await productWithVariant(shop, 'Also kept');
    await link(shop.orgId, detached.id, onlyDetached.variantId);
    await link(shop.orgId, detached.id, alsoKept.variantId);
    await link(shop.orgId, kept.id, alsoKept.variantId);
    const orderId = await sellVariantToday(shop, onlyDetached.variantId);
    await createOrderItem(orderId, shop.orgId, { productVariantId: alsoKept.variantId });

    const impact = await impactOf(shop, {
      kind: 'COST_DETACH',
      profileIds: [detached.id],
      variantIds: [onlyDetached.variantId, alsoKept.variantId],
    });

    expect(impact.changedOrderCount).toBe(1);
    // The order is told once, as left without a cost, never again as recalculated.
    expect(impact.uncalculableOrderCount).toBe(1);
    expect(impact.recalculatedOrderCount).toBe(0);
  });

  it('detach: a waiting buffer entry on a bare variant alone gives recalculated 0', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const bare = await productWithVariant(shop);
    await link(shop.orgId, profile.id, bare.variantId);
    await bufferOrder(shop, [await barcodeOf(bare.variantId)]);

    const impact = await impactOf(shop, {
      kind: 'COST_DETACH',
      profileIds: [profile.id],
      variantIds: [bare.variantId],
    });

    expect(impact.changedOrderCount).toBe(0);
    expect(impact.uncalculableOrderCount).toBe(1); // the waiting entry
    expect(impact.recalculatedOrderCount).toBe(0);
  });

  it('changedOrderCount equals recalculatedOrderCount plus the stored uncalculable orders in a mixed fixture', async () => {
    const shop = await newStore();
    const detached = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const kept = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const bare = await productWithVariant(shop, 'Only detached');
    const alsoKept = await productWithVariant(shop, 'Also kept');
    await link(shop.orgId, detached.id, bare.variantId);
    await link(shop.orgId, detached.id, alsoKept.variantId);
    await link(shop.orgId, kept.id, alsoKept.variantId);
    // Three of today's orders: only the bare variant, only the kept one, and both.
    await sellVariantToday(shop, bare.variantId);
    await sellVariantToday(shop, alsoKept.variantId);
    const both = await sellVariantToday(shop, bare.variantId);
    await createOrderItem(both, shop.orgId, { productVariantId: alsoKept.variantId });
    // One waiting entry of today on the bare variant.
    await bufferOrder(shop, [await barcodeOf(bare.variantId)]);

    const impact = await impactOf(shop, {
      kind: 'COST_DETACH',
      profileIds: [detached.id],
      variantIds: [bare.variantId, alsoKept.variantId],
    });

    expect(impact.changedOrderCount).toBe(3);
    expect(impact.recalculatedOrderCount).toBe(1); // the order of the kept variant only
    expect(impact.uncalculableOrderCount).toBe(3); // 2 stored orders + 1 waiting entry
    const waitingEntries = 1;
    expect(impact.changedOrderCount).toBe(
      impact.recalculatedOrderCount + impact.uncalculableOrderCount - waitingEntries,
    );
  });

  it('detach of a profile that is not linked changes nothing', async () => {
    const shop = await newStore();
    const unlinked = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const linked = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    await link(shop.orgId, linked.id, a.variantId);
    await sellVariantToday(shop, a.variantId);

    const impact = await impactOf(shop, {
      kind: 'COST_DETACH',
      profileIds: [unlinked.id],
      variantIds: [a.variantId],
    });
    expect(impact.changedOrderCount).toBe(0);
    expect(impact.uncalculableOrderCount).toBe(0);

    // Positive control: detaching the linked profile does change the order.
    const control = await impactOf(shop, {
      kind: 'COST_DETACH',
      profileIds: [linked.id],
      variantIds: [a.variantId],
    });
    expect(control.changedOrderCount).toBe(1);
    expect(control.uncalculableOrderCount).toBe(1);
  });

  // --- desi clear ------------------------------------------------------------

  it('desi clear: bare when Trendyol has no desi', async () => {
    const shop = await newStore();
    const variantId = await variantWithDesi(shop, { override: '2.00', synced: null });
    await sellVariantToday(shop, variantId);

    const impact = await impactOf(shop, { kind: 'DESI_CLEAR', variantIds: [variantId] });

    expect(impact.changedOrderCount).toBe(1);
    expect(impact.uncalculableOrderCount).toBe(1);
    expect(impact.recalculatedOrderCount).toBe(0);
  });

  it('desi clear: not bare when Trendyol has a desi', async () => {
    const shop = await newStore();
    const variantId = await variantWithDesi(shop, { override: '2.00', synced: '3.00' });
    await sellVariantToday(shop, variantId);

    const impact = await impactOf(shop, { kind: 'DESI_CLEAR', variantIds: [variantId] });

    expect(impact.changedOrderCount).toBe(1);
    expect(impact.uncalculableOrderCount).toBe(0);
    expect(impact.recalculatedOrderCount).toBe(1);
  });

  it('desi clear: a digital variant is neither changed nor bare, and a variant without an override is not changed', async () => {
    const shop = await newStore();
    const digital = await variantWithDesi(shop, {
      override: '2.00',
      synced: null,
      isDigital: true,
    });
    const noOverride = await variantWithDesi(shop, { override: null, synced: null });
    await sellVariantToday(shop, digital);
    await sellVariantToday(shop, noOverride);

    // A digital line ships no parcel: clearing its desi does not change its profit.
    const digitalImpact = await impactOf(shop, { kind: 'DESI_CLEAR', variantIds: [digital] });
    expect(digitalImpact.changedOrderCount).toBe(0);
    expect(digitalImpact.uncalculableOrderCount).toBe(0);

    // Positive control: the same order shape with a physical variant does change.
    const physical = await variantWithDesi(shop, { override: '2.00', synced: '3.00' });
    await sellVariantToday(shop, physical);
    const mixedImpact = await impactOf(shop, {
      kind: 'DESI_CLEAR',
      variantIds: [digital, physical],
    });
    expect(mixedImpact.changedOrderCount).toBe(1);
    expect(mixedImpact.uncalculableOrderCount).toBe(0);

    const noOverrideImpact = await impactOf(shop, { kind: 'DESI_CLEAR', variantIds: [noOverride] });
    expect(noOverrideImpact.changedOrderCount).toBe(0);
    expect(noOverrideImpact.uncalculableOrderCount).toBe(0);
  });

  // --- buffered (waiting) orders ---------------------------------------------

  it("archive: today's waiting buffer entries on a bare variant are left without a cost", async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const bare = await productWithVariant(shop);
    const shared = await variantsSharingBarcode(shop);
    await link(shop.orgId, profile.id, bare.variantId);
    await link(shop.orgId, profile.id, shared.highId);
    await sellVariantToday(shop, bare.variantId);
    await bufferAroundBareVariant(shop, await barcodeOf(bare.variantId));

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_ARCHIVE', profileId: profile.id });

    expect(impact.changedOrderCount).toBe(1); // stored orders only
    expect(impact.uncalculableOrderCount).toBe(4); // 1 stored order + 3 waiting entries
  });

  it("detach: today's waiting buffer entries on a bare variant are left without a cost", async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const bare = await productWithVariant(shop);
    const shared = await variantsSharingBarcode(shop);
    await link(shop.orgId, profile.id, bare.variantId);
    await link(shop.orgId, profile.id, shared.highId);
    await sellVariantToday(shop, bare.variantId);
    await bufferAroundBareVariant(shop, await barcodeOf(bare.variantId));

    const impact = await impactOf(shop, {
      kind: 'COST_DETACH',
      profileIds: [profile.id],
      variantIds: [bare.variantId, shared.highId],
    });

    expect(impact.changedOrderCount).toBe(1); // stored orders only
    expect(impact.uncalculableOrderCount).toBe(4); // 1 stored order + 3 waiting entries
  });

  it("desi clear: today's waiting buffer entries on a bare variant are left without a desi", async () => {
    const shop = await newStore();
    const bareVariantId = await variantWithDesi(shop, { override: '2.00', synced: null });
    const shared = await variantsSharingBarcode(shop, {
      dimensionalWeightOverride: '2.00',
      syncedDimensionalWeight: null,
    });
    await sellVariantToday(shop, bareVariantId);
    await bufferAroundBareVariant(shop, await barcodeOf(bareVariantId));

    const impact = await impactOf(shop, {
      kind: 'DESI_CLEAR',
      variantIds: [bareVariantId, shared.highId],
    });

    expect(impact.changedOrderCount).toBe(1); // stored orders only
    expect(impact.uncalculableOrderCount).toBe(4); // 1 stored order + 3 waiting entries
  });

  it("an edit's changed count ignores buffer entries", async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    await link(shop.orgId, profile.id, a.variantId);
    await sellVariantToday(shop, a.variantId);
    await bufferOrder(shop, [await barcodeOf(a.variantId)]);

    const edit = await impactOf(shop, { kind: 'COST_PROFILE_EDIT', profileId: profile.id });
    expect(edit.changedOrderCount).toBe(1);
    expect(edit.uncalculableOrderCount).toBe(0);

    // Positive control: the same entry counts once the change leaves its variant bare.
    const archive = await impactOf(shop, { kind: 'COST_PROFILE_ARCHIVE', profileId: profile.id });
    expect(archive.changedOrderCount).toBe(1);
    expect(archive.uncalculableOrderCount).toBe(2);
  });

  // --- quick amount ------------------------------------------------------------

  it("quick set: counts today's orders of the variants and leaves none without a cost", async () => {
    const shop = await newStore();
    const purchase = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    // No cost yet, a quick amount already in force, and a purchase profile the set
    // would detach: each is recalculated by the set.
    const uncosted = await productWithVariant(shop, 'Uncosted');
    const quick = await productWithVariant(shop, 'Quick');
    const profiled = await productWithVariant(shop, 'Profiled');
    const notInList = await productWithVariant(shop, 'Not in the list');
    await createQuickCost(shop.orgId, shop.storeId, quick.variantId);
    await link(shop.orgId, purchase.id, profiled.variantId);
    await sellVariantToday(shop, uncosted.variantId);
    await sellVariantToday(shop, uncosted.variantId);
    await sellVariantToday(shop, quick.variantId);
    await sellVariantToday(shop, profiled.variantId);
    await sellVariantToday(shop, notInList.variantId);
    // A waiting entry of today on the uncosted variant: the set gives it a cost.
    await bufferOrder(shop, [await barcodeOf(uncosted.variantId)]);

    const impact = await impactOf(shop, {
      kind: 'QUICK_COST_SET',
      variantIds: [uncosted.variantId, quick.variantId, profiled.variantId],
    });

    expect(impact.changedOrderCount).toBe(4);
    expect(impact.uncalculableOrderCount).toBe(0);
    // A quick set leaves no variant without a cost: every changed order is recalculated.
    expect(impact.recalculatedOrderCount).toBe(4);
    expect(impact.linkedProductCount).toBe(0);
    expect(impact.sharedAcrossProducts).toBe(false);
    expect(impact.otherProducts).toEqual([]);
  });

  it("quick clear: today's orders and waiting entries of a variant costed only by the quick amount are left without a cost", async () => {
    const shop = await newStore();
    const bare = await productWithVariant(shop);
    const shared = await variantsSharingBarcode(shop);
    await createQuickCost(shop.orgId, shop.storeId, bare.variantId);
    await createQuickCost(shop.orgId, shop.storeId, shared.highId);
    await sellVariantToday(shop, bare.variantId);
    await bufferAroundBareVariant(shop, await barcodeOf(bare.variantId));

    const impact = await impactOf(shop, {
      kind: 'QUICK_COST_CLEAR',
      variantIds: [bare.variantId, shared.highId],
    });

    expect(impact.changedOrderCount).toBe(1); // stored orders only
    expect(impact.uncalculableOrderCount).toBe(4); // 1 stored order + 3 waiting entries
    expect(impact.recalculatedOrderCount).toBe(0); // the stored order is told as uncalculable
  });

  it('quick clear: a variant without a quick amount is not changed', async () => {
    const shop = await newStore();
    const purchase = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const profiled = await productWithVariant(shop, 'Profiled');
    const uncosted = await productWithVariant(shop, 'Uncosted');
    const quick = await productWithVariant(shop, 'Quick');
    await link(shop.orgId, purchase.id, profiled.variantId);
    await createQuickCost(shop.orgId, shop.storeId, quick.variantId);
    for (const variantId of [profiled.variantId, uncosted.variantId, quick.variantId]) {
      await sellVariantToday(shop, variantId);
    }

    const impact = await impactOf(shop, {
      kind: 'QUICK_COST_CLEAR',
      variantIds: [profiled.variantId, uncosted.variantId],
    });
    expect(impact.changedOrderCount).toBe(0);
    expect(impact.uncalculableOrderCount).toBe(0);

    // Positive control: the quick-costed variant in the same list is changed and left bare.
    const control = await impactOf(shop, {
      kind: 'QUICK_COST_CLEAR',
      variantIds: [profiled.variantId, uncosted.variantId, quick.variantId],
    });
    expect(control.changedOrderCount).toBe(1);
    expect(control.uncalculableOrderCount).toBe(1);
  });

  it('quick clear: a variant that keeps only a shared packaging profile is left bare', async () => {
    const shop = await newStore();
    const packaging = await createCostProfile(shop.orgId, {
      storeId: shop.storeId,
      type: CostProfileType.OTHER,
    });
    const a = await productWithVariant(shop);
    await createQuickCost(shop.orgId, shop.storeId, a.variantId);
    await link(shop.orgId, packaging.id, a.variantId);
    await sellVariantToday(shop, a.variantId);
    await bufferOrder(shop, [await barcodeOf(a.variantId)]);
    const change: TodayOrderImpactChange = { kind: 'QUICK_COST_CLEAR', variantIds: [a.variantId] };

    // An extra expense is no purchase cost, so the active packaging profile does not
    // keep the variant costed once its quick amount is cleared.
    const keptActive = await impactOf(shop, change);
    expect(keptActive.changedOrderCount).toBe(1);
    expect(keptActive.uncalculableOrderCount).toBe(2); // 1 stored order + 1 waiting entry
    expect(keptActive.recalculatedOrderCount).toBe(0);

    // Archiving the packaging profile changes nothing: it never made the variant costed.
    await prisma.costProfile.update({
      where: { id: packaging.id },
      data: { archivedAt: new Date() },
    });
    const keptArchived = await impactOf(shop, change);
    expect(keptArchived.changedOrderCount).toBe(1);
    expect(keptArchived.uncalculableOrderCount).toBe(2); // 1 stored order + 1 waiting entry
    expect(keptArchived.recalculatedOrderCount).toBe(0);
  });

  it('quick set and clear: variant ids of another store or organization are dropped', async () => {
    const shop = await newStore();
    const otherStore = await newStore(shop.orgId);
    const foreignShop = await newStore();
    // A quick-costed variant of another store of the organization, and one filed under
    // another organization but in this store (so the store predicate cannot hide a
    // missing organization predicate). Each is sold today in an order of this store,
    // so an id that leaked through would be counted.
    const otherStoreVariant = (await productWithVariant(otherStore)).variantId;
    await createQuickCost(otherStore.orgId, otherStore.storeId, otherStoreVariant);
    const foreignProduct = await createProduct(foreignShop.orgId, foreignShop.storeId);
    const foreignOrgVariant = (
      await createProductVariant(foreignShop.orgId, shop.storeId, foreignProduct.id)
    ).id;
    await createQuickCost(foreignShop.orgId, shop.storeId, foreignOrgVariant);
    const own = await productWithVariant(shop);
    await createQuickCost(shop.orgId, shop.storeId, own.variantId);
    for (const variantId of [otherStoreVariant, foreignOrgVariant, own.variantId]) {
      await sellVariantToday(shop, variantId);
    }
    const foreignIds = [otherStoreVariant, foreignOrgVariant];

    const foreignSet = await impactOf(shop, { kind: 'QUICK_COST_SET', variantIds: foreignIds });
    expect(foreignSet.changedOrderCount).toBe(0);
    expect(foreignSet.uncalculableOrderCount).toBe(0);
    const foreignClear = await impactOf(shop, { kind: 'QUICK_COST_CLEAR', variantIds: foreignIds });
    expect(foreignClear.changedOrderCount).toBe(0);
    expect(foreignClear.uncalculableOrderCount).toBe(0);

    // Positive control: the store's own variant in the same list counts.
    const mixedIds = [...foreignIds, own.variantId];
    const mixedSet = await impactOf(shop, { kind: 'QUICK_COST_SET', variantIds: mixedIds });
    expect(mixedSet.changedOrderCount).toBe(1);
    expect(mixedSet.uncalculableOrderCount).toBe(0);
    const mixedClear = await impactOf(shop, { kind: 'QUICK_COST_CLEAR', variantIds: mixedIds });
    expect(mixedClear.changedOrderCount).toBe(1);
    expect(mixedClear.uncalculableOrderCount).toBe(1);
  });

  // --- restore of an archived profile ----------------------------------------

  it("restore: counts today's orders of the variants still linked to an archived profile, with the linked counts", async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const kept = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop, 'Product A');
    const secondSizeOfA = await addSize(shop, a.productId);
    const b = await productWithVariant(shop, 'Product B');
    await setListingState(secondSizeOfA, {
      status: ProductVariantStatus.NOT_ON_SALE,
      delistedAt: null,
    });
    for (const variantId of [a.variantId, secondSizeOfA, b.variantId]) {
      await link(shop.orgId, profile.id, variantId);
      await sellVariantToday(shop, variantId);
    }
    // Product B keeps another active profile, so it has a cost today without this one.
    await link(shop.orgId, kept.id, b.variantId);
    await archiveProfile(profile.id);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_RESTORE', profileId: profile.id });

    expect(impact.changedOrderCount).toBe(3);
    // The two sizes of product A have no cost without the profile; product B has one.
    expect(impact.uncalculableOrderCount).toBe(2);
    // Product B's order is repriced; the two orders of product A get their cost back and
    // are told only there, never twice.
    expect(impact.recalculatedOrderCount).toBe(1);
    expect(impact.linkedVariantCount).toBe(3);
    expect(impact.linkedProductCount).toBe(2);
    expect(impact.linkedNotOnSaleVariantCount).toBe(1);
    // No origin product: two linked products are not "shared", and none is listed.
    expect(impact.otherProductCount).toBe(0);
    expect(impact.sharedAcrossProducts).toBe(false);
    expect(impact.otherProducts).toEqual([]);
  });

  it('restore: a profile that is not archived is refused with CostProfileNotArchivedError', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    await link(shop.orgId, profile.id, a.variantId);
    await sellVariantToday(shop, a.variantId);
    const change: TodayOrderImpactChange = { kind: 'COST_PROFILE_RESTORE', profileId: profile.id };

    await expect(impactOf(shop, change)).rejects.toBeInstanceOf(CostProfileNotArchivedError);

    // Positive control: once archived, the same change is answered with its counts.
    await archiveProfile(profile.id);
    await expect(impactOf(shop, change)).resolves.toMatchObject({
      changedOrderCount: 1,
      uncalculableOrderCount: 1,
      linkedVariantCount: 1,
    });
  });

  it("restore: a link row to another store's or organization's variant adds nothing", async () => {
    const shop = await newStore();
    const foreignShop = await newStore();
    const otherStore = await newStore(shop.orgId);
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const own = await productWithVariant(shop, 'Own product');
    await link(shop.orgId, profile.id, own.variantId);
    await sellVariantToday(shop, own.variantId);

    // A variant filed under org B but in org A's store, so the store predicate cannot
    // hide a missing organization predicate, and a variant of another store of org A.
    // Both are linked by org A rows, not on sale, without another cost and sold today.
    const foreignProduct = await createProduct(foreignShop.orgId, foreignShop.storeId, {
      title: 'Foreign product',
    });
    const foreignVariant = await createProductVariant(
      foreignShop.orgId,
      shop.storeId,
      foreignProduct.id,
    );
    const otherStoreVariant = await productWithVariant(otherStore, 'Other store product');
    for (const variantId of [foreignVariant.id, otherStoreVariant.variantId]) {
      await setListingState(variantId, { status: ProductVariantStatus.LOCKED, delistedAt: null });
      await link(shop.orgId, profile.id, variantId);
    }
    await sellVariantToday(foreignShop, foreignVariant.id);
    await sellVariantToday(otherStore, otherStoreVariant.variantId);
    await archiveProfile(profile.id);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_RESTORE', profileId: profile.id });

    expect(impact.linkedVariantCount).toBe(1); // the own variant
    expect(impact.linkedProductCount).toBe(1);
    expect(impact.linkedNotOnSaleVariantCount).toBe(0);
    expect(impact.changedOrderCount).toBe(1);
    expect(impact.uncalculableOrderCount).toBe(1);
  });

  it("restore: today's waiting buffer entries on a variant without a cost count as uncalculable, never as changed", async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const bare = await productWithVariant(shop);
    const shared = await variantsSharingBarcode(shop);
    await link(shop.orgId, profile.id, bare.variantId);
    await link(shop.orgId, profile.id, shared.highId);
    await sellVariantToday(shop, bare.variantId);
    await bufferAroundBareVariant(shop, await barcodeOf(bare.variantId));
    await archiveProfile(profile.id);

    const impact = await impactOf(shop, { kind: 'COST_PROFILE_RESTORE', profileId: profile.id });

    expect(impact.changedOrderCount).toBe(1); // stored orders only
    expect(impact.uncalculableOrderCount).toBe(4); // 1 stored order + 3 waiting entries
    // The stored order gets its cost back (told once, above); the entries add nothing here.
    expect(impact.recalculatedOrderCount).toBe(0);
  });

  // --- not found -------------------------------------------------------------

  it('a profile of another store of the same organization is not found', async () => {
    const shop = await newStore();
    const otherStore = await newStore(shop.orgId);
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const change: TodayOrderImpactChange = { kind: 'COST_PROFILE_EDIT', profileId: profile.id };

    await expect(impactOf(otherStore, change)).rejects.toBeInstanceOf(CostProfileNotFoundError);
    await expect(impactOf(shop, change)).resolves.toMatchObject({ changedOrderCount: 0 });
  });

  it('an origin variant of another store is not found', async () => {
    const shop = await newStore();
    const otherStore = await newStore(shop.orgId);
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const own = await productWithVariant(shop);
    const foreign = await productWithVariant(otherStore);

    await expect(
      impactOf(shop, {
        kind: 'COST_PROFILE_EDIT',
        profileId: profile.id,
        originVariantId: foreign.variantId,
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
    await expect(
      impactOf(shop, {
        kind: 'COST_PROFILE_EDIT',
        profileId: profile.id,
        originVariantId: own.variantId,
      }),
    ).resolves.toMatchObject({ changedOrderCount: 0 });
  });

  // --- the count is the number that changes ----------------------------------

  it('the count equals the orders whose pinned cost versions changed after the queue drains', async () => {
    const seeded = await seedOrdersOnOneProfile();
    const pinnedBefore = await pinnedByOrder(seeded);
    expect(pinnedBefore.get(seeded.yesterdayOrderId)?.length).toBeGreaterThan(0);

    const impact = await getTodayOrderImpact({
      organizationId: seeded.orgId,
      storeId: seeded.storeId,
      change: { kind: 'COST_PROFILE_EDIT', profileId: seeded.profileId },
    });

    await updateCostProfile(
      seeded.orgId,
      seeded.profileId,
      { amountGross: '75.00' },
      seeded.userId,
    );
    // Yesterday's order is queued by the edit (non-final), so the control is real.
    expect(
      await prisma.profitRecomputeRequest.findUnique({
        where: { orderId: seeded.yesterdayOrderId },
      }),
    ).not.toBeNull();
    await drainWithoutFailures();
    // ...and it was recomputed: its request left the queue.
    expect(
      await prisma.profitRecomputeRequest.findUnique({
        where: { orderId: seeded.yesterdayOrderId },
      }),
    ).toBeNull();

    const changedOrderIds = ordersWithChangedPins(pinnedBefore, await pinnedByOrder(seeded));

    expect(impact.changedOrderCount).toBe(2);
    expect(changedOrderIds.size).toBe(impact.changedOrderCount);
    expect(changedOrderIds.has(seeded.yesterdayOrderId)).toBe(false); // queued, not re-pinned
    expect(changedOrderIds.has(seeded.unrelatedOrderId)).toBe(false);
  });

  it('restore: after the queue drains, changedOrderCount equals the orders whose pinned costs changed', async () => {
    const seeded = await seedOrdersOnOneProfile();
    await archiveCostProfile(seeded.orgId, seeded.profileId, seeded.userId);
    await drainWithoutFailures();
    const pinnedBefore = await pinnedByOrder(seeded);
    // The archive happened today: yesterday's order keeps the cost it had at its day end.
    expect(pinnedBefore.get(seeded.yesterdayOrderId)?.length).toBeGreaterThan(0);

    const impact = await getTodayOrderImpact({
      organizationId: seeded.orgId,
      storeId: seeded.storeId,
      change: { kind: 'COST_PROFILE_RESTORE', profileId: seeded.profileId },
    });

    await restoreCostProfile(seeded.orgId, seeded.profileId, seeded.userId, 'KEEP');
    // Yesterday's order is queued by the restore (non-final), so the control is real.
    expect(
      await prisma.profitRecomputeRequest.findUnique({
        where: { orderId: seeded.yesterdayOrderId },
      }),
    ).not.toBeNull();
    await drainWithoutFailures();
    // ...and it was recomputed: its request left the queue.
    expect(
      await prisma.profitRecomputeRequest.findUnique({
        where: { orderId: seeded.yesterdayOrderId },
      }),
    ).toBeNull();

    const changedOrderIds = ordersWithChangedPins(pinnedBefore, await pinnedByOrder(seeded));

    expect(impact.changedOrderCount).toBe(2);
    // The profile was the only cost of its variants, so both of today's orders were bare.
    expect(impact.uncalculableOrderCount).toBe(2);
    expect(changedOrderIds.size).toBe(impact.changedOrderCount);
    expect(changedOrderIds.has(seeded.firstOrderId)).toBe(true);
    expect(changedOrderIds.has(seeded.secondOrderId)).toBe(true);
    expect(changedOrderIds.has(seeded.yesterdayOrderId)).toBe(false); // queued, not re-pinned
    expect(changedOrderIds.has(seeded.unrelatedOrderId)).toBe(false);
  });

  it("restore with REMOVE: after the queue drains, no earlier day's pinned costs change and today's orders stay without the cost", async () => {
    const seeded = await seedOrdersOnOneProfile();
    await archiveCostProfile(seeded.orgId, seeded.profileId, seeded.userId);
    await drainWithoutFailures();
    const pinnedBefore = await pinnedByOrder(seeded);
    // The archive happened today: yesterday's order keeps the cost it had at its day end.
    expect(pinnedBefore.get(seeded.yesterdayOrderId)?.length).toBeGreaterThan(0);

    const impact = await getTodayOrderImpact({
      organizationId: seeded.orgId,
      storeId: seeded.storeId,
      change: { kind: 'COST_PROFILE_RESTORE', profileId: seeded.profileId },
    });

    const restored = await restoreCostProfile(
      seeded.orgId,
      seeded.profileId,
      seeded.userId,
      'REMOVE',
    );
    // The links of today's two orders and yesterday's order are gone.
    expect(restored.changedVariantCount).toBe(3);
    expect(
      await prisma.productVariantCostProfile.count({ where: { profileId: seeded.profileId } }),
    ).toBe(0);
    // Yesterday's order is queued by the removal (non-final), so the control is real.
    expect(
      await prisma.profitRecomputeRequest.findUnique({
        where: { orderId: seeded.yesterdayOrderId },
      }),
    ).not.toBeNull();
    await drainWithoutFailures();
    // ...and it was recomputed: its request left the queue.
    expect(
      await prisma.profitRecomputeRequest.findUnique({
        where: { orderId: seeded.yesterdayOrderId },
      }),
    ).toBeNull();

    const pinnedAfter = await pinnedByOrder(seeded);

    // No order is re-pinned: yesterday's order keeps the version in force at its day end
    // (its removed link is still in force there), and the unrelated order keeps its own.
    expect(ordersWithChangedPins(pinnedBefore, pinnedAfter).size).toBe(0);
    expect(pinnedAfter.get(seeded.yesterdayOrderId)).toEqual(
      pinnedBefore.get(seeded.yesterdayOrderId),
    );
    // Today's orders stay as the archive left them, without the profile's cost: exactly
    // the orders the preview reported as left without a cost.
    expect(impact.uncalculableOrderCount).toBe(2);
    expect(pinnedAfter.get(seeded.firstOrderId)).toEqual([]);
    expect(pinnedAfter.get(seeded.secondOrderId)).toEqual([]);
  });
});
