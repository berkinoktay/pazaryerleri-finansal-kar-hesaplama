/**
 * Multi-tenancy isolation tests for the quick-cost routes (cost entry redesign, slice 1,
 * plan D11).
 *
 * A caller acts only on variants of its own organization, in a store it may access. A
 * variant of another organization or of an ungranted store is answered like a missing
 * one (422 COST_PROFILE_VARIANT_ORG_MISMATCH), a product of another organization like a
 * missing one (404), and neither write touches the other tenant's rows.
 */

import { z } from '@hono/zod-openapi';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import { CostProfileScope } from '@pazarsync/db/enums';

import { createApp } from '../../../src/app';
import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  createCostProfile,
  createMemberStoreAccess,
  createMembership,
  createOrganization,
  createProduct,
  createProductVariant,
  createQuickCost,
  createStore,
} from '../../helpers/factories';

const ProblemSchema = z.object({ code: z.string() });

describe('Tenant isolation - quick-cost routes', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  async function seedVariant(orgId: string, storeId: string): Promise<string> {
    const product = await createProduct(orgId, storeId);
    const variant = await createProductVariant(orgId, storeId, product.id);
    await prisma.productVariant.update({ where: { id: variant.id }, data: { vatRate: 20 } });
    return variant.id;
  }

  async function setupOrgAOwner() {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);
    return { token: user.accessToken, orgId: org.id, storeId: store.id };
  }

  async function setupOrgB() {
    const org = await createOrganization();
    const store = await createStore(org.id);
    return { orgId: org.id, storeId: store.id };
  }

  async function request(
    path: 'quick-costs' | 'quick-costs/clear' | 'quick-costs/convert',
    orgId: string,
    token: string,
    body: unknown,
  ): Promise<Response> {
    return app.request(`/v1/organizations/${orgId}/${path}`, {
      method: path === 'quick-costs' ? 'PUT' : 'POST',
      headers: { Authorization: bearer(token), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  async function ownProfileCount(orgId: string): Promise<number> {
    return prisma.costProfile.count({
      where: { organizationId: orgId, scope: CostProfileScope.LISTING_OWN },
    });
  }

  it('Org A cannot set a quick amount on Org B variants: 422 COST_PROFILE_VARIANT_ORG_MISMATCH', async () => {
    const a = await setupOrgAOwner();
    const b = await setupOrgB();
    const variantB = await seedVariant(b.orgId, b.storeId);

    const res = await request('quick-costs', a.orgId, a.token, {
      target: { kind: 'VARIANTS', variantIds: [variantB] },
      amountGross: '10.00',
      vatRate: 20,
    });

    expect(res.status).toBe(422);
    expect(ProblemSchema.parse(await res.json()).code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');
    expect(await ownProfileCount(b.orgId)).toBe(0);
    expect(await ownProfileCount(a.orgId)).toBe(0);
  });

  it('a MEMBER granted only store A cannot target store B variants (same org): 422', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const membership = await createMembership(org.id, user.id, 'MEMBER');
    const storeA = await createStore(org.id);
    const storeB = await createStore(org.id);
    await createMemberStoreAccess(org.id, membership.id, storeA.id);
    const variantB = await seedVariant(org.id, storeB.id);

    const res = await request('quick-costs', org.id, user.accessToken, {
      target: { kind: 'VARIANTS', variantIds: [variantB] },
      amountGross: '10.00',
      vatRate: 20,
    });

    expect(res.status).toBe(422);
    expect(ProblemSchema.parse(await res.json()).code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');
    expect(await ownProfileCount(org.id)).toBe(0);
  });

  it("a refused set tells nothing about the variant's purchase cost link: no conflict, no profile id, no quantity", async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const membership = await createMembership(org.id, user.id, 'MEMBER');
    const granted = await createStore(org.id);
    const ungranted = await createStore(org.id);
    await createMemberStoreAccess(org.id, membership.id, granted.id);
    const b = await setupOrgB();

    for (const hidden of [b, { orgId: org.id, storeId: ungranted.id }]) {
      const variantId = await seedVariant(hidden.orgId, hidden.storeId);
      const cogs = await createCostProfile(hidden.orgId, { storeId: hidden.storeId });
      await prisma.productVariantCostProfile.create({
        data: {
          organizationId: hidden.orgId,
          productVariantId: variantId,
          profileId: cogs.id,
          quantity: 10,
        },
      });

      const res = await request('quick-costs', org.id, user.accessToken, {
        target: { kind: 'VARIANTS', variantIds: [variantId] },
        amountGross: '10.00',
        vatRate: 20,
      });

      expect(res.status).toBe(422);
      const text = await res.text();
      expect(ProblemSchema.parse(JSON.parse(text)).code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');
      expect(text).not.toContain('allLinksSingleQuantity');
      expect(text).not.toContain(cogs.id);
    }
  });

  it('Org A cannot target an Org B product: 404 NOT_FOUND', async () => {
    const a = await setupOrgAOwner();
    const b = await setupOrgB();
    const productB = await createProduct(b.orgId, b.storeId);
    await createProductVariant(b.orgId, b.storeId, productB.id);

    const res = await request('quick-costs', a.orgId, a.token, {
      target: { kind: 'PRODUCT', productId: productB.id },
      amountGross: '10.00',
      vatRate: 20,
    });

    expect(res.status).toBe(404);
    expect(ProblemSchema.parse(await res.json()).code).toBe('NOT_FOUND');
    expect(await ownProfileCount(b.orgId)).toBe(0);
  });

  it('Org A cannot clear the quick amount of Org B variants: 422, and Org B keeps it', async () => {
    const a = await setupOrgAOwner();
    const b = await setupOrgB();
    const variantB = await seedVariant(b.orgId, b.storeId);
    const ownB = await createQuickCost(b.orgId, b.storeId, variantB);

    const res = await request('quick-costs/clear', a.orgId, a.token, {
      target: { kind: 'VARIANTS', variantIds: [variantB] },
    });

    expect(res.status).toBe(422);
    expect(ProblemSchema.parse(await res.json()).code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');
    const links = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variantB },
      select: { profileId: true },
    });
    expect(links).toEqual([{ profileId: ownB.id }]);
  });

  /** The scope, name and owner of a variant's own profile, by its id. */
  async function ownProfileShape(profileId: string) {
    return prisma.costProfile.findUniqueOrThrow({
      where: { id: profileId },
      select: { scope: true, name: true, ownerVariantId: true },
    });
  }

  it("Org A cannot convert Org B's variant: 422 COST_PROFILE_VARIANT_ORG_MISMATCH, and Org B's own profile stays LISTING_OWN", async () => {
    const a = await setupOrgAOwner();
    const b = await setupOrgB();
    const variantB = await seedVariant(b.orgId, b.storeId);
    const ownB = await createQuickCost(b.orgId, b.storeId, variantB);

    const res = await request('quick-costs/convert', a.orgId, a.token, {
      variantId: variantB,
      name: 'Stolen',
    });

    expect(res.status).toBe(422);
    expect(ProblemSchema.parse(await res.json()).code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');
    expect(await ownProfileShape(ownB.id)).toEqual({
      scope: CostProfileScope.LISTING_OWN,
      name: null,
      ownerVariantId: variantB,
    });
  });

  it('a MEMBER without a grant on the store cannot convert its variant: 422, and the own profile stays LISTING_OWN', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const membership = await createMembership(org.id, user.id, 'MEMBER');
    const storeA = await createStore(org.id);
    const storeB = await createStore(org.id);
    await createMemberStoreAccess(org.id, membership.id, storeA.id);
    const variantB = await seedVariant(org.id, storeB.id);
    const ownB = await createQuickCost(org.id, storeB.id, variantB);

    const res = await request('quick-costs/convert', org.id, user.accessToken, {
      variantId: variantB,
      name: 'Ungranted',
    });

    expect(res.status).toBe(422);
    expect(ProblemSchema.parse(await res.json()).code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');
    expect(await ownProfileShape(ownB.id)).toEqual({
      scope: CostProfileScope.LISTING_OWN,
      name: null,
      ownerVariantId: variantB,
    });
  });

  it('a non-member cannot convert: 403, and the own profile stays LISTING_OWN', async () => {
    const outsider = await createAuthenticatedTestUser();
    const b = await setupOrgB();
    const variantB = await seedVariant(b.orgId, b.storeId);
    const ownB = await createQuickCost(b.orgId, b.storeId, variantB);

    const res = await request('quick-costs/convert', b.orgId, outsider.accessToken, {
      variantId: variantB,
      name: 'Outsider',
    });

    expect(res.status).toBe(403);
    expect(await ownProfileShape(ownB.id)).toEqual({
      scope: CostProfileScope.LISTING_OWN,
      name: null,
      ownerVariantId: variantB,
    });
  });
});
