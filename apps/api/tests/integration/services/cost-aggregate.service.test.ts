// Integration test for fetchCostAggregates, the per-variant sum of active cost profiles.
// It pins the variant store predicate (pv.store_id): route callers narrow the variant ids
// by store before they call the aggregate, so no route test can see that predicate
// removed. This direct call is its only pin.

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import { CostProfileType } from '@pazarsync/db/enums';

import { fetchCostAggregates } from '@/services/cost-aggregate.service';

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
      profileCount: 2,
      purchaseProfileCount: 1,
      sharedProfileCount: 1,
      quickAmount: { amountGross: '75.50', vatRate: 10 },
      costStatus: 'OK',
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
      profileCount: 1,
      purchaseProfileCount: 1,
      sharedProfileCount: 1,
      quickAmount: null,
      costStatus: 'OK',
    });
    expect(aggregates.get(bareId)).toEqual({
      currentCostTry: null,
      profileCount: 0,
      purchaseProfileCount: 0,
      sharedProfileCount: 0,
      quickAmount: null,
      costStatus: 'NO_PURCHASE_COST',
    });
  });
});
