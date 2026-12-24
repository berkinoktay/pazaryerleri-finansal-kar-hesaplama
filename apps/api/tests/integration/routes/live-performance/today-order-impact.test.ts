import { randomUUID } from 'node:crypto';

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { CostChargeBasis, CostProfileType } from '@pazarsync/db/enums';

import { createApp } from '@/app';
import { completedDaysScope } from '@/lib/completed-days';

import { bearer, createAuthenticatedTestUser } from '../../../helpers/auth';
import { openBusinessDayInstant } from '../../../helpers/completed-day';
import { ensureDbReachable, prisma, truncateAll } from '../../../helpers/db';
import {
  COST_FIXTURE_EPOCH,
  createCostProfile,
  createMemberStoreAccess,
  createMembership,
  createOrder,
  createOrderItem,
  createOrganization,
  createProduct,
  createProductVariant,
  createStore,
  type MemberRole,
} from '../../../helpers/factories';

interface ImpactBody {
  businessDate: string;
  changedOrderCount: number;
  uncalculableOrderCount: number;
  recalculatedOrderCount: number;
  linkedProductCount: number;
  linkedVariantCount: number;
  linkedNotOnSaleVariantCount: number;
  otherProductCount: number;
  sharedAcrossProducts: boolean;
  otherProducts: { productId: string; title: string; imageUrl: string | null }[];
}

interface ProblemBody {
  // Optional so a missing field fails on the assertion, not on the read.
  code?: string;
}

/** A user of `role` in a fresh organization with one store (a grant for MEMBER/VIEWER). */
async function callerWithStore(role: MemberRole = 'OWNER'): Promise<{
  accessToken: string;
  orgId: string;
  storeId: string;
}> {
  const user = await createAuthenticatedTestUser();
  const org = await createOrganization();
  const membership = await createMembership(org.id, user.id, role);
  const store = await createStore(org.id);
  if (role === 'MEMBER' || role === 'VIEWER') {
    await createMemberStoreAccess(org.id, membership.id, store.id);
  }
  return { accessToken: user.accessToken, orgId: org.id, storeId: store.id };
}

/** A product with one variant linked to the profile and sold once today. */
async function linkedProductSoldToday(
  orgId: string,
  storeId: string,
  profileId: string,
  title: string,
): Promise<{ productId: string; variantId: string }> {
  const product = await createProduct(orgId, storeId, { title });
  const variant = await createProductVariant(orgId, storeId, product.id);
  await prisma.productVariantCostProfile.create({
    data: {
      organizationId: orgId,
      profileId,
      productVariantId: variant.id,
      attachedAt: COST_FIXTURE_EPOCH,
    },
  });
  const order = await createOrder(orgId, storeId, { orderDate: openBusinessDayInstant() });
  await createOrderItem(order.id, orgId, { productVariantId: variant.id });
  return { productId: product.id, variantId: variant.id };
}

describe('POST /v1/organizations/:orgId/stores/:storeId/live-performance/today-order-impact', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  function post(
    caller: { accessToken: string; orgId: string; storeId: string },
    body: unknown,
    withToken = true,
  ): Promise<Response> {
    return Promise.resolve(
      app.request(
        `/v1/organizations/${caller.orgId}/stores/${caller.storeId}/live-performance/today-order-impact`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...(withToken ? { Authorization: bearer(caller.accessToken) } : {}),
          },
          body: JSON.stringify(body),
        },
      ),
    );
  }

  it('returns the impact of an edit for a member with store access', async () => {
    const caller = await callerWithStore('MEMBER');
    const profile = await createCostProfile(caller.orgId, { storeId: caller.storeId });
    const own = await linkedProductSoldToday(caller.orgId, caller.storeId, profile.id, 'Own');

    const res = await post(caller, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profile.id,
      originVariantId: own.variantId,
    });

    expect(res.status).toBe(200);
    const body: ImpactBody = await res.json();
    expect(body).toEqual({
      businessDate: completedDaysScope().openBusinessDate,
      changedOrderCount: 1,
      uncalculableOrderCount: 0,
      recalculatedOrderCount: 1,
      linkedProductCount: 1,
      linkedVariantCount: 1,
      linkedNotOnSaleVariantCount: 0,
      otherProductCount: 0,
      sharedAcrossProducts: false,
      otherProducts: [],
    });
  });

  it('a VIEWER with access to the store may read the impact', async () => {
    const caller = await callerWithStore('VIEWER');
    const profile = await createCostProfile(caller.orgId, { storeId: caller.storeId });
    await linkedProductSoldToday(caller.orgId, caller.storeId, profile.id, 'Own');

    const res = await post(caller, { kind: 'COST_PROFILE_ARCHIVE', profileId: profile.id });

    expect(res.status).toBe(200);
    const body: ImpactBody = await res.json();
    expect(body.changedOrderCount).toBe(1);
    expect(body.uncalculableOrderCount).toBe(1);
    expect(body.recalculatedOrderCount).toBe(0);
  });

  it('returns the restore impact of an archived profile for a member with store access', async () => {
    const caller = await callerWithStore('MEMBER');
    const profile = await createCostProfile(caller.orgId, { storeId: caller.storeId });
    await linkedProductSoldToday(caller.orgId, caller.storeId, profile.id, 'First');
    await linkedProductSoldToday(caller.orgId, caller.storeId, profile.id, 'Second');
    await prisma.costProfile.update({
      where: { id: profile.id },
      data: { archivedAt: new Date() },
    });

    const res = await post(caller, { kind: 'COST_PROFILE_RESTORE', profileId: profile.id });

    expect(res.status).toBe(200);
    const body: ImpactBody = await res.json();
    expect(body).toEqual({
      businessDate: completedDaysScope().openBusinessDate,
      changedOrderCount: 2,
      // The profile is the only cost of both variants.
      uncalculableOrderCount: 2,
      // Both orders get their cost back, so none is told again as recalculated.
      recalculatedOrderCount: 0,
      linkedProductCount: 2,
      linkedVariantCount: 2,
      linkedNotOnSaleVariantCount: 0,
      otherProductCount: 0,
      sharedAcrossProducts: false,
      otherProducts: [],
    });
  });

  it('answers 409 COST_PROFILE_NOT_ARCHIVED for the restore impact of an active profile', async () => {
    const caller = await callerWithStore();
    const profile = await createCostProfile(caller.orgId, { storeId: caller.storeId });
    await linkedProductSoldToday(caller.orgId, caller.storeId, profile.id, 'Own');

    const res = await post(caller, { kind: 'COST_PROFILE_RESTORE', profileId: profile.id });

    expect(res.status).toBe(409);
    const body: ProblemBody & Partial<ImpactBody> = await res.json();
    expect(body.code).toBe('COST_PROFILE_NOT_ARCHIVED');
    expect(body.changedOrderCount).toBeUndefined();
    expect(body.recalculatedOrderCount).toBeUndefined();
  });

  it('lists the other products of a shared profile', async () => {
    const caller = await callerWithStore();
    const profile = await createCostProfile(caller.orgId, { storeId: caller.storeId });
    const origin = await linkedProductSoldToday(caller.orgId, caller.storeId, profile.id, 'Origin');
    const second = await linkedProductSoldToday(
      caller.orgId,
      caller.storeId,
      profile.id,
      'Second product',
    );

    const res = await post(caller, {
      kind: 'COST_PROFILE_EDIT',
      profileId: profile.id,
      originVariantId: origin.variantId,
    });

    expect(res.status).toBe(200);
    const body: ImpactBody = await res.json();
    expect(body.changedOrderCount).toBe(2);
    expect(body.sharedAcrossProducts).toBe(true);
    expect(body.otherProductCount).toBe(1);
    expect(body.otherProducts).toEqual([
      { productId: second.productId, title: 'Second product', imageUrl: null },
    ]);
  });

  it("the today impact of a basis change on a shared profile counts today's orders of every linked product", async () => {
    const caller = await callerWithStore();
    const bag = await createCostProfile(caller.orgId, {
      storeId: caller.storeId,
      type: CostProfileType.OTHER,
    });
    const origin = await linkedProductSoldToday(caller.orgId, caller.storeId, bag.id, 'Origin');
    const second = await linkedProductSoldToday(caller.orgId, caller.storeId, bag.id, 'Second');
    // Both products have a purchase cost next to the extra expense, so their orders are costed.
    const purchase = await createCostProfile(caller.orgId, { storeId: caller.storeId });
    await prisma.productVariantCostProfile.createMany({
      data: [origin, second].map(({ variantId }) => ({
        organizationId: caller.orgId,
        profileId: purchase.id,
        productVariantId: variantId,
        attachedAt: COST_FIXTURE_EPOCH,
      })),
    });
    // A product without the extra expense, sold today too: the change does not reach it.
    await linkedProductSoldToday(caller.orgId, caller.storeId, purchase.id, 'Unrelated');

    const res = await post(caller, {
      kind: 'COST_PROFILE_EDIT',
      profileId: bag.id,
      originVariantId: origin.variantId,
    });

    expect(res.status).toBe(200);
    const body: ImpactBody = await res.json();
    expect(body.changedOrderCount).toBe(2);
    expect(body.uncalculableOrderCount).toBe(0);
    expect(body.recalculatedOrderCount).toBe(2);
    expect(body.sharedAcrossProducts).toBe(true);
    expect(body.otherProducts.map((product) => product.productId)).toEqual([second.productId]);

    // The change itself reaches the orders the preview counted, and no other.
    const change = await app.request(`/v1/organizations/${caller.orgId}/cost-profiles/${bag.id}`, {
      method: 'PATCH',
      headers: { Authorization: bearer(caller.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ chargeBasis: CostChargeBasis.PER_ORDER }),
    });
    expect(change.status).toBe(200);
    const soldItems = await prisma.orderItem.findMany({
      where: { productVariantId: { in: [origin.variantId, second.variantId] } },
      select: { orderId: true },
    });
    const queued = await prisma.profitRecomputeRequest.findMany({ select: { orderId: true } });
    expect(queued).toHaveLength(body.changedOrderCount);
    expect(queued.map((row) => row.orderId).sort()).toEqual(
      soldItems.map((item) => item.orderId).sort(),
    );
  });

  it('rejects an unknown kind', async () => {
    const caller = await callerWithStore();

    const res = await post(caller, { kind: 'COST_PROFILE_DELETE', profileId: randomUUID() });

    expect(res.status).toBe(422);
    const body: ProblemBody = await res.json();
    expect(body.code).toBe('VALIDATION_ERROR');
  });

  it('rejects an empty variantIds list', async () => {
    const caller = await callerWithStore();

    const res = await post(caller, { kind: 'DESI_CLEAR', variantIds: [] });

    expect(res.status).toBe(422);
    const body: ProblemBody = await res.json();
    expect(body.code).toBe('VALIDATION_ERROR');
  });

  it('rejects 501 variant ids', async () => {
    const caller = await callerWithStore();
    const variantIds = Array.from({ length: 501 }, () => randomUUID());

    const res = await post(caller, { kind: 'DESI_CLEAR', variantIds });

    expect(res.status).toBe(422);
    const body: ProblemBody = await res.json();
    expect(body.code).toBe('VALIDATION_ERROR');
  });

  it('answers 404 for a profile id that does not exist', async () => {
    const caller = await callerWithStore();

    const res = await post(caller, { kind: 'COST_PROFILE_EDIT', profileId: randomUUID() });

    expect(res.status).toBe(404);
    // A problem body, not the framework's plain-text 404 for an unknown path.
    expect(res.headers.get('content-type') ?? '').toContain('json');
    const body: ProblemBody = await res.json();
    expect(body.code).toBe('COST_PROFILE_NOT_FOUND');
  });

  it('returns 401 without a token', async () => {
    const caller = await callerWithStore();

    const res = await post(caller, { kind: 'DESI_CLEAR', variantIds: [randomUUID()] }, false);

    expect(res.status).toBe(401);
  });
});
