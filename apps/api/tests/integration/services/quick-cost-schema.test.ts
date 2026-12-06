/**
 * The database backstops of the quick amount (cost entry redesign, slice 1, plan D7
 * and D8).
 *
 *   - cost_profiles_scope_shape_check (CHECK, supabase/sql/check-constraints.sql and
 *     the cost_profile_scope_quick_amount migration): a SHARED profile has a name and
 *     no owner variant; a LISTING_OWN profile is COGS.
 *   - guard_cost_link_purchase_source (trigger, supabase/sql/triggers.sql): an own
 *     profile links only to its owner variant, and a variant never carries its quick
 *     amount next to a SHARED COGS profile (archived or not).
 *   - owner_variant_id is ON DELETE SET NULL: a deleted variant's own profile and its
 *     versions survive, because frozen orders pin those versions.
 *
 * Assert style follows the house pattern (profit-exclusion-guards.test.ts): match the
 * constraint name or the trigger message, so the refusal is proven to be OUR guard.
 */

import { prisma } from '@pazarsync/db';
import { CostProfileScope, CostProfileType } from '@pazarsync/db/enums';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  createCostProfile,
  createOrganization,
  createProduct,
  createProductVariant,
  createQuickCost,
  createStore,
} from '../../helpers/factories';

const SHAPE_CHECK = /cost_profiles_scope_shape_check/;
const NOT_OWNER = /an own cost profile links only to its owner variant/;
const SHARED_BLOCKS_QUICK =
  /a variant with a shared purchase cost profile cannot take a quick amount/;
const QUICK_BLOCKS_SHARED =
  /a variant with a quick amount cannot take a shared purchase cost profile/;

interface StoreFixture {
  readonly organizationId: string;
  readonly storeId: string;
  readonly variantId: string;
  readonly otherVariantId: string;
}

/** One org and store with two variants of one product. */
async function seedStore(): Promise<StoreFixture> {
  const org = await createOrganization();
  const store = await createStore(org.id);
  const product = await createProduct(org.id, store.id);
  const variant = await createProductVariant(org.id, store.id, product.id);
  const otherVariant = await createProductVariant(org.id, store.id, product.id);
  return {
    organizationId: org.id,
    storeId: store.id,
    variantId: variant.id,
    otherVariantId: otherVariant.id,
  };
}

/** A direct link insert, as an operator script or a future writer would write it. */
function linkProfile(fx: StoreFixture, variantId: string, profileId: string) {
  return prisma.productVariantCostProfile.create({
    data: { organizationId: fx.organizationId, productVariantId: variantId, profileId },
  });
}

/** A SHARED profile of the given type in the fixture's store, linked to `variantId`. */
async function linkSharedProfile(
  fx: StoreFixture,
  variantId: string,
  type: CostProfileType,
): Promise<string> {
  const profile = await createCostProfile(fx.organizationId, { storeId: fx.storeId, type });
  await linkProfile(fx, variantId, profile.id);
  return profile.id;
}

describe('quick amount schema backstops', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  describe('cost_profiles_scope_shape_check', () => {
    it('refuses a SHARED profile with a null name', async () => {
      const fx = await seedStore();

      await expect(
        prisma.costProfile.create({
          data: {
            organizationId: fx.organizationId,
            storeId: fx.storeId,
            scope: CostProfileScope.SHARED,
            name: null,
            type: CostProfileType.COGS,
          },
        }),
      ).rejects.toThrow(SHAPE_CHECK);
    });

    it('refuses a SHARED profile with an owner variant', async () => {
      const fx = await seedStore();

      await expect(
        prisma.costProfile.create({
          data: {
            organizationId: fx.organizationId,
            storeId: fx.storeId,
            scope: CostProfileScope.SHARED,
            name: 'Named profile',
            ownerVariantId: fx.variantId,
            type: CostProfileType.COGS,
          },
        }),
      ).rejects.toThrow(SHAPE_CHECK);
    });

    it('refuses a LISTING_OWN profile that is not COGS', async () => {
      const fx = await seedStore();

      await expect(
        prisma.costProfile.create({
          data: {
            organizationId: fx.organizationId,
            storeId: fx.storeId,
            scope: CostProfileScope.LISTING_OWN,
            name: null,
            ownerVariantId: fx.variantId,
            type: CostProfileType.PACKAGING,
          },
        }),
      ).rejects.toThrow(SHAPE_CHECK);
    });
  });

  describe('guard_cost_link_purchase_source', () => {
    it('refuses a link of an own profile to a variant that is not its owner', async () => {
      const fx = await seedStore();
      const own = await createQuickCost(fx.organizationId, fx.storeId, fx.variantId);

      await expect(linkProfile(fx, fx.otherVariantId, own.id)).rejects.toThrow(NOT_OWNER);
      expect(
        await prisma.productVariantCostProfile.count({
          where: { organizationId: fx.organizationId, productVariantId: fx.otherVariantId },
        }),
      ).toBe(0);
    });

    it('refuses a quick amount on a variant that links a SHARED COGS profile', async () => {
      const fx = await seedStore();
      await linkSharedProfile(fx, fx.variantId, CostProfileType.COGS);

      await expect(createQuickCost(fx.organizationId, fx.storeId, fx.variantId)).rejects.toThrow(
        SHARED_BLOCKS_QUICK,
      );
    });

    it('refuses a quick amount on a variant that links an archived SHARED COGS profile', async () => {
      const fx = await seedStore();
      const sharedId = await linkSharedProfile(fx, fx.variantId, CostProfileType.COGS);
      await prisma.costProfile.update({
        where: { id: sharedId, organizationId: fx.organizationId },
        data: { archivedAt: new Date() },
      });

      await expect(createQuickCost(fx.organizationId, fx.storeId, fx.variantId)).rejects.toThrow(
        SHARED_BLOCKS_QUICK,
      );
    });

    it('refuses a SHARED COGS link on a variant that has a quick amount', async () => {
      const fx = await seedStore();
      await createQuickCost(fx.organizationId, fx.storeId, fx.variantId);
      const shared = await createCostProfile(fx.organizationId, {
        storeId: fx.storeId,
        type: CostProfileType.COGS,
      });

      await expect(linkProfile(fx, fx.variantId, shared.id)).rejects.toThrow(QUICK_BLOCKS_SHARED);
    });

    it('refuses re-pointing a link to a SHARED COGS profile on a variant that has a quick amount', async () => {
      const fx = await seedStore();
      await createQuickCost(fx.organizationId, fx.storeId, fx.variantId);
      const packagingId = await linkSharedProfile(fx, fx.variantId, CostProfileType.PACKAGING);
      const shared = await createCostProfile(fx.organizationId, {
        storeId: fx.storeId,
        type: CostProfileType.COGS,
      });

      await expect(
        prisma.productVariantCostProfile.updateMany({
          where: {
            organizationId: fx.organizationId,
            productVariantId: fx.variantId,
            profileId: packagingId,
          },
          data: { profileId: shared.id },
        }),
      ).rejects.toThrow(QUICK_BLOCKS_SHARED);
    });

    it('allows a SHARED PACKAGING link next to a quick amount', async () => {
      const fx = await seedStore();
      const own = await createQuickCost(fx.organizationId, fx.storeId, fx.variantId);
      const packagingId = await linkSharedProfile(fx, fx.variantId, CostProfileType.PACKAGING);

      const links = await prisma.productVariantCostProfile.findMany({
        where: { organizationId: fx.organizationId, productVariantId: fx.variantId },
        select: { profileId: true },
      });
      expect(links.map((link) => link.profileId).sort()).toEqual([own.id, packagingId].sort());
    });
  });

  it('keeps the own profile and its versions when the owner variant is deleted', async () => {
    const fx = await seedStore();
    const own = await createQuickCost(fx.organizationId, fx.storeId, fx.variantId, {
      amountGross: '42.50',
      vatRate: 10,
    });

    await prisma.productVariant.delete({
      where: { id: fx.variantId, organizationId: fx.organizationId },
    });

    const profile = await prisma.costProfile.findFirst({
      where: { id: own.id, organizationId: fx.organizationId },
      select: { scope: true, ownerVariantId: true, name: true, type: true, amountGross: true },
    });
    expect(profile).toEqual({
      scope: CostProfileScope.LISTING_OWN,
      ownerVariantId: null,
      name: null,
      type: CostProfileType.COGS,
      amountGross: expect.anything(),
    });
    expect(profile?.amountGross.toString()).toBe('42.5');
    const versions = await prisma.costProfileVersion.findMany({
      where: { profileId: own.id, organizationId: fx.organizationId },
      select: { version: true, name: true },
    });
    expect(versions).toEqual([{ version: 1, name: null }]);
    // The link went with the variant (cascade).
    expect(
      await prisma.productVariantCostProfile.count({
        where: { organizationId: fx.organizationId, profileId: own.id },
      }),
    ).toBe(0);
  });
});
