import { randomUUID } from 'node:crypto';

import { z } from '@hono/zod-openapi';
import { Decimal } from 'decimal.js';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import { CostProfileType } from '@pazarsync/db/enums';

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
  data: z.array(z.object({ id: z.string() })),
  quickAmount: z.object({ amountGross: z.string(), vatRate: z.number() }).nullable(),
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

  it('returns attached profiles ordered by attachedAt DESC', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const profile1 = await seedProfile(org.id, store.id, 'Profile Alpha');
    const profile2 = await seedProfile(org.id, store.id, 'Profile Beta');
    const variant = await seedVariant(org.id, store.id);

    // Attach in order: alpha first, then beta
    await prisma.productVariantCostProfile.create({
      data: { profileId: profile1.id, productVariantId: variant.id, organizationId: org.id },
    });
    await prisma.productVariantCostProfile.create({
      data: { profileId: profile2.id, productVariantId: variant.id, organizationId: org.id },
    });

    const res = await app.request(
      `/v1/organizations/${org.id}/variants/${variant.id}/cost-profiles`,
      { headers: { Authorization: bearer(user.accessToken) } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { id: string; name: string }[] };
    expect(body.data).toHaveLength(2);
    // Beta was attached later so it comes first (DESC)
    expect(body.data[0]?.id).toBe(profile2.id);
    expect(body.data[1]?.id).toBe(profile1.id);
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
    // PACKAGING: the purchase-source trigger refuses a SHARED COGS link next to an own one.
    const packaging = await createCostProfile(org.id, {
      storeId: store.id,
      type: CostProfileType.PACKAGING,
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
