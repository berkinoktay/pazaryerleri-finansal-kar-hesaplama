/**
 * PATCH /v1/organizations/:orgId/variants/:variantId/cost-profiles/:profileId sets the
 * quantity of one existing purchase cost link. It never creates a link and never removes
 * a quick amount, so an edit sent from a stale window is a 404 that writes nothing.
 */

import { randomUUID } from 'node:crypto';

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import { CostProfileType, ProfitRecomputeReason } from '@pazarsync/db/enums';

import { createApp } from '../../../src/app';
import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  COST_FIXTURE_EPOCH,
  createCostProfile,
  createMembership,
  createOrder,
  createOrderItem,
  createOrganization,
  createProduct,
  createProductVariant,
  createQuickCost,
  createStore,
} from '../../helpers/factories';

interface Fixture {
  readonly token: string;
  readonly orgId: string;
  readonly storeId: string;
  readonly variantId: string;
}

describe('PATCH /v1/organizations/:orgId/variants/:variantId/cost-profiles/:profileId', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  async function setup(): Promise<Fixture> {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);
    const product = await createProduct(org.id, store.id);
    const variant = await createProductVariant(org.id, store.id, product.id);
    return {
      token: user.accessToken,
      orgId: org.id,
      storeId: store.id,
      variantId: variant.id,
    };
  }

  /** A profile of the fixture's store and the variant's link to it, attached long ago. */
  async function seedLinkedProfile(
    fixture: Fixture,
    options: { type?: CostProfileType; quantity?: number } = {},
  ): Promise<string> {
    const profile = await createCostProfile(fixture.orgId, {
      storeId: fixture.storeId,
      type: options.type ?? CostProfileType.COGS,
    });
    await prisma.productVariantCostProfile.create({
      data: {
        organizationId: fixture.orgId,
        productVariantId: fixture.variantId,
        profileId: profile.id,
        quantity: options.quantity ?? 1,
        attachedAt: COST_FIXTURE_EPOCH,
      },
    });
    return profile.id;
  }

  async function send(
    fixture: Fixture,
    method: 'PATCH' | 'POST' | 'PUT',
    path: string,
    body: unknown,
  ): Promise<Response> {
    return app.request(`/v1/organizations/${fixture.orgId}/${path}`, {
      method,
      headers: { Authorization: bearer(fixture.token), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function editQuantity(
    fixture: Fixture,
    profileId: string,
    body: unknown,
  ): Promise<Response> {
    return send(fixture, 'PATCH', `variants/${fixture.variantId}/cost-profiles/${profileId}`, body);
  }

  /** The variant's link rows, whole, so a test can prove that none of them changed. */
  async function linksOf(fixture: Fixture) {
    return prisma.productVariantCostProfile.findMany({
      where: { organizationId: fixture.orgId, productVariantId: fixture.variantId },
      orderBy: { profileId: 'asc' },
    });
  }

  async function removalsOf(fixture: Fixture) {
    return prisma.costLinkRemoval.findMany({
      where: { organizationId: fixture.orgId, productVariantId: fixture.variantId },
      orderBy: { id: 'asc' },
    });
  }

  async function seedOrder(fixture: Fixture, sellerInputsFinalAt: Date | null): Promise<string> {
    const order = await createOrder(fixture.orgId, fixture.storeId, { sellerInputsFinalAt });
    await createOrderItem(order.id, fixture.orgId, { productVariantId: fixture.variantId });
    return order.id;
  }

  async function queued(fixture: Fixture) {
    return prisma.profitRecomputeRequest.findMany({
      where: { organizationId: fixture.orgId },
      select: { orderId: true, reason: true },
    });
  }

  async function clearQueue(fixture: Fixture): Promise<void> {
    await prisma.profitRecomputeRequest.deleteMany({ where: { organizationId: fixture.orgId } });
  }

  it('returns 401 without a token', async () => {
    const res = await app.request(
      `/v1/organizations/${randomUUID()}/variants/${randomUUID()}/cost-profiles/${randomUUID()}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 10 }),
      },
    );
    expect(res.status).toBe(401);
  });

  it('PATCH 10 on a linked pair answers changed true, logs one removal row with the old quantity and moves attached_at', async () => {
    const fixture = await setup();
    const profileId = await seedLinkedProfile(fixture, { quantity: 3 });
    const [before] = await linksOf(fixture);

    const res = await editQuantity(fixture, profileId, { quantity: 10 });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ quantity: 10, changed: true });
    const links = await linksOf(fixture);
    expect(links).toHaveLength(1);
    const link = links[0]!;
    // The same row, updated in place.
    expect(link.id).toBe(before!.id);
    expect(link.quantity).toBe(10);
    expect(link.attachedAt.getTime()).toBeGreaterThan(COST_FIXTURE_EPOCH.getTime());
    const removals = await removalsOf(fixture);
    expect(removals).toHaveLength(1);
    expect(removals[0]).toMatchObject({
      profileId,
      quantity: 3,
      attachedAt: COST_FIXTURE_EPOCH,
      detachedAt: link.attachedAt,
    });
  });

  it('accepts the ids spelled in uppercase', async () => {
    const fixture = await setup();
    const profileId = await seedLinkedProfile(fixture);
    const orderId = await seedOrder(fixture, null);

    const res = await send(
      fixture,
      'PATCH',
      `variants/${fixture.variantId.toUpperCase()}/cost-profiles/${profileId.toUpperCase()}`,
      { quantity: 10 },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ quantity: 10, changed: true });
    expect((await queued(fixture)).map((request) => request.orderId)).toEqual([orderId]);
  });

  it('the quantity edit enqueues the open orders and queues no final order', async () => {
    const fixture = await setup();
    const profileId = await seedLinkedProfile(fixture);
    const openOrderId = await seedOrder(fixture, null);
    await seedOrder(fixture, new Date());

    const res = await editQuantity(fixture, profileId, { quantity: 10 });

    expect(res.status).toBe(200);
    expect(await queued(fixture)).toEqual([
      { orderId: openOrderId, reason: ProfitRecomputeReason.COST_CHANGED },
    ]);
  });

  it('the same quantity answers changed false, writes no removal row, keeps attached_at and queues nothing', async () => {
    const fixture = await setup();
    const profileId = await seedLinkedProfile(fixture, { quantity: 10 });
    await seedOrder(fixture, null);
    const before = await linksOf(fixture);

    const res = await editQuantity(fixture, profileId, { quantity: 10 });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ quantity: 10, changed: false });
    expect(await linksOf(fixture)).toEqual(before);
    expect(await removalsOf(fixture)).toHaveLength(0);
    expect(await queued(fixture)).toHaveLength(0);
  });

  it('changes only the link of the named profile', async () => {
    const fixture = await setup();
    const editedId = await seedLinkedProfile(fixture);
    const otherId = await seedLinkedProfile(fixture, { quantity: 2 });
    const extraId = await seedLinkedProfile(fixture, { type: CostProfileType.OTHER });

    const res = await editQuantity(fixture, editedId, { quantity: 10 });

    expect(res.status).toBe(200);
    const quantityOf = new Map(
      (await linksOf(fixture)).map((link) => [link.profileId, link.quantity]),
    );
    expect(quantityOf).toEqual(
      new Map([
        [editedId, 10],
        [otherId, 2],
        [extraId, 1],
      ]),
    );
  });

  it('an edit for a pair that is no longer linked answers 404, writes nothing and keeps the quick amount', async () => {
    const fixture = await setup();
    const profileId = await seedLinkedProfile(fixture);
    await seedOrder(fixture, null);
    // Another window gave the product a quick amount and took it off the profile.
    const quickSet = await send(fixture, 'PUT', 'quick-costs', {
      target: { kind: 'VARIANTS', variantIds: [fixture.variantId] },
      amountGross: '45.00',
      vatRate: 20,
      detachPurchaseProfiles: true,
    });
    expect(quickSet.status).toBe(200);
    const links = await linksOf(fixture);
    expect(links).toHaveLength(1);
    expect(links[0]!.profileId).not.toBe(profileId);
    const removals = await removalsOf(fixture);
    await clearQueue(fixture);

    const res = await editQuantity(fixture, profileId, { quantity: 10 });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
    expect(await linksOf(fixture)).toEqual(links);
    expect(await removalsOf(fixture)).toEqual(removals);
    expect(await queued(fixture)).toHaveLength(0);
  });

  it('after the profile was swapped for another purchase profile the edit answers 404 and the product keeps exactly one link', async () => {
    const fixture = await setup();
    const oldProfileId = await seedLinkedProfile(fixture);
    const newProfile = await createCostProfile(fixture.orgId, { storeId: fixture.storeId });
    await seedOrder(fixture, null);
    const swapped = await send(fixture, 'POST', 'cost-profile-attachments/replace', {
      variantIds: [fixture.variantId],
      profileIds: [newProfile.id],
    });
    expect(swapped.status).toBe(200);
    const links = await linksOf(fixture);
    await clearQueue(fixture);

    const res = await editQuantity(fixture, oldProfileId, { quantity: 10 });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
    expect(links.map((link) => link.profileId)).toEqual([newProfile.id]);
    expect(await linksOf(fixture)).toEqual(links);
    expect(await queued(fixture)).toHaveLength(0);
  });

  it("a link to an extra expense profile, to an archived profile and a quick amount's own profile answer 404 and stay at 1", async () => {
    const fixture = await setup();
    const extraId = await seedLinkedProfile(fixture, { type: CostProfileType.OTHER });
    const archivedId = await seedLinkedProfile(fixture);
    await prisma.costProfile.update({
      where: { id: archivedId },
      data: { archivedAt: new Date() },
    });
    // The quick amount sits on a second variant: a variant has one purchase source.
    const product = await createProduct(fixture.orgId, fixture.storeId);
    const quickVariant = await createProductVariant(fixture.orgId, fixture.storeId, product.id);
    const quick = await createQuickCost(fixture.orgId, fixture.storeId, quickVariant.id);
    const quickFixture: Fixture = { ...fixture, variantId: quickVariant.id };
    await seedOrder(fixture, null);
    await seedOrder(quickFixture, null);

    const refusals = [
      await editQuantity(fixture, extraId, { quantity: 10 }),
      await editQuantity(fixture, archivedId, { quantity: 10 }),
      await editQuantity(quickFixture, quick.id, { quantity: 10 }),
    ];

    for (const res of refusals) {
      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
    }
    const links = [...(await linksOf(fixture)), ...(await linksOf(quickFixture))];
    expect(links).toHaveLength(3);
    expect(links.every((link) => link.quantity === 1)).toBe(true);
    expect(await removalsOf(fixture)).toHaveLength(0);
    expect(await removalsOf(quickFixture)).toHaveLength(0);
    expect(await queued(fixture)).toHaveLength(0);
  });

  it.each([{ quantity: 0 }, { quantity: 1.5 }, { quantity: 10_000 }, {}])(
    'the body %j is refused with 422 INVALID_QUANTITY and writes nothing',
    async (body) => {
      const fixture = await setup();
      const profileId = await seedLinkedProfile(fixture, { quantity: 3 });
      const before = await linksOf(fixture);

      const res = await editQuantity(fixture, profileId, body);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({
        code: 'VALIDATION_ERROR',
        errors: [{ field: 'quantity', code: 'INVALID_QUANTITY' }],
      });
      expect(await linksOf(fixture)).toEqual(before);
    },
  );
});
