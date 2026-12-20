/**
 * Tenant isolation for the today-order impact preview
 * (POST /v1/organizations/{orgId}/stores/{storeId}/live-performance/today-order-impact).
 *
 * The preview reveals counts and product titles of one store. A caller outside the
 * organization gets 403, a MEMBER without the store grant gets 404, another tenant's
 * profile id is indistinguishable from a missing one, variant ids of another
 * organization or another store contribute nothing, and buffered orders of another
 * organization or another store are not counted. Every case carries a positive
 * control in the same test.
 */

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { getBusinessDateAnchor } from '@pazarsync/utils';

import { createApp } from '@/app';

import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { openBusinessDayInstant } from '../../helpers/completed-day';
import { ensureDbReachable, prisma, truncateAll } from '../../helpers/db';
import {
  COST_FIXTURE_EPOCH,
  createBufferEntry,
  createCostProfile,
  createMemberStoreAccess,
  createMembership,
  createOrder,
  createOrderItem,
  createOrganization,
  createProduct,
  createProductVariant,
  createQuickCost,
  createStore,
} from '../../helpers/factories';

interface ImpactBody {
  changedOrderCount: number;
  uncalculableOrderCount: number;
  recalculatedOrderCount: number;
  linkedVariantCount: number;
  linkedNotOnSaleVariantCount: number;
}

interface ProblemBody {
  // Optional so a missing field fails on the assertion, not on the read.
  code?: string;
}

/**
 * A variant of the store sold once today, with a seller desi and no Trendyol desi
 * (bare on a desi clear) and, when `profileId` is given, linked to that profile only
 * (bare on a detach of it).
 */
async function bareVariantSoldToday(
  orgId: string,
  storeId: string,
  profileId?: string,
): Promise<string> {
  const product = await createProduct(orgId, storeId);
  const variant = await createProductVariant(orgId, storeId, product.id);
  await prisma.productVariant.update({
    where: { id: variant.id },
    data: { dimensionalWeightOverride: '2.00', syncedDimensionalWeight: null },
  });
  if (profileId !== undefined) {
    await prisma.productVariantCostProfile.create({
      data: {
        organizationId: orgId,
        profileId,
        productVariantId: variant.id,
        attachedAt: COST_FIXTURE_EPOCH,
      },
    });
  }
  const order = await createOrder(orgId, storeId, { orderDate: openBusinessDayInstant() });
  await createOrderItem(order.id, orgId, { productVariantId: variant.id });
  return variant.id;
}

/**
 * A variant of the store sold once today whose only cost is a quick amount (bare on a
 * quick clear). A quick amount never sits next to a purchase profile, so this is a
 * variant of its own, not one of bareVariantSoldToday's linked ones.
 */
async function quickCostedVariantSoldToday(orgId: string, storeId: string): Promise<string> {
  const variantId = await bareVariantSoldToday(orgId, storeId);
  await createQuickCost(orgId, storeId, variantId);
  return variantId;
}

describe('Tenant isolation: today-order impact preview', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  function post(
    accessToken: string,
    orgId: string,
    storeId: string,
    body: unknown,
  ): Promise<Response> {
    return Promise.resolve(
      app.request(
        `/v1/organizations/${orgId}/stores/${storeId}/live-performance/today-order-impact`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: bearer(accessToken) },
          body: JSON.stringify(body),
        },
      ),
    );
  }

  it("a member of org A cannot read the impact for org B's store", async () => {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);
    const storeA = await createStore(orgA.id);

    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);
    const variantB = await bareVariantSoldToday(orgB.id, storeB.id);
    const body = { kind: 'DESI_CLEAR', variantIds: [variantB] };

    const foreign = await post(userA.accessToken, orgB.id, storeB.id, body);
    expect(foreign.status).toBe(403);

    // Positive control: the same body against org A's own store is answered.
    const own = await post(userA.accessToken, orgA.id, storeA.id, body);
    expect(own.status).toBe(200);
  });

  it('a MEMBER without the store grant gets 404', async () => {
    const member = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const membership = await createMembership(org.id, member.id, 'MEMBER');
    const store = await createStore(org.id);
    const grantedStore = await createStore(org.id);
    await createMemberStoreAccess(org.id, membership.id, grantedStore.id);
    const variantId = await bareVariantSoldToday(org.id, store.id);
    const body = { kind: 'DESI_CLEAR', variantIds: [variantId] };

    const ungranted = await post(member.accessToken, org.id, store.id, body);
    expect(ungranted.status).toBe(404);

    // Positive control: after granting the store the same request is answered.
    await createMemberStoreAccess(org.id, membership.id, store.id);
    const granted = await post(member.accessToken, org.id, store.id, body);
    expect(granted.status).toBe(200);
    const grantedBody: ImpactBody = await granted.json();
    expect(grantedBody.changedOrderCount).toBe(1);
    expect(grantedBody.recalculatedOrderCount).toBe(0); // the order is left without a desi
  });

  it("another organization's profile id is not found and reveals no count", async () => {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);
    const storeA = await createStore(orgA.id);
    const profileA = await createCostProfile(orgA.id, { storeId: storeA.id });
    await bareVariantSoldToday(orgA.id, storeA.id, profileA.id);

    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);
    const profileB = await createCostProfile(orgB.id, { storeId: storeB.id });
    await bareVariantSoldToday(orgB.id, storeB.id, profileB.id);

    const foreign = await post(userA.accessToken, orgA.id, storeA.id, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profileB.id,
    });
    expect(foreign.status).toBe(404);
    // A problem body, not the framework's plain-text 404 for an unknown path.
    expect(foreign.headers.get('content-type') ?? '').toContain('json');
    const foreignBody: ProblemBody & Partial<ImpactBody> = await foreign.json();
    expect(foreignBody.code).toBe('COST_PROFILE_NOT_FOUND');
    expect(foreignBody.changedOrderCount).toBeUndefined();
    expect(foreignBody.recalculatedOrderCount).toBeUndefined();
    expect(foreignBody.linkedVariantCount).toBeUndefined();
    expect(foreignBody.linkedNotOnSaleVariantCount).toBeUndefined();

    // Positive control: org A's own profile is answered with its count.
    const own = await post(userA.accessToken, orgA.id, storeA.id, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profileA.id,
    });
    expect(own.status).toBe(200);
    const ownBody: ImpactBody = await own.json();
    expect(ownBody.changedOrderCount).toBe(1);
    expect(ownBody.recalculatedOrderCount).toBe(1);
    expect(ownBody.linkedVariantCount).toBe(1);
    expect(ownBody.linkedNotOnSaleVariantCount).toBe(0);
  });

  it("the restore kind with another organization's or store's profile id answers 404 and reveals no count", async () => {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);
    const storeA = await createStore(orgA.id);
    const otherStoreA = await createStore(orgA.id);
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);

    // Three archived profiles, each linked to a variant of its own store sold today.
    const profileA = await createCostProfile(orgA.id, { storeId: storeA.id });
    const profileOtherStore = await createCostProfile(orgA.id, { storeId: otherStoreA.id });
    const profileB = await createCostProfile(orgB.id, { storeId: storeB.id });
    await bareVariantSoldToday(orgA.id, storeA.id, profileA.id);
    await bareVariantSoldToday(orgA.id, otherStoreA.id, profileOtherStore.id);
    await bareVariantSoldToday(orgB.id, storeB.id, profileB.id);
    await prisma.costProfile.updateMany({
      where: { id: { in: [profileA.id, profileOtherStore.id, profileB.id] } },
      data: { archivedAt: new Date() },
    });

    for (const foreignProfileId of [profileB.id, profileOtherStore.id]) {
      const foreign = await post(userA.accessToken, orgA.id, storeA.id, {
        kind: 'COST_PROFILE_RESTORE',
        profileId: foreignProfileId,
      });
      expect(foreign.status).toBe(404);
      const foreignBody: ProblemBody & Partial<ImpactBody> = await foreign.json();
      expect(foreignBody.code).toBe('COST_PROFILE_NOT_FOUND');
      expect(foreignBody.changedOrderCount).toBeUndefined();
      expect(foreignBody.uncalculableOrderCount).toBeUndefined();
      expect(foreignBody.recalculatedOrderCount).toBeUndefined();
      expect(foreignBody.linkedVariantCount).toBeUndefined();
      expect(foreignBody.linkedNotOnSaleVariantCount).toBeUndefined();
    }

    // Positive control: store A's own archived profile is answered with its counts.
    const own = await post(userA.accessToken, orgA.id, storeA.id, {
      kind: 'COST_PROFILE_RESTORE',
      profileId: profileA.id,
    });
    expect(own.status).toBe(200);
    const ownBody: ImpactBody = await own.json();
    expect(ownBody.changedOrderCount).toBe(1);
    expect(ownBody.uncalculableOrderCount).toBe(1);
    // The order gets its cost back and is told only as uncalculable.
    expect(ownBody.recalculatedOrderCount).toBe(0);
    expect(ownBody.linkedVariantCount).toBe(1);
  });

  it("the restore kind with another organization's or store's active profile id answers 404, never 409, and reveals no count", async () => {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);
    const storeA = await createStore(orgA.id);
    const otherStoreA = await createStore(orgA.id);
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);

    // Three profiles that stay active, each linked to a variant of its own store sold today.
    const profileA = await createCostProfile(orgA.id, { storeId: storeA.id });
    const profileOtherStore = await createCostProfile(orgA.id, { storeId: otherStoreA.id });
    const profileB = await createCostProfile(orgB.id, { storeId: storeB.id });
    await bareVariantSoldToday(orgA.id, storeA.id, profileA.id);
    await bareVariantSoldToday(orgA.id, otherStoreA.id, profileOtherStore.id);
    await bareVariantSoldToday(orgB.id, storeB.id, profileB.id);

    for (const foreignProfileId of [profileB.id, profileOtherStore.id]) {
      const foreign = await post(userA.accessToken, orgA.id, storeA.id, {
        kind: 'COST_PROFILE_RESTORE',
        profileId: foreignProfileId,
      });
      expect(foreign.status).toBe(404);
      const foreignBody: ProblemBody & Partial<ImpactBody> = await foreign.json();
      expect(foreignBody.code).toBe('COST_PROFILE_NOT_FOUND');
      expect(foreignBody.changedOrderCount).toBeUndefined();
      expect(foreignBody.uncalculableOrderCount).toBeUndefined();
      expect(foreignBody.recalculatedOrderCount).toBeUndefined();
      expect(foreignBody.linkedVariantCount).toBeUndefined();
      expect(foreignBody.linkedNotOnSaleVariantCount).toBeUndefined();
    }

    // Positive control: store A's own active profile is found and refused as not archived,
    // so the 404 above comes from the scope check, never from the profile being active.
    const own = await post(userA.accessToken, orgA.id, storeA.id, {
      kind: 'COST_PROFILE_RESTORE',
      profileId: profileA.id,
    });
    expect(own.status).toBe(409);
    const ownBody: ProblemBody & Partial<ImpactBody> = await own.json();
    expect(ownBody.code).toBe('COST_PROFILE_NOT_ARCHIVED');
    expect(ownBody.changedOrderCount).toBeUndefined();
    expect(ownBody.recalculatedOrderCount).toBeUndefined();
  });

  it('a VIEWER with the store grant may read the restore impact', async () => {
    const viewer = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const membership = await createMembership(org.id, viewer.id, 'VIEWER');
    const store = await createStore(org.id);
    const profile = await createCostProfile(org.id, { storeId: store.id });
    await bareVariantSoldToday(org.id, store.id, profile.id);
    await prisma.costProfile.update({
      where: { id: profile.id },
      data: { archivedAt: new Date() },
    });
    const body = { kind: 'COST_PROFILE_RESTORE', profileId: profile.id };

    // Control: without the grant the store is not found.
    const ungranted = await post(viewer.accessToken, org.id, store.id, body);
    expect(ungranted.status).toBe(404);

    await createMemberStoreAccess(org.id, membership.id, store.id);
    const granted = await post(viewer.accessToken, org.id, store.id, body);
    expect(granted.status).toBe(200);
    const grantedBody: ImpactBody = await granted.json();
    expect(grantedBody.changedOrderCount).toBe(1);
    expect(grantedBody.recalculatedOrderCount).toBe(0); // the order gets its cost back
    expect(grantedBody.linkedVariantCount).toBe(1);
  });

  it('variant ids of another organization or another store contribute nothing', async () => {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);
    const storeA = await createStore(orgA.id);
    const otherStoreA = await createStore(orgA.id);
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);

    const profileA = await createCostProfile(orgA.id, { storeId: storeA.id });
    const profileOtherStore = await createCostProfile(orgA.id, { storeId: otherStoreA.id });
    const profileB = await createCostProfile(orgB.id, { storeId: storeB.id });

    // Each foreign variant has a today order and would be bare on both kinds.
    const foreignOrgVariant = await bareVariantSoldToday(orgB.id, storeB.id, profileB.id);
    const foreignStoreVariant = await bareVariantSoldToday(
      orgA.id,
      otherStoreA.id,
      profileOtherStore.id,
    );
    const ownVariant = await bareVariantSoldToday(orgA.id, storeA.id, profileA.id);
    const foreignVariants = [foreignOrgVariant, foreignStoreVariant];
    const profileIds = [profileA.id, profileOtherStore.id, profileB.id];

    // The same shape for the quick kinds, costed by a quick amount instead of a profile.
    const quickForeignVariants = [
      await quickCostedVariantSoldToday(orgB.id, storeB.id),
      await quickCostedVariantSoldToday(orgA.id, otherStoreA.id),
    ];
    const quickOwnVariant = await quickCostedVariantSoldToday(orgA.id, storeA.id);

    const cases = [
      {
        change: (variantIds: string[]) => ({ kind: 'COST_DETACH', profileIds, variantIds }),
        foreignIds: foreignVariants,
        ownId: ownVariant,
        ownUncalculable: 1,
        ownRecalculated: 0,
      },
      {
        change: (variantIds: string[]) => ({ kind: 'DESI_CLEAR', variantIds }),
        foreignIds: foreignVariants,
        ownId: ownVariant,
        ownUncalculable: 1,
        ownRecalculated: 0,
      },
      {
        change: (variantIds: string[]) => ({ kind: 'QUICK_COST_SET', variantIds }),
        foreignIds: quickForeignVariants,
        ownId: quickOwnVariant,
        // A quick set never leaves a variant without a cost.
        ownUncalculable: 0,
        ownRecalculated: 1,
      },
      {
        change: (variantIds: string[]) => ({ kind: 'QUICK_COST_CLEAR', variantIds }),
        foreignIds: quickForeignVariants,
        ownId: quickOwnVariant,
        ownUncalculable: 1,
        ownRecalculated: 0,
      },
    ];
    for (const { change, foreignIds, ownId, ownUncalculable, ownRecalculated } of cases) {
      const foreign = await post(userA.accessToken, orgA.id, storeA.id, change(foreignIds));
      expect(foreign.status).toBe(200);
      const foreignBody: ImpactBody = await foreign.json();
      expect(foreignBody.changedOrderCount).toBe(0);
      expect(foreignBody.uncalculableOrderCount).toBe(0);
      expect(foreignBody.recalculatedOrderCount).toBe(0);

      // Positive control: the caller's own variant in the same request list counts.
      const mixed = await post(
        userA.accessToken,
        orgA.id,
        storeA.id,
        change([...foreignIds, ownId]),
      );
      expect(mixed.status).toBe(200);
      const mixedBody: ImpactBody = await mixed.json();
      expect(mixedBody.changedOrderCount).toBe(1);
      expect(mixedBody.uncalculableOrderCount).toBe(ownUncalculable);
      expect(mixedBody.recalculatedOrderCount).toBe(ownRecalculated);
    }
  });

  it('buffered orders of another organization or another store are not counted', async () => {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);
    const storeA1 = await createStore(orgA.id);
    const storeA2 = await createStore(orgA.id);
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);

    const profileA = await createCostProfile(orgA.id, { storeId: storeA1.id });
    const ownVariant = await bareVariantSoldToday(orgA.id, storeA1.id, profileA.id);
    const { barcode } = await prisma.productVariant.findUniqueOrThrow({
      where: { id: ownVariant },
      select: { barcode: true },
    });
    const waitingToday = {
      orderDate: getBusinessDateAnchor(),
      mappedOrder: { lines: [{ barcode, quantity: 1, lineSaleGross: '50.00' }] },
    };

    // Waiting entries of today on the same barcode, outside the caller's store: org B's
    // own store, a row filed under org B in store A1, and another store of org A.
    await createBufferEntry(orgB.id, storeB.id, waitingToday);
    await createBufferEntry(orgB.id, storeA1.id, waitingToday);
    await createBufferEntry(orgA.id, storeA2.id, waitingToday);
    // Positive control: the caller's own store's entry counts.
    await createBufferEntry(orgA.id, storeA1.id, waitingToday);

    const changes = [
      { kind: 'COST_DETACH', profileIds: [profileA.id], variantIds: [ownVariant] },
      { kind: 'DESI_CLEAR', variantIds: [ownVariant] },
    ];
    for (const change of changes) {
      const res = await post(userA.accessToken, orgA.id, storeA1.id, change);
      expect(res.status).toBe(200);
      const body: ImpactBody = await res.json();
      expect(body.changedOrderCount).toBe(1);
      expect(body.uncalculableOrderCount).toBe(2); // 1 stored order + store A1's entry
      // The stored order is told once, as uncalculable; no entry counts as recalculated.
      expect(body.recalculatedOrderCount).toBe(0);
    }
  });
});
