// Integration test for fetchCostAggregates, the two per-variant totals of the active cost
// profiles: the unit total (each per-unit amount times its link's quantity) and the sum of
// the expenses charged once per order.
// It pins the variant store predicate (pv.store_id): route callers narrow the variant ids
// by store before they call the aggregate, so no route test can see that predicate
// removed. This direct call is its only pin.

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import { CostChargeBasis, CostProfileType } from '@pazarsync/db/enums';

import { fetchCostAggregates } from '@/services/cost-aggregate.service';
import type { VariantCostAggregate } from '@/validators/product.validator';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  createCostProfile,
  createOrganization,
  createProduct,
  createProductVariant,
  createQuickCost,
  createStore,
} from '../../helpers/factories';

describe('fetchCostAggregates', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  /** One variant of a new organization, linked to one new profile per entry of `links`. */
  async function seedLinkedVariant(
    links: readonly {
      readonly type: CostProfileType;
      readonly chargeBasis?: CostChargeBasis;
      readonly amountGross: string;
      readonly quantity: number;
      readonly archived?: boolean;
    }[],
  ): Promise<{ readonly orgId: string; readonly storeId: string; readonly variantId: string }> {
    const org = await createOrganization();
    const store = await createStore(org.id);
    const product = await createProduct(org.id, store.id);
    const variantId = (await createProductVariant(org.id, store.id, product.id)).id;
    for (const link of links) {
      const profile = await createCostProfile(org.id, {
        storeId: store.id,
        type: link.type,
        chargeBasis: link.chargeBasis,
        amountGross: link.amountGross,
      });
      await prisma.productVariantCostProfile.create({
        data: {
          organizationId: org.id,
          productVariantId: variantId,
          profileId: profile.id,
          quantity: link.quantity,
        },
      });
      if (link.archived === true) {
        await prisma.costProfile.update({
          where: { id: profile.id },
          data: { archivedAt: new Date() },
        });
      }
    }
    return { orgId: org.id, storeId: store.id, variantId };
  }

  async function aggregateOf(seeded: {
    readonly orgId: string;
    readonly storeId: string;
    readonly variantId: string;
  }): Promise<VariantCostAggregate | undefined> {
    const aggregates = await fetchCostAggregates({
      organizationId: seeded.orgId,
      storeId: seeded.storeId,
      variantIds: [seeded.variantId],
    });
    return aggregates.get(seeded.variantId);
  }

  it('a variant of another store is absent from the aggregate', async () => {
    const orgA = await createOrganization();
    const storeA1 = await createStore(orgA.id);
    const storeA2 = await createStore(orgA.id);
    const product = await createProduct(orgA.id, storeA2.id);
    const variantOfA2 = (await createProductVariant(orgA.id, storeA2.id, product.id)).id;
    const profile = await createCostProfile(orgA.id, {
      storeId: storeA2.id,
      amountGross: '40.00',
    });
    await prisma.productVariantCostProfile.create({
      data: { organizationId: orgA.id, productVariantId: variantOfA2, profileId: profile.id },
    });

    const other = await fetchCostAggregates({
      organizationId: orgA.id,
      storeId: storeA1.id,
      variantIds: [variantOfA2],
    });
    expect(other.has(variantOfA2)).toBe(false);

    // Positive control: the same variant under its own store.
    const own = await fetchCostAggregates({
      organizationId: orgA.id,
      storeId: storeA2.id,
      variantIds: [variantOfA2],
    });
    expect(own.get(variantOfA2)).toMatchObject({
      currentCostTry: '40.00',
      profileCount: 1,
      costStatus: 'OK',
    });
  });

  it('a quick amount alone counts as one active cost', async () => {
    const org = await createOrganization();
    const store = await createStore(org.id);
    const product = await createProduct(org.id, store.id);
    const variantId = (await createProductVariant(org.id, store.id, product.id)).id;
    await createQuickCost(org.id, store.id, variantId, { amountGross: '75.50', vatRate: 10 });

    const aggregates = await fetchCostAggregates({
      organizationId: org.id,
      storeId: store.id,
      variantIds: [variantId],
    });

    expect(aggregates.get(variantId)).toEqual({
      currentCostTry: '75.50',
      perOrderCostTry: null,
      profileCount: 1,
      purchaseProfileCount: 1,
      sharedProfileCount: 0,
      quickAmount: { amountGross: '75.50', vatRate: 10 },
      costStatus: 'OK',
    });
  });

  it('an extra expense alone is NO_PURCHASE_COST with the extra amount as currentCostTry', async () => {
    const org = await createOrganization();
    const store = await createStore(org.id);
    const product = await createProduct(org.id, store.id);
    const variantId = (await createProductVariant(org.id, store.id, product.id)).id;
    const packaging = await createCostProfile(org.id, {
      storeId: store.id,
      type: CostProfileType.OTHER,
      amountGross: '4.25',
    });
    await prisma.productVariantCostProfile.create({
      data: { organizationId: org.id, productVariantId: variantId, profileId: packaging.id },
    });

    const aggregates = await fetchCostAggregates({
      organizationId: org.id,
      storeId: store.id,
      variantIds: [variantId],
    });

    expect(aggregates.get(variantId)).toEqual({
      currentCostTry: '4.25',
      perOrderCostTry: null,
      profileCount: 1,
      purchaseProfileCount: 0,
      sharedProfileCount: 1,
      quickAmount: null,
      costStatus: 'NO_PURCHASE_COST',
    });
  });

  it('a product cost next to an extra expense is OK with the summed total', async () => {
    const org = await createOrganization();
    const store = await createStore(org.id);
    const product = await createProduct(org.id, store.id);
    const variantId = (await createProductVariant(org.id, store.id, product.id)).id;
    const cogs = await createCostProfile(org.id, {
      storeId: store.id,
      type: CostProfileType.COGS,
      amountGross: '30.00',
    });
    const packaging = await createCostProfile(org.id, {
      storeId: store.id,
      type: CostProfileType.OTHER,
      amountGross: '4.25',
    });
    await prisma.productVariantCostProfile.createMany({
      data: [
        { organizationId: org.id, productVariantId: variantId, profileId: cogs.id },
        { organizationId: org.id, productVariantId: variantId, profileId: packaging.id },
      ],
    });

    const aggregates = await fetchCostAggregates({
      organizationId: org.id,
      storeId: store.id,
      variantIds: [variantId],
    });

    expect(aggregates.get(variantId)).toEqual({
      currentCostTry: '34.25',
      perOrderCostTry: null,
      profileCount: 2,
      purchaseProfileCount: 1,
      sharedProfileCount: 2,
      quickAmount: null,
      costStatus: 'OK',
    });
  });

  it('an archived product cost next to an active extra expense is NO_PURCHASE_COST', async () => {
    const org = await createOrganization();
    const store = await createStore(org.id);
    const product = await createProduct(org.id, store.id);
    const variantId = (await createProductVariant(org.id, store.id, product.id)).id;
    const cogs = await createCostProfile(org.id, {
      storeId: store.id,
      type: CostProfileType.COGS,
      amountGross: '30.00',
    });
    const packaging = await createCostProfile(org.id, {
      storeId: store.id,
      type: CostProfileType.OTHER,
      amountGross: '4.25',
    });
    await prisma.productVariantCostProfile.createMany({
      data: [
        { organizationId: org.id, productVariantId: variantId, profileId: cogs.id },
        { organizationId: org.id, productVariantId: variantId, profileId: packaging.id },
      ],
    });
    await prisma.costProfile.update({ where: { id: cogs.id }, data: { archivedAt: new Date() } });

    const aggregates = await fetchCostAggregates({
      organizationId: org.id,
      storeId: store.id,
      variantIds: [variantId],
    });

    expect(aggregates.get(variantId)).toEqual({
      currentCostTry: '4.25',
      perOrderCostTry: null,
      profileCount: 1,
      purchaseProfileCount: 0,
      sharedProfileCount: 1,
      quickAmount: null,
      costStatus: 'NO_PURCHASE_COST',
    });
  });

  it('a quick amount next to a SHARED packaging profile is summed with it', async () => {
    const org = await createOrganization();
    const store = await createStore(org.id);
    const product = await createProduct(org.id, store.id);
    const variantId = (await createProductVariant(org.id, store.id, product.id)).id;
    await createQuickCost(org.id, store.id, variantId, { amountGross: '75.50', vatRate: 10 });
    const packaging = await createCostProfile(org.id, {
      storeId: store.id,
      type: CostProfileType.OTHER,
      amountGross: '4.25',
    });
    await prisma.productVariantCostProfile.create({
      data: { organizationId: org.id, productVariantId: variantId, profileId: packaging.id },
    });

    const aggregates = await fetchCostAggregates({
      organizationId: org.id,
      storeId: store.id,
      variantIds: [variantId],
    });

    expect(aggregates.get(variantId)).toEqual({
      currentCostTry: '79.75',
      perOrderCostTry: null,
      profileCount: 2,
      purchaseProfileCount: 1,
      sharedProfileCount: 1,
      quickAmount: { amountGross: '75.50', vatRate: 10 },
      costStatus: 'OK',
    });
  });

  // The unit total is each active per-unit profile's amount times its link's quantity, summed.
  describe('the link quantity', () => {
    it('a purchase link with quantity 10 on 4,50 gives currentCostTry 45.00', async () => {
      const seeded = await seedLinkedVariant([
        { type: CostProfileType.COGS, amountGross: '4.50', quantity: 10 },
      ]);

      // The counts are counts of profiles, not of pieces.
      expect(await aggregateOf(seeded)).toEqual({
        currentCostTry: '45.00',
        perOrderCostTry: null,
        profileCount: 1,
        purchaseProfileCount: 1,
        sharedProfileCount: 1,
        quickAmount: null,
        costStatus: 'OK',
      });
    });

    it('a second profile adds its own amount times its quantity', async () => {
      const seeded = await seedLinkedVariant([
        { type: CostProfileType.COGS, amountGross: '4.50', quantity: 10 },
        { type: CostProfileType.COGS, amountGross: '1.25', quantity: 3 },
        { type: CostProfileType.OTHER, amountGross: '2.10', quantity: 1 },
      ]);

      // 4.50 x 10 + 1.25 x 3 + 2.10 x 1
      expect(await aggregateOf(seeded)).toMatchObject({
        currentCostTry: '50.85',
        profileCount: 3,
        purchaseProfileCount: 2,
      });
    });

    it("an archived profile's link adds nothing", async () => {
      const seeded = await seedLinkedVariant([
        { type: CostProfileType.COGS, amountGross: '4.50', quantity: 10, archived: true },
        { type: CostProfileType.COGS, amountGross: '3.00', quantity: 2 },
      ]);

      expect(await aggregateOf(seeded)).toMatchObject({ currentCostTry: '6.00', profileCount: 1 });
    });

    it('a total above ten billion is returned, not a 500', async () => {
      // The largest amount a profile can hold (DECIMAL(12,2)), ten times.
      const seeded = await seedLinkedVariant([
        { type: CostProfileType.COGS, amountGross: '9999999999.99', quantity: 10 },
      ]);

      expect(await aggregateOf(seeded)).toMatchObject({ currentCostTry: '99999999999.90' });
    });
  });

  // An expense charged once per order is kept apart: a sum with the unit total would be
  // wrong for every order of more than one unit.
  describe('the expenses charged once per order', () => {
    it('quick amount 150.00, per-unit extra 1.00 and per-order extra 4.00 give 151.00 and 4.00', async () => {
      const seeded = await seedLinkedVariant([
        { type: CostProfileType.OTHER, amountGross: '1.00', quantity: 1 },
        {
          type: CostProfileType.OTHER,
          chargeBasis: CostChargeBasis.PER_ORDER,
          amountGross: '4.00',
          quantity: 1,
        },
      ]);
      await createQuickCost(seeded.orgId, seeded.storeId, seeded.variantId, {
        amountGross: '150.00',
        vatRate: 20,
      });

      expect(await aggregateOf(seeded)).toEqual({
        currentCostTry: '151.00',
        perOrderCostTry: '4.00',
        profileCount: 3,
        purchaseProfileCount: 1,
        sharedProfileCount: 2,
        quickAmount: { amountGross: '150.00', vatRate: 20 },
        costStatus: 'OK',
      });
    });

    it('two per-order extras 4.00 and 2.50 give 6.50', async () => {
      const seeded = await seedLinkedVariant([
        { type: CostProfileType.COGS, amountGross: '4.50', quantity: 10 },
        {
          type: CostProfileType.OTHER,
          chargeBasis: CostChargeBasis.PER_ORDER,
          amountGross: '4.00',
          quantity: 1,
        },
        {
          type: CostProfileType.OTHER,
          chargeBasis: CostChargeBasis.PER_ORDER,
          amountGross: '2.50',
          quantity: 1,
        },
      ]);

      // The purchase link's quantity multiplies the unit total only.
      expect(await aggregateOf(seeded)).toMatchObject({
        currentCostTry: '45.00',
        perOrderCostTry: '6.50',
        profileCount: 3,
      });
    });

    it('only a per-order extra gives null and 4.00 with NO_PURCHASE_COST', async () => {
      const seeded = await seedLinkedVariant([
        {
          type: CostProfileType.OTHER,
          chargeBasis: CostChargeBasis.PER_ORDER,
          amountGross: '4.00',
          quantity: 1,
        },
      ]);

      expect(await aggregateOf(seeded)).toEqual({
        currentCostTry: null,
        perOrderCostTry: '4.00',
        profileCount: 1,
        purchaseProfileCount: 0,
        sharedProfileCount: 1,
        quickAmount: null,
        costStatus: 'NO_PURCHASE_COST',
      });
    });

    it('an archived per-order profile adds nothing', async () => {
      const seeded = await seedLinkedVariant([
        { type: CostProfileType.COGS, amountGross: '30.00', quantity: 1 },
        {
          type: CostProfileType.OTHER,
          chargeBasis: CostChargeBasis.PER_ORDER,
          amountGross: '4.00',
          quantity: 1,
          archived: true,
        },
      ]);

      expect(await aggregateOf(seeded)).toMatchObject({
        currentCostTry: '30.00',
        perOrderCostTry: null,
        profileCount: 1,
      });
    });

    it('a per-order amount of 0 gives 0.00, not null', async () => {
      const seeded = await seedLinkedVariant([
        {
          type: CostProfileType.OTHER,
          chargeBasis: CostChargeBasis.PER_ORDER,
          amountGross: '0.00',
          quantity: 1,
        },
      ]);

      expect(await aggregateOf(seeded)).toMatchObject({
        currentCostTry: null,
        perOrderCostTry: '0.00',
        profileCount: 1,
      });
    });
  });

  it('a variant without a quick amount reports null and counts only its SHARED profiles', async () => {
    const org = await createOrganization();
    const store = await createStore(org.id);
    const product = await createProduct(org.id, store.id);
    const variantId = (await createProductVariant(org.id, store.id, product.id)).id;
    const bareId = (await createProductVariant(org.id, store.id, product.id)).id;
    const cogs = await createCostProfile(org.id, { storeId: store.id, amountGross: '30.00' });
    await prisma.productVariantCostProfile.create({
      data: { organizationId: org.id, productVariantId: variantId, profileId: cogs.id },
    });

    const aggregates = await fetchCostAggregates({
      organizationId: org.id,
      storeId: store.id,
      variantIds: [variantId, bareId],
    });

    expect(aggregates.get(variantId)).toEqual({
      currentCostTry: '30.00',
      perOrderCostTry: null,
      profileCount: 1,
      purchaseProfileCount: 1,
      sharedProfileCount: 1,
      quickAmount: null,
      costStatus: 'OK',
    });
    expect(aggregates.get(bareId)).toEqual({
      currentCostTry: null,
      perOrderCostTry: null,
      profileCount: 0,
      purchaseProfileCount: 0,
      sharedProfileCount: 0,
      quickAmount: null,
      costStatus: 'NO_PURCHASE_COST',
    });
  });
});
