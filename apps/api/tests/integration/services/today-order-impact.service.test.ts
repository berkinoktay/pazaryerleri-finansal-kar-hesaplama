import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { OrderStatus } from '@pazarsync/db/enums';
import { drainProfitRecomputeQueue, recomputeParcelProfit } from '@pazarsync/profit';

import { CostProfileNotFoundError, NotFoundError } from '@/lib/errors';
import { updateCostProfile } from '@/services/cost-profile.service';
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
  createCostProfile,
  createMembership,
  createOrder,
  createOrderItem,
  createOrganization,
  createProduct,
  createProductVariant,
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
  });

  it('an archived profile changes nothing', async () => {
    const shop = await newStore();
    const profile = await createCostProfile(shop.orgId, { storeId: shop.storeId });
    const a = await productWithVariant(shop);
    await link(shop.orgId, profile.id, a.variantId);
    await sellVariantToday(shop, a.variantId);
    const change: TodayOrderImpactChange = { kind: 'COST_PROFILE_EDIT', profileId: profile.id };

    // Positive control: while active, the order is counted.
    expect((await impactOf(shop, change)).changedOrderCount).toBe(1);

    await prisma.costProfile.update({
      where: { id: profile.id },
      data: { archivedAt: new Date() },
    });
    const impact = await impactOf(shop, change);

    expect(impact.changedOrderCount).toBe(0);
    expect(impact.uncalculableOrderCount).toBe(0);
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

    // The other profile is already archived: it covers nothing.
    await prisma.costProfile.update({ where: { id: kept.id }, data: { archivedAt: new Date() } });
    const keptArchived = await impactOf(shop, change);
    expect(keptArchived.uncalculableOrderCount).toBe(1);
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
  });

  it('desi clear: not bare when Trendyol has a desi', async () => {
    const shop = await newStore();
    const variantId = await variantWithDesi(shop, { override: '2.00', synced: '3.00' });
    await sellVariantToday(shop, variantId);

    const impact = await impactOf(shop, { kind: 'DESI_CLEAR', variantIds: [variantId] });

    expect(impact.changedOrderCount).toBe(1);
    expect(impact.uncalculableOrderCount).toBe(0);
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

    // The second and yesterday's orders move onto the first order's profile. Each
    // link is in force since the fixture epoch, so it was in force at yesterday's
    // day end too (a link stamped now would make the yesterday control vacuous).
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

    const pinnedByOrder = async (): Promise<Map<string, string[]>> => {
      const items = await prisma.orderItem.findMany({
        where: { organizationId: org.id, orderId: { in: orderIds } },
        select: { orderId: true, snapshotCostProfileVersionIds: true },
      });
      return new Map(items.map((item) => [item.orderId, item.snapshotCostProfileVersionIds]));
    };
    const pinnedBefore = await pinnedByOrder();
    expect(pinnedBefore.get(yesterdayOrderId)?.length).toBeGreaterThan(0);

    const impact = await getTodayOrderImpact({
      organizationId: org.id,
      storeId: store.id,
      change: { kind: 'COST_PROFILE_EDIT', profileId },
    });

    await updateCostProfile(org.id, profileId, { amountGross: '75.00' }, user.id);
    // Yesterday's order is queued by the edit (non-final), so the control is real.
    expect(
      await prisma.profitRecomputeRequest.findUnique({ where: { orderId: yesterdayOrderId } }),
    ).not.toBeNull();
    await drainProfitRecomputeQueue(prisma, { batchSize: 10 });

    const pinnedAfter = await pinnedByOrder();
    const changedOrderIds = new Set(
      [...pinnedAfter]
        .filter(([orderId, ids]) => ids.join(',') !== (pinnedBefore.get(orderId) ?? []).join(','))
        .map(([orderId]) => orderId),
    );

    expect(impact.changedOrderCount).toBe(2);
    expect(changedOrderIds.size).toBe(impact.changedOrderCount);
    expect(changedOrderIds.has(yesterdayOrderId)).toBe(false); // queued, not re-pinned
    expect(changedOrderIds.has(unrelatedOrderId)).toBe(false);
  });
});
