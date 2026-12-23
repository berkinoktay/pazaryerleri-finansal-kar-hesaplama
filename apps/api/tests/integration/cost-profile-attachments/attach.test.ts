import { randomUUID } from 'node:crypto';

import { Decimal } from 'decimal.js';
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
  createQuickCost,
  createStore,
} from '../../helpers/factories';

describe('POST /v1/organizations/:orgId/cost-profile-attachments/attach', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  // ─── Seed helpers ───────────────────────────────────────────────────────────

  async function seedProfile(orgId: string, storeId: string) {
    return prisma.costProfile.create({
      data: {
        organizationId: orgId,
        storeId,
        name: `Profile-${randomUUID().slice(0, 8)}`,
        type: 'COGS',
        amountGross: new Decimal('25.50'),
        vatRate: 18,
      },
    });
  }

  async function seedVariant(orgId: string, storeId: string) {
    const product = await prisma.product.create({
      data: {
        organizationId: orgId,
        storeId,
        platformContentId: BigInt(Math.floor(Math.random() * 1_000_000_000)),
        productMainId: `main-${randomUUID().slice(0, 8)}`,
        title: 'Test Product',
      },
    });
    return prisma.productVariant.create({
      data: {
        organizationId: orgId,
        storeId,
        productId: product.id,
        platformVariantId: BigInt(Math.floor(Math.random() * 1_000_000_000)),
        barcode: randomUUID().slice(0, 13),
        stockCode: `SKU-${randomUUID().slice(0, 8)}`,
        salePrice: new Decimal('199.99'),
        listPrice: new Decimal('249.99'),
      },
    });
  }

  it('returns 401 without a token', async () => {
    const org = await createOrganization();
    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/attach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [randomUUID()], variantIds: [randomUUID()] }),
    });
    expect(res.status).toBe(401);
  });

  it('returns 403 when not a member', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/attach`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [randomUUID()], variantIds: [randomUUID()] }),
    });
    expect(res.status).toBe(403);
  });

  it('attaches profiles to variants and returns { attached, changedVariantCount }', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const profile = await seedProfile(org.id, store.id);
    const variant = await seedVariant(org.id, store.id);

    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/attach`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profile.id], variantIds: [variant.id] }),
    });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ attached: 1, changedVariantCount: 1 });

    // Verify the link exists in DB
    const links = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variant.id },
    });
    expect(links).toHaveLength(1);
    expect(links[0]?.profileId).toBe(profile.id);
  });

  it('is idempotent: re-attaching returns attached 0 and changedVariantCount 0', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const profile = await seedProfile(org.id, store.id);
    const variant = await seedVariant(org.id, store.id);

    const body = JSON.stringify({ profileIds: [profile.id], variantIds: [variant.id] });
    const headers = { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' };
    const path = `/v1/organizations/${org.id}/cost-profile-attachments/attach`;

    await app.request(path, { method: 'POST', headers, body });
    const second = await app.request(path, { method: 'POST', headers, body });

    expect(second.status).toBe(200);
    const result: unknown = await second.json();
    expect(result).toMatchObject({ attached: 0, changedVariantCount: 0 });
  });

  it('returns 409 COST_PROFILE_ARCHIVED_CANNOT_ATTACH for an archived profile', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const archived = await prisma.costProfile.create({
      data: {
        organizationId: org.id,
        storeId: store.id,
        name: 'Archived',
        type: 'COGS',
        amountGross: new Decimal('10.00'),
        vatRate: 0,
        archivedAt: new Date(),
      },
    });
    const variant = await seedVariant(org.id, store.id);

    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/attach`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [archived.id], variantIds: [variant.id] }),
    });
    expect(res.status).toBe(409);
    const err = (await res.json()) as { code: string };
    expect(err.code).toBe('COST_PROFILE_ARCHIVED_CANNOT_ATTACH');
  });

  it('returns 422 COST_PROFILE_VARIANT_ORG_MISMATCH for a cross-org variant', async () => {
    const user = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, user.id);
    const orgB = await createOrganization();
    const storeA = await createStore(orgA.id);
    const storeB = await createStore(orgB.id);

    const profileA = await seedProfile(orgA.id, storeA.id);
    const variantB = await seedVariant(orgB.id, storeB.id);

    const res = await app.request(`/v1/organizations/${orgA.id}/cost-profile-attachments/attach`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profileA.id], variantIds: [variantB.id] }),
    });
    expect(res.status).toBe(422);
    const err = (await res.json()) as { code: string };
    expect(err.code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');
  });

  // --- Attach with a link quantity ---

  describe('with a quantity', () => {
    interface Fixture {
      readonly token: string;
      readonly orgId: string;
      readonly storeId: string;
      readonly profileId: string;
      readonly variantId: string;
    }

    async function setup(): Promise<Fixture> {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const profile = await seedProfile(org.id, store.id);
      const variant = await seedVariant(org.id, store.id);
      return {
        token: user.accessToken,
        orgId: org.id,
        storeId: store.id,
        profileId: profile.id,
        variantId: variant.id,
      };
    }

    async function attach(fixture: Fixture, body: Record<string, unknown>): Promise<Response> {
      return app.request(`/v1/organizations/${fixture.orgId}/cost-profile-attachments/attach`, {
        method: 'POST',
        headers: { Authorization: bearer(fixture.token), 'Content-Type': 'application/json' },
        body: JSON.stringify({
          profileIds: [fixture.profileId],
          variantIds: [fixture.variantId],
          ...body,
        }),
      });
    }

    /** A link attached long ago, so a later quantity change always closes a real period. */
    async function seedLink(
      fixture: Fixture,
      quantity: number,
      ids: { profileId?: string; variantId?: string } = {},
    ) {
      return prisma.productVariantCostProfile.create({
        data: {
          organizationId: fixture.orgId,
          profileId: ids.profileId ?? fixture.profileId,
          productVariantId: ids.variantId ?? fixture.variantId,
          quantity,
          attachedAt: COST_FIXTURE_EPOCH,
        },
      });
    }

    /** Every link of the organization with its quantity, ordered by variant, then profile. */
    async function quantities(
      fixture: Fixture,
    ): Promise<Array<{ profileId: string; productVariantId: string; quantity: number }>> {
      return prisma.productVariantCostProfile.findMany({
        where: { organizationId: fixture.orgId },
        select: { profileId: true, productVariantId: true, quantity: true },
        orderBy: [{ productVariantId: 'asc' }, { profileId: 'asc' }],
      });
    }

    async function removals(fixture: Fixture) {
      return prisma.costLinkRemoval.findMany({
        where: { organizationId: fixture.orgId },
        orderBy: { id: 'asc' },
      });
    }

    it('attach with quantity 10 creates the link with 10 and reports attached 1, updated 0', async () => {
      const fixture = await setup();

      const res = await attach(fixture, { quantity: 10 });

      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({
        attached: 1,
        updated: 0,
        changedVariantCount: 1,
        bufferEntriesPromoted: 0,
      });
      expect(await quantities(fixture)).toEqual([
        { profileId: fixture.profileId, productVariantId: fixture.variantId, quantity: 10 },
      ]);
      expect(await removals(fixture)).toHaveLength(0);
    });

    it('attach without a quantity creates the link with 1', async () => {
      const fixture = await setup();

      const res = await attach(fixture, {});

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ attached: 1, updated: 0, changedVariantCount: 1 });
      expect(await quantities(fixture)).toEqual([
        { profileId: fixture.profileId, productVariantId: fixture.variantId, quantity: 1 },
      ]);
    });

    it('re-attaching without a quantity keeps 10 and reports no change', async () => {
      const fixture = await setup();
      await seedLink(fixture, 10);

      const res = await attach(fixture, {});

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ attached: 0, updated: 0, changedVariantCount: 0 });
      const link = await prisma.productVariantCostProfile.findFirstOrThrow({
        where: { organizationId: fixture.orgId, productVariantId: fixture.variantId },
      });
      expect(link.quantity).toBe(10);
      expect(link.attachedAt).toEqual(COST_FIXTURE_EPOCH);
      expect(await removals(fixture)).toHaveLength(0);
    });

    it('an explicit quantity updates the linked pair, reports updated 1 and changedVariantCount 1, and logs one removal row with the old quantity', async () => {
      const fixture = await setup();
      const seeded = await seedLink(fixture, 3);

      const res = await attach(fixture, { quantity: 10 });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ attached: 0, updated: 1, changedVariantCount: 1 });
      const link = await prisma.productVariantCostProfile.findFirstOrThrow({
        where: { organizationId: fixture.orgId, productVariantId: fixture.variantId },
      });
      expect(link.id).toBe(seeded.id);
      expect(link.quantity).toBe(10);
      const logged = await removals(fixture);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toMatchObject({
        profileId: fixture.profileId,
        productVariantId: fixture.variantId,
        quantity: 3,
        attachedAt: COST_FIXTURE_EPOCH,
        detachedAt: link.attachedAt,
      });
    });

    it('an explicit 1 sets a linked pair of 10 back to 1', async () => {
      const fixture = await setup();
      await seedLink(fixture, 10);

      const res = await attach(fixture, { quantity: 1 });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ attached: 0, updated: 1, changedVariantCount: 1 });
      expect((await quantities(fixture)).map((link) => link.quantity)).toEqual([1]);
    });

    it('the same quantity again reports updated 0', async () => {
      const fixture = await setup();
      await seedLink(fixture, 10);

      const res = await attach(fixture, { quantity: 10 });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ attached: 0, updated: 0, changedVariantCount: 0 });
      expect(await removals(fixture)).toHaveLength(0);
    });

    it('a mixed list: new pairs are created with the quantity, linked pairs are updated', async () => {
      const fixture = await setup();
      const second = await seedProfile(fixture.orgId, fixture.storeId);
      const [unlinked, already] = await Promise.all([
        seedVariant(fixture.orgId, fixture.storeId),
        seedVariant(fixture.orgId, fixture.storeId),
      ]);
      const untouched = await seedVariant(fixture.orgId, fixture.storeId);
      // Two profiles by three variants. The fixture variant has one link to change and one
      // new pair, `unlinked` gets two new pairs, `already` holds both links at the quantity.
      await seedLink(fixture, 2);
      await seedLink(fixture, 10, { variantId: already.id });
      await seedLink(fixture, 10, { variantId: already.id, profileId: second.id });
      // Not in the request: keeps its quantity.
      await seedLink(fixture, 4, { variantId: untouched.id });

      const res = await attach(fixture, {
        profileIds: [fixture.profileId, second.id],
        variantIds: [fixture.variantId, unlinked.id, already.id],
        quantity: 10,
      });

      expect(res.status).toBe(200);
      // The fixture variant has both a new and a changed link and counts once.
      expect(await res.json()).toMatchObject({ attached: 3, updated: 1, changedVariantCount: 2 });
      const links = await quantities(fixture);
      expect(links).toHaveLength(7);
      expect(
        links.filter((link) => link.productVariantId !== untouched.id).map((link) => link.quantity),
      ).toEqual([10, 10, 10, 10, 10, 10]);
      expect(
        links.filter((link) => link.productVariantId === untouched.id).map((link) => link.quantity),
      ).toEqual([4]);
      expect((await removals(fixture)).map((removal) => removal.quantity)).toEqual([2]);
    });

    it.each([10, 1])(
      'a quantity (%d) with an extra expense profile in the set is refused with 422 QUANTITY_ONLY_FOR_PURCHASE_COST and writes nothing',
      async (quantity) => {
        const fixture = await setup();
        const extra = await createCostProfile(fixture.orgId, {
          storeId: fixture.storeId,
          type: CostProfileType.OTHER,
        });
        // The purchase profile of the set would replace this quick amount.
        const quick = await createQuickCost(fixture.orgId, fixture.storeId, fixture.variantId);
        const order = await createOrder(fixture.orgId, fixture.storeId);
        await createOrderItem(order.id, fixture.orgId, { productVariantId: fixture.variantId });

        const res = await attach(fixture, {
          profileIds: [fixture.profileId, extra.id],
          quantity,
        });

        expect(res.status).toBe(422);
        expect(await res.json()).toMatchObject({
          code: 'VALIDATION_ERROR',
          errors: [{ field: 'quantity', code: 'QUANTITY_ONLY_FOR_PURCHASE_COST' }],
        });
        expect(await quantities(fixture)).toEqual([
          { profileId: quick.id, productVariantId: fixture.variantId, quantity: 1 },
        ]);
        expect(await removals(fixture)).toHaveLength(0);
        expect(
          await prisma.profitRecomputeRequest.count({ where: { organizationId: fixture.orgId } }),
        ).toBe(0);
      },
    );

    it.each([0, 1.5, 10_000])(
      'quantity %d is refused with INVALID_QUANTITY and writes nothing',
      async (quantity) => {
        const fixture = await setup();

        const res = await attach(fixture, { quantity });

        expect(res.status).toBe(422);
        expect(await res.json()).toMatchObject({
          code: 'VALIDATION_ERROR',
          errors: [{ field: 'quantity', code: 'INVALID_QUANTITY' }],
        });
        expect(await quantities(fixture)).toHaveLength(0);
      },
    );

    it('attach with a quantity on a linked pair enqueues the open orders and queues no final order', async () => {
      const fixture = await setup();
      await seedLink(fixture, 1);
      const open = await createOrder(fixture.orgId, fixture.storeId);
      await createOrderItem(open.id, fixture.orgId, { productVariantId: fixture.variantId });
      const final = await createOrder(fixture.orgId, fixture.storeId, {
        sellerInputsFinalAt: new Date(),
      });
      await createOrderItem(final.id, fixture.orgId, { productVariantId: fixture.variantId });

      const res = await attach(fixture, { quantity: 10 });

      expect(res.status).toBe(200);
      const queued = await prisma.profitRecomputeRequest.findMany({
        where: { organizationId: fixture.orgId },
        select: { orderId: true, reason: true },
      });
      expect(queued).toEqual([{ orderId: open.id, reason: ProfitRecomputeReason.COST_CHANGED }]);
    });

    it("a quantity on a link of an archived profile is refused with the attach's 409", async () => {
      const fixture = await setup();
      await seedLink(fixture, 3);
      await prisma.costProfile.update({
        where: { id: fixture.profileId },
        data: { archivedAt: new Date() },
      });

      const res = await attach(fixture, { quantity: 10 });

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: 'COST_PROFILE_ARCHIVED_CANNOT_ATTACH' });
      expect((await quantities(fixture)).map((link) => link.quantity)).toEqual([3]);
      expect(await removals(fixture)).toHaveLength(0);
    });
  });
});
