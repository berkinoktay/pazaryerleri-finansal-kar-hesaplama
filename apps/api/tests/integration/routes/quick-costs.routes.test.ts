import { randomUUID } from 'node:crypto';

import { z } from '@hono/zod-openapi';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import {
  CostChargeBasis,
  CostProfileScope,
  CostProfileType,
  ProfitRecomputeReason,
} from '@pazarsync/db/enums';
import { COST_PROFILE_NAME_MAX_LENGTH } from '@pazarsync/utils';

import { createApp } from '../../../src/app';
import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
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

const SetResponseSchema = z.object({
  changedVariantCount: z.number(),
  bufferEntriesPromoted: z.number(),
});
const ClearResponseSchema = z.object({ clearedVariantCount: z.number() });
const WireProfileSchema = z.object({
  id: z.string(),
  storeId: z.string(),
  name: z.string(),
  type: z.string(),
  amountGross: z.string(),
  vatRate: z.number(),
});
const ProfileListSchema = z.object({ data: z.array(WireProfileSchema) });
const VariantProfilesSchema = z.object({
  data: z.array(WireProfileSchema),
  quickAmount: z.unknown(),
});
const VersionListSchema = z.object({
  data: z.array(
    z.object({
      version: z.number(),
      name: z.string().nullable(),
      changedFields: z.array(z.string()),
    }),
  ),
});
const ProfileBasisSchema = z.object({ id: z.string(), chargeBasis: z.string() });
const ProblemSchema = z.object({
  code: z.string(),
  errors: z.array(z.object({ field: z.string(), code: z.string() })).optional(),
  meta: z
    .object({
      profileIds: z.array(z.string()).optional(),
      conflictingVariantCount: z.number().optional(),
      targetVariantCount: z.number().optional(),
      allLinksSingleQuantity: z.boolean().optional(),
    })
    .optional(),
});

interface Fixture {
  readonly token: string;
  readonly userId: string;
  readonly orgId: string;
  readonly storeId: string;
}

describe('Quick cost routes', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  // --- Seed helpers ----------------------------------------------------------

  async function seedOwner(): Promise<Fixture> {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);
    return { token: user.accessToken, userId: user.id, orgId: org.id, storeId: store.id };
  }

  /** A variant of a new product (or of `productId`) with the given sale VAT rate. */
  async function seedVariant(
    fx: Pick<Fixture, 'orgId' | 'storeId'>,
    vatRate: number | null,
    productId?: string,
  ): Promise<string> {
    const pid = productId ?? (await createProduct(fx.orgId, fx.storeId)).id;
    const variant = await createProductVariant(fx.orgId, fx.storeId, pid);
    await prisma.productVariant.update({ where: { id: variant.id }, data: { vatRate } });
    return variant.id;
  }

  /** A non-final order holding one item of `variantId`, so a cost change queues it. */
  async function seedOpenOrder(fx: Fixture, variantId: string): Promise<string> {
    const order = await createOrder(fx.orgId, fx.storeId);
    await createOrderItem(order.id, fx.orgId, { productVariantId: variantId });
    return order.id;
  }

  async function linkProfile(
    fx: Fixture,
    variantId: string,
    profileId: string,
    quantity = 1,
  ): Promise<void> {
    await prisma.productVariantCostProfile.create({
      data: { organizationId: fx.orgId, productVariantId: variantId, profileId, quantity },
    });
  }

  async function putQuickCost(fx: Fixture, body: unknown): Promise<Response> {
    return app.request(`/v1/organizations/${fx.orgId}/quick-costs`, {
      method: 'PUT',
      headers: { Authorization: bearer(fx.token), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function clearQuickCost(fx: Fixture, body: unknown): Promise<Response> {
    return app.request(`/v1/organizations/${fx.orgId}/quick-costs/clear`, {
      method: 'POST',
      headers: { Authorization: bearer(fx.token), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function convertQuickCost(fx: Fixture, body: unknown): Promise<Response> {
    return app.request(`/v1/organizations/${fx.orgId}/quick-costs/convert`, {
      method: 'POST',
      headers: { Authorization: bearer(fx.token), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function getJson(fx: Fixture, path: string): Promise<Response> {
    return app.request(`/v1/organizations/${fx.orgId}/${path}`, {
      headers: { Authorization: bearer(fx.token) },
    });
  }

  function variantsTarget(...variantIds: string[]): { kind: 'VARIANTS'; variantIds: string[] } {
    return { kind: 'VARIANTS', variantIds };
  }

  async function ownProfilesOf(variantId: string) {
    return prisma.costProfile.findMany({
      where: { ownerVariantId: variantId },
      include: { versions: { orderBy: { version: 'asc' } } },
    });
  }

  async function linkedProfileIds(variantId: string): Promise<string[]> {
    const links = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variantId },
      select: { profileId: true },
      orderBy: { profileId: 'asc' },
    });
    return links.map((link) => link.profileId);
  }

  async function removalProfileIds(variantId: string): Promise<string[]> {
    const rows = await prisma.costLinkRemoval.findMany({
      where: { productVariantId: variantId },
      select: { profileId: true },
      orderBy: { profileId: 'asc' },
    });
    return rows.map((row) => row.profileId);
  }

  // --- Auth ------------------------------------------------------------------

  describe('auth', () => {
    it('returns 401 without a token', async () => {
      const org = await createOrganization();
      const res = await app.request(`/v1/organizations/${org.id}/quick-costs`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          target: variantsTarget(randomUUID()),
          amountGross: '10.00',
        }),
      });
      expect(res.status).toBe(401);
    });

    it('returns 403 for a non-member', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      const res = await putQuickCost(
        { token: user.accessToken, userId: user.id, orgId: org.id, storeId: randomUUID() },
        { target: variantsTarget(randomUUID()), amountGross: '10.00' },
      );
      expect(res.status).toBe(403);
    });

    it('returns 403 for a VIEWER (read-only role)', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id, 'VIEWER');
      const res = await clearQuickCost(
        { token: user.accessToken, userId: user.id, orgId: org.id, storeId: randomUUID() },
        { target: variantsTarget(randomUUID()) },
      );
      expect(res.status).toBe(403);
    });
  });

  // --- Set -------------------------------------------------------------------

  describe('PUT /v1/organizations/:orgId/quick-costs', () => {
    it('first set creates a nameless LISTING_OWN profile with version 1 and a link, and queues COST_CHANGED', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);
      const orderId = await seedOpenOrder(fx, variantId);

      const res = await putQuickCost(fx, {
        target: variantsTarget(variantId),
        amountGross: '150.00',
      });

      expect(res.status).toBe(200);
      expect(SetResponseSchema.parse(await res.json())).toEqual({
        changedVariantCount: 1,
        bufferEntriesPromoted: 0,
      });
      const profiles = await ownProfilesOf(variantId);
      expect(profiles).toHaveLength(1);
      const [profile] = profiles;
      expect(profile).toMatchObject({
        organizationId: fx.orgId,
        storeId: fx.storeId,
        scope: CostProfileScope.LISTING_OWN,
        name: null,
        type: CostProfileType.COGS,
        createdBy: fx.userId,
        updatedBy: fx.userId,
      });
      expect(profile?.amountGross.toString()).toBe('150');
      expect(profile?.vatRate.toString()).toBe('20');
      expect(profile?.versions).toHaveLength(1);
      expect(profile?.versions[0]).toMatchObject({
        version: 1,
        name: null,
        type: CostProfileType.COGS,
        changedFields: [],
        changedBy: fx.userId,
      });
      expect(await linkedProfileIds(variantId)).toEqual([profile?.id]);
      const queued = await prisma.profitRecomputeRequest.findUnique({ where: { orderId } });
      expect(queued?.reason).toBe(ProfitRecomputeReason.COST_CHANGED);
    });

    it('the same amount and VAT rate again changes nothing: 0, one version, no new queue row', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);
      await seedOpenOrder(fx, variantId);
      const body = { target: variantsTarget(variantId), amountGross: '150.00', vatRate: 20 };

      expect((await putQuickCost(fx, body)).status).toBe(200);
      await prisma.profitRecomputeRequest.deleteMany();

      const res = await putQuickCost(fx, body);
      expect(res.status).toBe(200);
      expect(SetResponseSchema.parse(await res.json()).changedVariantCount).toBe(0);
      const [profile] = await ownProfilesOf(variantId);
      expect(profile?.versions).toHaveLength(1);
      expect(await prisma.profitRecomputeRequest.count()).toBe(0);
    });

    it('a new amount appends version 2 recording the amount change', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);
      expect(
        (await putQuickCost(fx, { target: variantsTarget(variantId), amountGross: '150.00' }))
          .status,
      ).toBe(200);

      const res = await putQuickCost(fx, {
        target: variantsTarget(variantId),
        amountGross: '175.50',
      });

      expect(res.status).toBe(200);
      expect(SetResponseSchema.parse(await res.json()).changedVariantCount).toBe(1);
      const [profile] = await ownProfilesOf(variantId);
      expect(profile?.amountGross.toString()).toBe('175.5');
      expect(profile?.versions.map((v) => v.version)).toEqual([1, 2]);
      expect(profile?.versions[1]).toMatchObject({ name: null, changedFields: ['amountGross'] });
      expect(profile?.versions[1]?.amountGross.toString()).toBe('175.5');
    });

    it('a PRODUCT target gives every variant its own profile, each with its own VAT default', async () => {
      const fx = await seedOwner();
      const product = await createProduct(fx.orgId, fx.storeId);
      const tenPercent = await seedVariant(fx, 10, product.id);
      const twentyPercent = await seedVariant(fx, 20, product.id);

      const res = await putQuickCost(fx, {
        target: { kind: 'PRODUCT', productId: product.id },
        amountGross: '50.00',
      });

      expect(res.status).toBe(200);
      expect(SetResponseSchema.parse(await res.json()).changedVariantCount).toBe(2);
      const [ten] = await ownProfilesOf(tenPercent);
      const [twenty] = await ownProfilesOf(twentyPercent);
      expect(ten?.vatRate.toString()).toBe('10');
      expect(twenty?.vatRate.toString()).toBe('20');
      expect(ten?.id).not.toBe(twenty?.id);
      expect(await linkedProfileIds(tenPercent)).toEqual([ten?.id]);
      expect(await linkedProfileIds(twentyPercent)).toEqual([twenty?.id]);
    });

    it('a new amount on quick amounts of two VAT rates updates each at its own rate', async () => {
      const fx = await seedOwner();
      const product = await createProduct(fx.orgId, fx.storeId);
      const tenPercent = await seedVariant(fx, 20, product.id);
      const twentyPercent = await seedVariant(fx, 20, product.id);
      await createQuickCost(fx.orgId, fx.storeId, tenPercent, {
        amountGross: '40.00',
        vatRate: 10,
      });
      await createQuickCost(fx.orgId, fx.storeId, twentyPercent, {
        amountGross: '40.00',
        vatRate: 20,
      });

      const res = await putQuickCost(fx, {
        target: { kind: 'PRODUCT', productId: product.id },
        amountGross: '45.00',
      });

      expect(res.status).toBe(200);
      expect(SetResponseSchema.parse(await res.json()).changedVariantCount).toBe(2);
      const expectedRates: Array<[string, string]> = [
        [tenPercent, '10'],
        [twentyPercent, '20'],
      ];
      for (const [variantId, rate] of expectedRates) {
        const [profile] = await ownProfilesOf(variantId);
        expect(profile?.amountGross.toString()).toBe('45');
        expect(profile?.vatRate.toString()).toBe(rate);
        expect(profile?.versions.map((v) => v.version)).toEqual([1, 2]);
        expect(profile?.versions[1]).toMatchObject({ changedFields: ['amountGross'] });
        expect(profile?.versions[1]?.vatRate.toString()).toBe(rate);
      }
    });

    describe('VAT rate resolution', () => {
      it('the request VAT rate wins over the quick amount and the variant rate', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, 10);
        await createQuickCost(fx.orgId, fx.storeId, variantId, {
          amountGross: '60.00',
          vatRate: 18,
        });

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId),
          amountGross: '60.00',
          vatRate: 20,
        });

        expect(res.status).toBe(200);
        const [profile] = await ownProfilesOf(variantId);
        expect(profile?.vatRate.toString()).toBe('20');
        expect(profile?.versions[1]).toMatchObject({ version: 2, changedFields: ['vatRate'] });
      });

      it('without a request rate, the quick amount keeps its own rate', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, 10);
        await createQuickCost(fx.orgId, fx.storeId, variantId, {
          amountGross: '60.00',
          vatRate: 18,
        });

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId),
          amountGross: '70.00',
        });

        expect(res.status).toBe(200);
        const [profile] = await ownProfilesOf(variantId);
        expect(profile?.vatRate.toString()).toBe('18');
        expect(profile?.versions[1]).toMatchObject({ changedFields: ['amountGross'] });
      });

      it('without a request rate or a quick amount, the variant sale VAT rate applies', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, 10);

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId),
          amountGross: '70.00',
        });

        expect(res.status).toBe(200);
        const [profile] = await ownProfilesOf(variantId);
        expect(profile?.vatRate.toString()).toBe('10');
      });

      it('no source at all is a 422 on vatRate and writes nothing', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, null);
        // An archived purchase link the set would delete: it must survive the refusal.
        const archived = await createCostProfile(fx.orgId, { storeId: fx.storeId });
        await linkProfile(fx, variantId, archived.id);
        await prisma.costProfile.update({
          where: { id: archived.id },
          data: { archivedAt: new Date() },
        });

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId),
          amountGross: '70.00',
        });

        expect(res.status).toBe(422);
        const body = ProblemSchema.parse(await res.json());
        expect(body.code).toBe('VALIDATION_ERROR');
        expect(body.errors).toEqual([{ field: 'vatRate', code: 'QUICK_COST_VAT_RATE_REQUIRED' }]);
        expect(await ownProfilesOf(variantId)).toEqual([]);
        expect(await linkedProfileIds(variantId)).toEqual([archived.id]);
        expect(await removalProfileIds(variantId)).toEqual([]);
      });
    });

    it('accepts an amount of "0"', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);

      const res = await putQuickCost(fx, { target: variantsTarget(variantId), amountGross: '0' });

      expect(res.status).toBe(200);
      const [profile] = await ownProfilesOf(variantId);
      expect(profile?.amountGross.toString()).toBe('0');
      expect(await linkedProfileIds(variantId)).toEqual([profile?.id]);
    });

    describe('amount cap (Decimal(12,2) ceiling)', () => {
      it('an amount above the ceiling is a 422 AMOUNT_TOO_LARGE on amountGross and writes nothing', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, 20);

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId),
          amountGross: '10000000000.00',
        });

        expect(res.status).toBe(422);
        const body = ProblemSchema.parse(await res.json());
        expect(body.code).toBe('VALIDATION_ERROR');
        expect(body.errors).toEqual([{ field: 'amountGross', code: 'AMOUNT_TOO_LARGE' }]);
        expect(await ownProfilesOf(variantId)).toEqual([]);
        expect(await linkedProfileIds(variantId)).toEqual([]);
      });

      it('the ceiling itself is accepted', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, 20);

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId),
          amountGross: '9999999999.99',
        });

        expect(res.status).toBe(200);
        const [profile] = await ownProfilesOf(variantId);
        expect(profile?.amountGross.toString()).toBe('9999999999.99');
      });

      it('a malformed amount is a 422 AMOUNT_INVALID_FORMAT only, never a 500', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, 20);

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId),
          amountGross: 'abc',
        });

        expect(res.status).toBe(422);
        const body = ProblemSchema.parse(await res.json());
        expect(body.code).toBe('VALIDATION_ERROR');
        expect(body.errors).toEqual([{ field: 'amountGross', code: 'AMOUNT_INVALID_FORMAT' }]);
        expect(await ownProfilesOf(variantId)).toEqual([]);
      });
    });

    it('501 variant ids is a 422', async () => {
      const fx = await seedOwner();
      const variantIds = Array.from({ length: 501 }, () => randomUUID());

      const res = await putQuickCost(fx, {
        target: { kind: 'VARIANTS', variantIds },
        amountGross: '10.00',
        vatRate: 20,
      });

      expect(res.status).toBe(422);
      expect(ProblemSchema.parse(await res.json()).code).toBe('VALIDATION_ERROR');
    });

    it('variants of two stores are a 422', async () => {
      const fx = await seedOwner();
      const otherStore = await createStore(fx.orgId);
      const here = await seedVariant(fx, 20);
      const there = await seedVariant({ orgId: fx.orgId, storeId: otherStore.id }, 20);

      const res = await putQuickCost(fx, {
        target: variantsTarget(here, there),
        amountGross: '10.00',
      });

      expect(res.status).toBe(422);
      expect(ProblemSchema.parse(await res.json()).code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');
      expect(await ownProfilesOf(here)).toEqual([]);
      expect(await ownProfilesOf(there)).toEqual([]);
    });

    it('duplicate variant ids count once', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);

      const res = await putQuickCost(fx, {
        target: variantsTarget(variantId, variantId),
        amountGross: '10.00',
      });

      expect(res.status).toBe(200);
      expect(SetResponseSchema.parse(await res.json()).changedVariantCount).toBe(1);
      expect(await ownProfilesOf(variantId)).toHaveLength(1);
    });

    describe('upper-case variant ids', () => {
      it('the same amount and VAT rate on an upper-case id changes nothing and keeps one own profile', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, 20);
        await createQuickCost(fx.orgId, fx.storeId, variantId, {
          amountGross: '60.00',
          vatRate: 20,
        });

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId.toUpperCase()),
          amountGross: '60.00',
          vatRate: 20,
        });

        expect(res.status).toBe(200);
        expect(SetResponseSchema.parse(await res.json()).changedVariantCount).toBe(0);
        const profiles = await ownProfilesOf(variantId);
        expect(profiles).toHaveLength(1);
        expect(profiles[0]?.versions).toHaveLength(1);
      });

      it('an upper-case id without a request VAT rate resolves the quick amount rate', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, null);
        await createQuickCost(fx.orgId, fx.storeId, variantId, {
          amountGross: '60.00',
          vatRate: 18,
        });

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId.toUpperCase()),
          amountGross: '70.00',
        });

        expect(res.status).toBe(200);
        expect(SetResponseSchema.parse(await res.json()).changedVariantCount).toBe(1);
        const profiles = await ownProfilesOf(variantId);
        expect(profiles).toHaveLength(1);
        expect(profiles[0]?.vatRate.toString()).toBe('18');
        expect(profiles[0]?.amountGross.toString()).toBe('70');
      });

      it('the lower- and upper-case spelling of one id count once', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, 20);
        await createQuickCost(fx.orgId, fx.storeId, variantId, {
          amountGross: '60.00',
          vatRate: 20,
        });

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId, variantId.toUpperCase()),
          amountGross: '65.00',
        });

        expect(res.status).toBe(200);
        expect(SetResponseSchema.parse(await res.json()).changedVariantCount).toBe(1);
        const profiles = await ownProfilesOf(variantId);
        expect(profiles).toHaveLength(1);
        expect(profiles[0]?.versions.map((v) => v.version)).toEqual([1, 2]);
      });
    });

    describe('purchase cost profiles', () => {
      it('an active SHARED COGS link is a 409 naming the profiles, distinct and sorted, and nothing is written', async () => {
        const fx = await seedOwner();
        const first = await seedVariant(fx, 20);
        const second = await seedVariant(fx, 20);
        const cogsA = await createCostProfile(fx.orgId, { storeId: fx.storeId });
        const cogsB = await createCostProfile(fx.orgId, { storeId: fx.storeId });
        await linkProfile(fx, first, cogsA.id);
        await linkProfile(fx, second, cogsA.id);
        await linkProfile(fx, second, cogsB.id);

        const res = await putQuickCost(fx, {
          target: variantsTarget(first, second),
          amountGross: '10.00',
        });

        expect(res.status).toBe(409);
        const body = ProblemSchema.parse(await res.json());
        expect(body.code).toBe('QUICK_COST_PURCHASE_PROFILE_CONFLICT');
        expect(body.meta?.profileIds).toEqual([cogsA.id, cogsB.id].sort());
        expect(await ownProfilesOf(first)).toEqual([]);
        expect(await ownProfilesOf(second)).toEqual([]);
        expect(await linkedProfileIds(first)).toEqual([cogsA.id]);
        expect(await linkedProfileIds(second)).toEqual([cogsA.id, cogsB.id].sort());
        expect(await prisma.costLinkRemoval.count()).toBe(0);
      });

      it('detachPurchaseProfiles removes the SHARED COGS link (logging its removal) and links the quick amount', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, 20);
        const cogs = await createCostProfile(fx.orgId, { storeId: fx.storeId });
        await linkProfile(fx, variantId, cogs.id);

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId),
          amountGross: '10.00',
          detachPurchaseProfiles: true,
        });

        expect(res.status).toBe(200);
        expect(SetResponseSchema.parse(await res.json()).changedVariantCount).toBe(1);
        const [profile] = await ownProfilesOf(variantId);
        expect(await linkedProfileIds(variantId)).toEqual([profile?.id]);
        expect(await removalProfileIds(variantId)).toEqual([cogs.id]);
      });

      it('an archived SHARED COGS link is deleted silently and the set succeeds', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, 20);
        const archived = await createCostProfile(fx.orgId, { storeId: fx.storeId });
        await linkProfile(fx, variantId, archived.id);
        await prisma.costProfile.update({
          where: { id: archived.id },
          data: { archivedAt: new Date() },
        });

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId),
          amountGross: '10.00',
        });

        expect(res.status).toBe(200);
        const [profile] = await ownProfilesOf(variantId);
        expect(await linkedProfileIds(variantId)).toEqual([profile?.id]);
        expect(await removalProfileIds(variantId)).toEqual([archived.id]);
      });

      it('never touches SHARED extra expense links', async () => {
        const fx = await seedOwner();
        const variantId = await seedVariant(fx, 20);
        const packaging = await createCostProfile(fx.orgId, {
          storeId: fx.storeId,
          type: CostProfileType.OTHER,
        });
        await linkProfile(fx, variantId, packaging.id);

        const res = await putQuickCost(fx, {
          target: variantsTarget(variantId),
          amountGross: '10.00',
          detachPurchaseProfiles: true,
        });

        expect(res.status).toBe(200);
        const [profile] = await ownProfilesOf(variantId);
        expect(await linkedProfileIds(variantId)).toEqual([packaging.id, profile?.id ?? ''].sort());
        expect(await removalProfileIds(variantId)).toEqual([]);
      });

      describe('conflict meta', () => {
        async function expectConflict(
          res: Response,
          expected: {
            profileIds: string[];
            conflictingVariantCount: number;
            targetVariantCount: number;
            allLinksSingleQuantity: boolean;
          },
        ): Promise<void> {
          expect(res.status).toBe(409);
          const body = ProblemSchema.parse(await res.json());
          expect(body.code).toBe('QUICK_COST_PURCHASE_PROFILE_CONFLICT');
          expect(body.meta?.profileIds).toEqual(expected.profileIds);
          expect(body.meta?.conflictingVariantCount).toBe(expected.conflictingVariantCount);
          expect(body.meta?.targetVariantCount).toBe(expected.targetVariantCount);
          expect(body.meta?.allLinksSingleQuantity).toBe(expected.allLinksSingleQuantity);
        }

        it('three targets, two of them on one profile: 1 profile id, 2 conflicting of 3 targets', async () => {
          const fx = await seedOwner();
          const first = await seedVariant(fx, 20);
          const second = await seedVariant(fx, 20);
          const third = await seedVariant(fx, 20);
          const cogs = await createCostProfile(fx.orgId, { storeId: fx.storeId });
          await linkProfile(fx, first, cogs.id);
          await linkProfile(fx, second, cogs.id);

          const res = await putQuickCost(fx, {
            target: variantsTarget(first, second, third),
            amountGross: '10.00',
          });

          await expectConflict(res, {
            profileIds: [cogs.id],
            conflictingVariantCount: 2,
            targetVariantCount: 3,
            allLinksSingleQuantity: true,
          });
        });

        it('three targets all on one profile: 3 conflicting of 3 targets', async () => {
          const fx = await seedOwner();
          const first = await seedVariant(fx, 20);
          const second = await seedVariant(fx, 20);
          const third = await seedVariant(fx, 20);
          const cogs = await createCostProfile(fx.orgId, { storeId: fx.storeId });
          await linkProfile(fx, first, cogs.id);
          await linkProfile(fx, second, cogs.id);
          await linkProfile(fx, third, cogs.id);

          const res = await putQuickCost(fx, {
            target: variantsTarget(first, second, third),
            amountGross: '10.00',
          });

          await expectConflict(res, {
            profileIds: [cogs.id],
            conflictingVariantCount: 3,
            targetVariantCount: 3,
            allLinksSingleQuantity: true,
          });
        });

        it('one target on two profiles: both profile ids, 1 conflicting of 1 target', async () => {
          const fx = await seedOwner();
          const variantId = await seedVariant(fx, 20);
          const cogsP = await createCostProfile(fx.orgId, { storeId: fx.storeId });
          const cogsQ = await createCostProfile(fx.orgId, { storeId: fx.storeId });
          await linkProfile(fx, variantId, cogsP.id);
          await linkProfile(fx, variantId, cogsQ.id);

          const res = await putQuickCost(fx, {
            target: variantsTarget(variantId),
            amountGross: '10.00',
          });

          await expectConflict(res, {
            profileIds: [cogsP.id, cogsQ.id].sort(),
            conflictingVariantCount: 1,
            targetVariantCount: 1,
            allLinksSingleQuantity: true,
          });
        });

        it('an archived link neither names its profile nor counts its target', async () => {
          const fx = await seedOwner();
          const active = await seedVariant(fx, 20);
          const onArchived = await seedVariant(fx, 20);
          const cogs = await createCostProfile(fx.orgId, { storeId: fx.storeId });
          const archived = await createCostProfile(fx.orgId, { storeId: fx.storeId });
          await linkProfile(fx, active, cogs.id);
          await linkProfile(fx, onArchived, archived.id);
          await prisma.costProfile.update({
            where: { id: archived.id },
            data: { archivedAt: new Date() },
          });

          const res = await putQuickCost(fx, {
            target: variantsTarget(active, onArchived),
            amountGross: '10.00',
          });

          await expectConflict(res, {
            profileIds: [cogs.id],
            conflictingVariantCount: 1,
            targetVariantCount: 2,
            allLinksSingleQuantity: true,
          });
        });

        it('a PRODUCT target counts every variant of the product as a target', async () => {
          const fx = await seedOwner();
          const product = await createProduct(fx.orgId, fx.storeId);
          const linked = await seedVariant(fx, 20, product.id);
          await seedVariant(fx, 20, product.id);
          await seedVariant(fx, 20, product.id);
          const cogs = await createCostProfile(fx.orgId, { storeId: fx.storeId });
          await linkProfile(fx, linked, cogs.id);

          const res = await putQuickCost(fx, {
            target: { kind: 'PRODUCT', productId: product.id },
            amountGross: '10.00',
          });

          await expectConflict(res, {
            profileIds: [cogs.id],
            conflictingVariantCount: 1,
            targetVariantCount: 3,
            allLinksSingleQuantity: true,
          });
        });

        it('one target linked with quantity 10: allLinksSingleQuantity is false', async () => {
          const fx = await seedOwner();
          const variantId = await seedVariant(fx, 20);
          const cogs = await createCostProfile(fx.orgId, { storeId: fx.storeId });
          await linkProfile(fx, variantId, cogs.id, 10);

          const res = await putQuickCost(fx, {
            target: variantsTarget(variantId),
            amountGross: '10.00',
          });

          await expectConflict(res, {
            profileIds: [cogs.id],
            conflictingVariantCount: 1,
            targetVariantCount: 1,
            allLinksSingleQuantity: false,
          });
        });

        it('a PRODUCT target with one link of quantity 10 among links of 1: allLinksSingleQuantity is false', async () => {
          const fx = await seedOwner();
          const product = await createProduct(fx.orgId, fx.storeId);
          const single = await seedVariant(fx, 20, product.id);
          const pack = await seedVariant(fx, 20, product.id);
          const otherSingle = await seedVariant(fx, 20, product.id);
          const cogs = await createCostProfile(fx.orgId, { storeId: fx.storeId });
          await linkProfile(fx, single, cogs.id);
          await linkProfile(fx, pack, cogs.id, 10);
          await linkProfile(fx, otherSingle, cogs.id);

          const res = await putQuickCost(fx, {
            target: { kind: 'PRODUCT', productId: product.id },
            amountGross: '10.00',
          });

          await expectConflict(res, {
            profileIds: [cogs.id],
            conflictingVariantCount: 3,
            targetVariantCount: 3,
            allLinksSingleQuantity: false,
          });
        });

        it('a link of quantity 10 outside the conflict does not count: an archived profile, a variant that is not a target', async () => {
          const fx = await seedOwner();
          const target = await seedVariant(fx, 20);
          const notATarget = await seedVariant(fx, 20);
          const cogs = await createCostProfile(fx.orgId, { storeId: fx.storeId });
          const archived = await createCostProfile(fx.orgId, { storeId: fx.storeId });
          await linkProfile(fx, target, cogs.id);
          await linkProfile(fx, target, archived.id, 10);
          await linkProfile(fx, notATarget, cogs.id, 10);
          await prisma.costProfile.update({
            where: { id: archived.id },
            data: { archivedAt: new Date() },
          });

          const res = await putQuickCost(fx, {
            target: variantsTarget(target),
            amountGross: '10.00',
          });

          await expectConflict(res, {
            profileIds: [cogs.id],
            conflictingVariantCount: 1,
            targetVariantCount: 1,
            allLinksSingleQuantity: true,
          });
        });
      });
    });

    it('archive, then quick set, then restore: only the quick amount is in force', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);
      const cogs = await createCostProfile(fx.orgId, { storeId: fx.storeId });
      await linkProfile(fx, variantId, cogs.id);
      const headers = { Authorization: bearer(fx.token) };

      const archived = await app.request(
        `/v1/organizations/${fx.orgId}/cost-profiles/${cogs.id}/archive`,
        { method: 'POST', headers },
      );
      expect(archived.status).toBe(200);

      const set = await putQuickCost(fx, {
        target: variantsTarget(variantId),
        amountGross: '10.00',
      });
      expect(set.status).toBe(200);

      const restored = await app.request(
        `/v1/organizations/${fx.orgId}/cost-profiles/${cogs.id}/restore`,
        { method: 'POST', headers },
      );
      expect(restored.status).toBe(200);

      const [profile] = await ownProfilesOf(variantId);
      expect(await linkedProfileIds(variantId)).toEqual([profile?.id]);
      const restoredProfile = await prisma.costProfile.findUnique({ where: { id: cogs.id } });
      expect(restoredProfile?.archivedAt).toBeNull();
    });
  });

  // --- Clear -----------------------------------------------------------------

  describe('POST /v1/organizations/:orgId/quick-costs/clear', () => {
    it('removes the quick amount link and logs its removal; the profile and versions stay', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);
      const own = await createQuickCost(fx.orgId, fx.storeId, variantId);
      const orderId = await seedOpenOrder(fx, variantId);

      const res = await clearQuickCost(fx, { target: variantsTarget(variantId) });

      expect(res.status).toBe(200);
      expect(ClearResponseSchema.parse(await res.json())).toEqual({ clearedVariantCount: 1 });
      expect(await linkedProfileIds(variantId)).toEqual([]);
      expect(await removalProfileIds(variantId)).toEqual([own.id]);
      const profiles = await ownProfilesOf(variantId);
      expect(profiles.map((p) => p.id)).toEqual([own.id]);
      expect(profiles[0]?.versions).toHaveLength(1);
      const queued = await prisma.profitRecomputeRequest.findUnique({ where: { orderId } });
      expect(queued?.reason).toBe(ProfitRecomputeReason.COST_CHANGED);
    });

    it('a second clear clears nothing', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);
      await createQuickCost(fx.orgId, fx.storeId, variantId);

      expect((await clearQuickCost(fx, { target: variantsTarget(variantId) })).status).toBe(200);
      const res = await clearQuickCost(fx, { target: variantsTarget(variantId) });

      expect(res.status).toBe(200);
      expect(ClearResponseSchema.parse(await res.json())).toEqual({ clearedVariantCount: 0 });
    });

    it('a set after a clear reuses the same own profile row', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);
      const own = await createQuickCost(fx.orgId, fx.storeId, variantId, {
        amountGross: '60.00',
        vatRate: 20,
      });
      expect((await clearQuickCost(fx, { target: variantsTarget(variantId) })).status).toBe(200);

      const res = await putQuickCost(fx, {
        target: variantsTarget(variantId),
        amountGross: '60.00',
      });

      expect(res.status).toBe(200);
      expect(SetResponseSchema.parse(await res.json()).changedVariantCount).toBe(1);
      const profiles = await ownProfilesOf(variantId);
      expect(profiles.map((p) => p.id)).toEqual([own.id]);
      expect(profiles[0]?.versions).toHaveLength(1);
      expect(await linkedProfileIds(variantId)).toEqual([own.id]);
    });

    it('leaves SHARED profile links alone', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);
      await createQuickCost(fx.orgId, fx.storeId, variantId);
      const packaging = await createCostProfile(fx.orgId, {
        storeId: fx.storeId,
        type: CostProfileType.OTHER,
      });
      await linkProfile(fx, variantId, packaging.id);

      const res = await clearQuickCost(fx, { target: variantsTarget(variantId) });

      expect(res.status).toBe(200);
      expect(await linkedProfileIds(variantId)).toEqual([packaging.id]);
    });
  });

  // --- Convert ---------------------------------------------------------------

  describe('POST /v1/organizations/:orgId/quick-costs/convert', () => {
    const PROFILE_NAME = 'Flag 100x150';

    /** A variant with a quick amount of two versions (150.00, then 175.50 at 20%). */
    async function seedTwoVersionQuickAmount(fx: Fixture): Promise<string> {
      const variantId = await seedVariant(fx, 20);
      for (const amountGross of ['150.00', '175.50']) {
        const res = await putQuickCost(fx, { target: variantsTarget(variantId), amountGross });
        expect(res.status).toBe(200);
      }
      return variantId;
    }

    async function convertedProfileId(fx: Fixture, variantId: string): Promise<string> {
      const res = await convertQuickCost(fx, { variantId, name: PROFILE_NAME });
      expect(res.status).toBe(200);
      return WireProfileSchema.parse(await res.json()).id;
    }

    it('converts in place: SHARED with the name and no owner, same link, no removal, one new version, COST_CHANGED queued', async () => {
      const fx = await seedOwner();
      const variantId = await seedTwoVersionQuickAmount(fx);
      const orderId = await seedOpenOrder(fx, variantId);
      await prisma.profitRecomputeRequest.deleteMany();
      const [own] = await ownProfilesOf(variantId);
      const linkBefore = await prisma.productVariantCostProfile.findFirstOrThrow({
        where: { productVariantId: variantId },
      });

      const res = await convertQuickCost(fx, { variantId, name: `  ${PROFILE_NAME}  ` });

      expect(res.status).toBe(200);
      const body = WireProfileSchema.parse(await res.json());
      expect(body).toEqual({
        id: own?.id,
        storeId: fx.storeId,
        name: PROFILE_NAME,
        type: CostProfileType.COGS,
        amountGross: '175.5',
        vatRate: 20,
      });

      const profile = await prisma.costProfile.findUniqueOrThrow({
        where: { id: body.id },
        include: { versions: { orderBy: { version: 'asc' } } },
      });
      expect(profile).toMatchObject({
        scope: CostProfileScope.SHARED,
        name: PROFILE_NAME,
        ownerVariantId: null,
        updatedBy: fx.userId,
      });
      expect(profile.amountGross.toString()).toBe('175.5');
      expect(profile.versions.map((v) => v.version)).toEqual([1, 2, 3]);
      expect(profile.versions[2]).toMatchObject({
        name: PROFILE_NAME,
        type: CostProfileType.COGS,
        changedFields: ['name', 'scope'],
        changedBy: fx.userId,
      });
      expect(profile.versions[2]?.amountGross.toString()).toBe('175.5');
      expect(profile.versions[2]?.vatRate.toString()).toBe('20');

      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variantId },
      });
      expect(links.map((link) => link.id)).toEqual([linkBefore.id]);
      expect(links[0]?.profileId).toBe(body.id);
      expect(links[0]?.attachedAt.toISOString()).toBe(linkBefore.attachedAt.toISOString());
      expect(await removalProfileIds(variantId)).toEqual([]);
      expect(await ownProfilesOf(variantId)).toEqual([]);

      const queued = await prisma.profitRecomputeRequest.findUnique({ where: { orderId } });
      expect(queued?.reason).toBe(ProfitRecomputeReason.COST_CHANGED);
    });

    it('the converted profile is listed, readable by id, and its versions carry null names for the quick-amount versions and the name on the last', async () => {
      const fx = await seedOwner();
      const variantId = await seedTwoVersionQuickAmount(fx);
      const profileId = await convertedProfileId(fx, variantId);

      const list = await getJson(fx, `cost-profiles?storeId=${fx.storeId}`);
      expect(list.status).toBe(200);
      const listed = ProfileListSchema.parse(await list.json()).data;
      expect(listed.map((p) => [p.id, p.name])).toEqual([[profileId, PROFILE_NAME]]);

      const byId = await getJson(fx, `cost-profiles/${profileId}`);
      expect(byId.status).toBe(200);
      expect(WireProfileSchema.parse(await byId.json()).name).toBe(PROFILE_NAME);

      const versions = await getJson(fx, `cost-profiles/${profileId}/versions`);
      expect(versions.status).toBe(200);
      const rows = [...VersionListSchema.parse(await versions.json()).data].sort(
        (a, b) => a.version - b.version,
      );
      expect(rows.map((v) => [v.version, v.name])).toEqual([
        [1, null],
        [2, null],
        [3, PROFILE_NAME],
      ]);
      expect(rows[2]?.changedFields).toEqual(['name', 'scope']);
    });

    it('a quick amount, its update and its conversion to a profile write PER_UNIT versions', async () => {
      const fx = await seedOwner();
      const variantId = await seedTwoVersionQuickAmount(fx);

      const res = await convertQuickCost(fx, { variantId, name: PROFILE_NAME });

      expect(res.status).toBe(200);
      const body = ProfileBasisSchema.parse(await res.json());
      expect(body.chargeBasis).toBe(CostChargeBasis.PER_UNIT);
      const profile = await prisma.costProfile.findUniqueOrThrow({
        where: { id: body.id },
        include: { versions: { orderBy: { version: 'asc' } } },
      });
      expect(profile.chargeBasis).toBe(CostChargeBasis.PER_UNIT);
      expect(profile.versions.map((v) => [v.version, v.chargeBasis])).toEqual([
        [1, CostChargeBasis.PER_UNIT],
        [2, CostChargeBasis.PER_UNIT],
        [3, CostChargeBasis.PER_UNIT],
      ]);
    });

    it("the variant's profile list shows it as a profile and quickAmount null", async () => {
      const fx = await seedOwner();
      const variantId = await seedTwoVersionQuickAmount(fx);
      const profileId = await convertedProfileId(fx, variantId);

      const res = await getJson(fx, `variants/${variantId}/cost-profiles`);

      expect(res.status).toBe(200);
      const body = VariantProfilesSchema.parse(await res.json());
      expect(body.data.map((p) => [p.id, p.name])).toEqual([[profileId, PROFILE_NAME]]);
      expect(body.quickAmount).toBeNull();
    });

    it('after a convert, a new quick amount without a request rate keeps the rate of the converted one', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 10);
      await createQuickCost(fx.orgId, fx.storeId, variantId, {
        amountGross: '120.00',
        vatRate: 20,
      });
      await convertedProfileId(fx, variantId);

      const readRes = await getJson(fx, `variants/${variantId}/cost-profiles`);
      expect(readRes.status).toBe(200);
      expect(await readRes.json()).toMatchObject({ defaultQuickVatRate: 20 });

      const res = await putQuickCost(fx, {
        target: variantsTarget(variantId),
        amountGross: '130.00',
        detachPurchaseProfiles: true,
      });

      expect(res.status).toBe(200);
      const [fresh] = await ownProfilesOf(variantId);
      expect(fresh?.vatRate.toString()).toBe('20');
    });

    it('a purchase profile that never was a quick amount does not lend its rate', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 1);
      const profile = await createCostProfile(fx.orgId, { storeId: fx.storeId });
      await linkProfile(fx, variantId, profile.id);

      const readRes = await getJson(fx, `variants/${variantId}/cost-profiles`);
      expect(await readRes.json()).toMatchObject({ defaultQuickVatRate: 1 });
    });

    it('a later quick amount on that variant is refused with 409 QUICK_COST_PURCHASE_PROFILE_CONFLICT and, with detachPurchaseProfiles, creates a new own profile', async () => {
      const fx = await seedOwner();
      const variantId = await seedTwoVersionQuickAmount(fx);
      const profileId = await convertedProfileId(fx, variantId);

      const refused = await putQuickCost(fx, {
        target: variantsTarget(variantId),
        amountGross: '20.00',
      });
      expect(refused.status).toBe(409);
      const problem = ProblemSchema.parse(await refused.json());
      expect(problem.code).toBe('QUICK_COST_PURCHASE_PROFILE_CONFLICT');
      expect(problem.meta?.profileIds).toEqual([profileId]);

      const detached = await putQuickCost(fx, {
        target: variantsTarget(variantId),
        amountGross: '20.00',
        detachPurchaseProfiles: true,
      });
      expect(detached.status).toBe(200);

      // The converted profile no longer has an owner, so it is read by id next to the
      // variant's new own profile.
      const profiles = await prisma.costProfile.findMany({
        where: { OR: [{ id: profileId }, { ownerVariantId: variantId }] },
      });
      expect(profiles).toHaveLength(2);
      const converted = profiles.find((p) => p.id === profileId);
      const fresh = profiles.find((p) => p.id !== profileId);
      expect(converted).toMatchObject({
        scope: CostProfileScope.SHARED,
        name: PROFILE_NAME,
        ownerVariantId: null,
      });
      expect(fresh).toMatchObject({
        scope: CostProfileScope.LISTING_OWN,
        name: null,
        ownerVariantId: variantId,
      });
      expect(fresh?.amountGross.toString()).toBe('20');
      expect(await linkedProfileIds(variantId)).toEqual([fresh?.id]);
      expect(await removalProfileIds(variantId)).toEqual([profileId]);
    });

    it('a name already used in the store is a 409 COST_PROFILE_NAME_TAKEN and the own profile is untouched', async () => {
      const fx = await seedOwner();
      const variantId = await seedTwoVersionQuickAmount(fx);
      await createCostProfile(fx.orgId, { storeId: fx.storeId, name: PROFILE_NAME });

      const res = await convertQuickCost(fx, { variantId, name: PROFILE_NAME });

      expect(res.status).toBe(409);
      expect(ProblemSchema.parse(await res.json()).code).toBe('COST_PROFILE_NAME_TAKEN');
      const [own] = await ownProfilesOf(variantId);
      expect(own).toMatchObject({ scope: CostProfileScope.LISTING_OWN, name: null });
      expect(own?.versions.map((v) => v.version)).toEqual([1, 2]);
      expect(await linkedProfileIds(variantId)).toEqual([own?.id]);
    });

    it('a variant without a quick amount is a 404 QUICK_COST_NOT_FOUND', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);

      const res = await convertQuickCost(fx, { variantId, name: PROFILE_NAME });

      expect(res.status).toBe(404);
      expect(ProblemSchema.parse(await res.json()).code).toBe('QUICK_COST_NOT_FOUND');
      expect(await prisma.costProfile.count({ where: { organizationId: fx.orgId } })).toBe(0);
    });

    it('a variant whose quick amount was cleared is a 404 too', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariant(fx, 20);
      expect(
        (await putQuickCost(fx, { target: variantsTarget(variantId), amountGross: '30.00' }))
          .status,
      ).toBe(200);
      expect((await clearQuickCost(fx, { target: variantsTarget(variantId) })).status).toBe(200);

      const res = await convertQuickCost(fx, { variantId, name: PROFILE_NAME });

      expect(res.status).toBe(404);
      expect(ProblemSchema.parse(await res.json()).code).toBe('QUICK_COST_NOT_FOUND');
      const [own] = await ownProfilesOf(variantId);
      expect(own).toMatchObject({ scope: CostProfileScope.LISTING_OWN, name: null });
    });

    it('a name of spaces is a 422 NAME_REQUIRED', async () => {
      const fx = await seedOwner();
      const variantId = await seedTwoVersionQuickAmount(fx);

      const res = await convertQuickCost(fx, { variantId, name: '   ' });

      expect(res.status).toBe(422);
      const problem = ProblemSchema.parse(await res.json());
      expect(problem.code).toBe('VALIDATION_ERROR');
      expect(problem.errors).toEqual([{ field: 'name', code: 'NAME_REQUIRED' }]);
    });

    it('a name one character over the limit is a 422 NAME_TOO_LONG', async () => {
      const fx = await seedOwner();
      const variantId = await seedTwoVersionQuickAmount(fx);

      const res = await convertQuickCost(fx, {
        variantId,
        name: 'x'.repeat(COST_PROFILE_NAME_MAX_LENGTH + 1),
      });

      expect(res.status).toBe(422);
      const problem = ProblemSchema.parse(await res.json());
      expect(problem.code).toBe('VALIDATION_ERROR');
      expect(problem.errors).toEqual([{ field: 'name', code: 'NAME_TOO_LONG' }]);
    });

    it('a VIEWER is a 403', async () => {
      const owner = await seedOwner();
      const variantId = await seedTwoVersionQuickAmount(owner);
      const viewer = await createAuthenticatedTestUser();
      await createMembership(owner.orgId, viewer.id, 'VIEWER');

      const res = await convertQuickCost(
        { ...owner, token: viewer.accessToken, userId: viewer.id },
        { variantId, name: PROFILE_NAME },
      );

      expect(res.status).toBe(403);
      const [own] = await ownProfilesOf(variantId);
      expect(own?.scope).toBe(CostProfileScope.LISTING_OWN);
    });
  });
});
