import { randomUUID } from 'node:crypto';

import { z } from '@hono/zod-openapi';
import { Decimal } from 'decimal.js';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import { CostChargeBasis, CostProfileType } from '@pazarsync/db/enums';

import { createApp } from '../../../src/app';
import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  createCostProfile,
  createMembership,
  createOrganization,
  createQuickCost,
  createStore,
} from '../../helpers/factories';

const VariantCostProfilesBodySchema = z.object({
  data: z.array(z.object({ id: z.string(), linkQuantity: z.number() })),
  quickAmount: z.object({ amountGross: z.string(), vatRate: z.number() }).nullable(),
  currentCostTry: z.string().nullable(),
  perOrderCostTry: z.string().nullable(),
  defaultQuickVatRate: z.number().nullable(),
});

const VariantProfileBasesSchema = z.object({
  data: z.array(z.object({ id: z.string(), chargeBasis: z.string() })),
});

const ProductsListBodySchema = z.object({
  data: z.array(
    z.object({
      variants: z.array(
        z.object({
          id: z.string(),
          currentCostTry: z.string().nullable(),
          perOrderCostTry: z.string().nullable(),
        }),
      ),
    }),
  ),
});

describe('GET /v1/organizations/:orgId/variants/:variantId/cost-profiles', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  // ─── Seed helpers ───────────────────────────────────────────────────────────

  async function seedProfile(orgId: string, storeId: string, name?: string) {
    return prisma.costProfile.create({
      data: {
        organizationId: orgId,
        storeId,
        name: name ?? `Profile-${randomUUID().slice(0, 8)}`,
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
    const res = await app.request(
      `/v1/organizations/${org.id}/variants/${randomUUID()}/cost-profiles`,
    );
    expect(res.status).toBe(401);
  });

  it('returns 403 when not a member', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const res = await app.request(
      `/v1/organizations/${org.id}/variants/${randomUUID()}/cost-profiles`,
      { headers: { Authorization: bearer(user.accessToken) } },
    );
    expect(res.status).toBe(403);
  });

  it('returns 200 with an empty list when no profiles are attached', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);
    const variant = await seedVariant(org.id, store.id);

    const res = await app.request(
      `/v1/organizations/${org.id}/variants/${variant.id}/cost-profiles`,
      { headers: { Authorization: bearer(user.accessToken) } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[] };
    expect(body.data).toEqual([]);
  });

  it('each listed profile carries its link quantity', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);
    const variant = await seedVariant(org.id, store.id);
    const otherVariant = await seedVariant(org.id, store.id);
    const flag = await createCostProfile(org.id, { storeId: store.id, name: 'Flag' });
    const packaging = await createCostProfile(org.id, {
      storeId: store.id,
      name: 'Packaging',
      type: CostProfileType.OTHER,
    });
    await prisma.productVariantCostProfile.createMany({
      data: [
        {
          profileId: flag.id,
          productVariantId: variant.id,
          organizationId: org.id,
          quantity: 10,
        },
        { profileId: packaging.id, productVariantId: variant.id, organizationId: org.id },
        // The quantity belongs to the link: another variant's 25 never shows here.
        {
          profileId: flag.id,
          productVariantId: otherVariant.id,
          organizationId: org.id,
          quantity: 25,
        },
      ],
    });

    const res = await app.request(
      `/v1/organizations/${org.id}/variants/${variant.id}/cost-profiles`,
      { headers: { Authorization: bearer(user.accessToken) } },
    );

    expect(res.status).toBe(200);
    const body = VariantCostProfilesBodySchema.parse(await res.json());
    expect(body.data).toEqual([
      { id: flag.id, linkQuantity: 10 },
      { id: packaging.id, linkQuantity: 1 },
    ]);
  });

  it('each listed profile carries its charge basis', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);
    const variant = await seedVariant(org.id, store.id);
    const bag = await createCostProfile(org.id, {
      storeId: store.id,
      name: 'Bag',
      type: CostProfileType.OTHER,
      chargeBasis: CostChargeBasis.PER_ORDER,
    });
    const card = await createCostProfile(org.id, {
      storeId: store.id,
      name: 'Card',
      type: CostProfileType.OTHER,
    });
    const flag = await createCostProfile(org.id, { storeId: store.id, name: 'Flag' });
    await prisma.productVariantCostProfile.createMany({
      data: [bag, card, flag].map((profile) => ({
        profileId: profile.id,
        productVariantId: variant.id,
        organizationId: org.id,
      })),
    });

    const res = await app.request(
      `/v1/organizations/${org.id}/variants/${variant.id}/cost-profiles`,
      { headers: { Authorization: bearer(user.accessToken) } },
    );

    expect(res.status).toBe(200);
    expect(VariantProfileBasesSchema.parse(await res.json()).data).toEqual([
      { id: bag.id, chargeBasis: CostChargeBasis.PER_ORDER },
      { id: card.id, chargeBasis: CostChargeBasis.PER_UNIT },
      { id: flag.id, chargeBasis: CostChargeBasis.PER_UNIT },
    ]);
  });

  it('the list is ordered by name and does not reorder after a quantity edit', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);
    const variant = await seedVariant(org.id, store.id);
    const headers = { Authorization: bearer(user.accessToken) };
    const url = `/v1/organizations/${org.id}/variants/${variant.id}/cost-profiles`;

    // Created and attached in an order that is neither the name order nor its reverse.
    const beta = await seedProfile(org.id, store.id, 'Profile Beta');
    const gamma = await seedProfile(org.id, store.id, 'Profile Gamma');
    const alpha = await seedProfile(org.id, store.id, 'Profile Alpha');
    for (const profile of [beta, gamma, alpha]) {
      await prisma.productVariantCostProfile.create({
        data: { profileId: profile.id, productVariantId: variant.id, organizationId: org.id },
      });
    }

    const readList = async () => {
      const res = await app.request(url, { headers });
      expect(res.status).toBe(200);
      return VariantCostProfilesBodySchema.parse(await res.json()).data;
    };

    expect(await readList()).toEqual([
      { id: alpha.id, linkQuantity: 1 },
      { id: beta.id, linkQuantity: 1 },
      { id: gamma.id, linkQuantity: 1 },
    ]);

    // An edit moves the link's attached_at; the row stays where it was.
    const edit = await app.request(`${url}/${beta.id}`, {
      method: 'PATCH',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ quantity: 10 }),
    });
    expect(edit.status).toBe(200);

    expect(await readList()).toEqual([
      { id: alpha.id, linkQuantity: 1 },
      { id: beta.id, linkQuantity: 10 },
      { id: gamma.id, linkQuantity: 1 },
    ]);
  });

  it('returns the quick amount apart from data, and null after a clear', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);
    const variant = await seedVariant(org.id, store.id);
    const own = await createQuickCost(org.id, store.id, variant.id, {
      amountGross: '80.00',
      vatRate: 20,
    });
    // An extra expense: the purchase-source trigger refuses a SHARED COGS link next to an own one.
    const packaging = await createCostProfile(org.id, {
      storeId: store.id,
      type: CostProfileType.OTHER,
    });
    await prisma.productVariantCostProfile.create({
      data: { profileId: packaging.id, productVariantId: variant.id, organizationId: org.id },
    });

    const url = `/v1/organizations/${org.id}/variants/${variant.id}/cost-profiles`;
    const headers = { Authorization: bearer(user.accessToken) };

    const before = await app.request(url, { headers });
    expect(before.status).toBe(200);
    const beforeBody = VariantCostProfilesBodySchema.parse(await before.json());
    expect(beforeBody.data.map((profile) => profile.id)).toEqual([packaging.id]);
    expect(beforeBody.data.map((profile) => profile.id)).not.toContain(own.id);
    expect(beforeBody.quickAmount).toEqual({ amountGross: '80.00', vatRate: 20 });

    const clear = await app.request(`/v1/organizations/${org.id}/quick-costs/clear`, {
      method: 'POST',
      headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ target: { kind: 'VARIANTS', variantIds: [variant.id] } }),
    });
    expect(clear.status).toBe(200);

    const after = await app.request(url, { headers });
    expect(after.status).toBe(200);
    const afterBody = VariantCostProfilesBodySchema.parse(await after.json());
    expect(afterBody.data.map((profile) => profile.id)).toEqual([packaging.id]);
    expect(afterBody.quickAmount).toBeNull();
  });

  // The popover totals and the VAT rate a quick set without vatRate applies: all are read
  // from the backend, never computed on the web.
  describe('currentCostTry, perOrderCostTry and defaultQuickVatRate', () => {
    interface Fixture {
      readonly token: string;
      readonly orgId: string;
      readonly storeId: string;
    }

    async function seedOwner(): Promise<Fixture> {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      return { token: user.accessToken, orgId: org.id, storeId: store.id };
    }

    /** A variant of a new product with the given marketplace sale VAT rate. */
    async function seedVariantWithVat(fx: Fixture, vatRate: number | null): Promise<string> {
      const variant = await seedVariant(fx.orgId, fx.storeId);
      await prisma.productVariant.update({ where: { id: variant.id }, data: { vatRate } });
      return variant.id;
    }

    async function readVariant(
      fx: Fixture,
      variantId: string,
    ): Promise<z.infer<typeof VariantCostProfilesBodySchema>> {
      const res = await app.request(
        `/v1/organizations/${fx.orgId}/variants/${variantId}/cost-profiles`,
        { headers: { Authorization: bearer(fx.token) } },
      );
      expect(res.status).toBe(200);
      return VariantCostProfilesBodySchema.parse(await res.json());
    }

    async function listTotals(
      fx: Fixture,
      variantId: string,
    ): Promise<{ currentCostTry: string | null; perOrderCostTry: string | null }> {
      const res = await app.request(`/v1/organizations/${fx.orgId}/stores/${fx.storeId}/products`, {
        headers: { Authorization: bearer(fx.token) },
      });
      expect(res.status).toBe(200);
      const body = ProductsListBodySchema.parse(await res.json());
      const variant = body.data
        .flatMap((product) => product.variants)
        .find((row) => row.id === variantId);
      if (variant === undefined) throw new Error(`variant ${variantId} missing from the list`);
      return { currentCostTry: variant.currentCostTry, perOrderCostTry: variant.perOrderCostTry };
    }

    async function sendQuickCost(
      fx: Fixture,
      path: 'quick-costs' | 'quick-costs/clear',
      body: unknown,
    ): Promise<void> {
      const res = await app.request(`/v1/organizations/${fx.orgId}/${path}`, {
        method: path === 'quick-costs' ? 'PUT' : 'POST',
        headers: { Authorization: bearer(fx.token), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      expect(res.status).toBe(200);
    }

    it('a variant without any cost link has two null totals', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariantWithVat(fx, 20);

      const body = await readVariant(fx, variantId);

      expect(body.currentCostTry).toBeNull();
      expect(body.perOrderCostTry).toBeNull();
    });

    it('a quick amount plus a SHARED extra expense profile reads the products list currentCostTry', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariantWithVat(fx, 20);
      await createQuickCost(fx.orgId, fx.storeId, variantId, { amountGross: '80.00', vatRate: 20 });
      const packaging = await createCostProfile(fx.orgId, {
        storeId: fx.storeId,
        type: CostProfileType.OTHER,
        amountGross: '12.30',
      });
      await prisma.productVariantCostProfile.create({
        data: { profileId: packaging.id, productVariantId: variantId, organizationId: fx.orgId },
      });

      const body = await readVariant(fx, variantId);
      const listed = (await listTotals(fx, variantId)).currentCostTry;

      expect(listed).not.toBeNull();
      expect(body.currentCostTry).toBe(listed);
    });

    it('currentCostTry is the amount times the quantity, extra expenses once', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariantWithVat(fx, 20);
      const flag = await createCostProfile(fx.orgId, { storeId: fx.storeId, amountGross: '4.50' });
      const packaging = await createCostProfile(fx.orgId, {
        storeId: fx.storeId,
        type: CostProfileType.OTHER,
        amountGross: '12.30',
      });
      await prisma.productVariantCostProfile.createMany({
        data: [
          {
            profileId: flag.id,
            productVariantId: variantId,
            organizationId: fx.orgId,
            quantity: 10,
          },
          { profileId: packaging.id, productVariantId: variantId, organizationId: fx.orgId },
        ],
      });

      const body = await readVariant(fx, variantId);

      // 4.50 x 10 + 12.30
      expect(body.currentCostTry).toBe('57.30');
      expect((await listTotals(fx, variantId)).currentCostTry).toBe('57.30');
    });

    it('the products list and the variant read return the same two totals', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariantWithVat(fx, 20);
      await createQuickCost(fx.orgId, fx.storeId, variantId, {
        amountGross: '150.00',
        vatRate: 20,
      });
      const card = await createCostProfile(fx.orgId, {
        storeId: fx.storeId,
        type: CostProfileType.OTHER,
        amountGross: '1.00',
      });
      const bag = await createCostProfile(fx.orgId, {
        storeId: fx.storeId,
        type: CostProfileType.OTHER,
        chargeBasis: CostChargeBasis.PER_ORDER,
        amountGross: '4.00',
      });
      await prisma.productVariantCostProfile.createMany({
        data: [card, bag].map((profile) => ({
          profileId: profile.id,
          productVariantId: variantId,
          organizationId: fx.orgId,
        })),
      });

      const body = await readVariant(fx, variantId);

      const totals = { currentCostTry: '151.00', perOrderCostTry: '4.00' };
      expect(body).toMatchObject(totals);
      expect(await listTotals(fx, variantId)).toEqual(totals);
    });

    it('defaultQuickVatRate is the own profile rate while the quick amount exists', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariantWithVat(fx, 20);
      await createQuickCost(fx.orgId, fx.storeId, variantId, { amountGross: '80.00', vatRate: 10 });

      const body = await readVariant(fx, variantId);

      expect(body.quickAmount).toEqual({ amountGross: '80.00', vatRate: 10 });
      expect(body.defaultQuickVatRate).toBe(10);
    });

    it('defaultQuickVatRate stays the own profile rate after a clear, while quickAmount is null', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariantWithVat(fx, 20);
      await createQuickCost(fx.orgId, fx.storeId, variantId, { amountGross: '80.00', vatRate: 10 });
      await sendQuickCost(fx, 'quick-costs/clear', {
        target: { kind: 'VARIANTS', variantIds: [variantId] },
      });

      const body = await readVariant(fx, variantId);

      expect(body.quickAmount).toBeNull();
      expect(body.defaultQuickVatRate).toBe(10);
    });

    it('defaultQuickVatRate is the sale VAT rate when the variant has no own profile', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariantWithVat(fx, 18);

      const body = await readVariant(fx, variantId);

      expect(body.defaultQuickVatRate).toBe(18);
    });

    it('defaultQuickVatRate is null without an own profile and without a sale VAT rate', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariantWithVat(fx, null);

      const body = await readVariant(fx, variantId);

      expect(body.defaultQuickVatRate).toBeNull();
    });

    it('a set without vatRate after a clear saves the rate defaultQuickVatRate showed', async () => {
      const fx = await seedOwner();
      const variantId = await seedVariantWithVat(fx, 20);
      const target = { kind: 'VARIANTS', variantIds: [variantId] };
      await sendQuickCost(fx, 'quick-costs', { target, amountGross: '50.00', vatRate: 10 });
      await sendQuickCost(fx, 'quick-costs/clear', { target });

      const shown = (await readVariant(fx, variantId)).defaultQuickVatRate;
      expect(shown).toBe(10);

      // A different amount, so the set appends a version and writes the profile row.
      await sendQuickCost(fx, 'quick-costs', { target, amountGross: '60.00' });

      const ownProfiles = await prisma.costProfile.findMany({
        where: { organizationId: fx.orgId, ownerVariantId: variantId },
        select: { amountGross: true, vatRate: true },
      });
      expect(ownProfiles).toHaveLength(1);
      const [own] = ownProfiles;
      expect(own?.amountGross.toString()).toBe('60');
      expect(own?.vatRate.toNumber()).toBe(shown);
    });
  });

  it('returns 422 when variant does not belong to the org', async () => {
    const user = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, user.id);
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);
    const variantB = await seedVariant(orgB.id, storeB.id);

    const res = await app.request(
      `/v1/organizations/${orgA.id}/variants/${variantB.id}/cost-profiles`,
      { headers: { Authorization: bearer(user.accessToken) } },
    );
    expect(res.status).toBe(422);
    const err = (await res.json()) as { code: string };
    expect(err.code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');
  });
});
