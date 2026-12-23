import { randomUUID } from 'node:crypto';

import { z } from '@hono/zod-openapi';
import { Decimal } from 'decimal.js';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';

import { createApp } from '../../../src/app';
import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createMembership, createOrganization, createStore } from '../../helpers/factories';

/** The parts of the generated OpenAPI document that name a route's request body. */
const SpecBodiesSchema = z.object({
  paths: z.record(
    z.string(),
    z.object({
      post: z
        .object({
          requestBody: z
            .object({
              // Absent on the multipart upload routes.
              content: z.object({
                'application/json': z
                  .object({ schema: z.object({ $ref: z.string().optional() }) })
                  .optional(),
              }),
            })
            .optional(),
        })
        .optional(),
    }),
  ),
  components: z.object({
    schemas: z.record(
      z.string(),
      z.object({ properties: z.record(z.string(), z.unknown()).optional() }),
    ),
  }),
});

function requestBodyRef(
  spec: z.infer<typeof SpecBodiesSchema>,
  action: 'attach' | 'detach',
): string | undefined {
  const route = spec.paths[`/v1/organizations/{orgId}/cost-profile-attachments/${action}`];
  return route?.post?.requestBody?.content['application/json']?.schema.$ref;
}

describe('POST /v1/organizations/:orgId/cost-profile-attachments/detach', () => {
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

  async function seedLink(profileId: string, variantId: string, orgId: string) {
    return prisma.productVariantCostProfile.create({
      data: { profileId, productVariantId: variantId, organizationId: orgId },
    });
  }

  it('returns 401 without a token', async () => {
    const org = await createOrganization();
    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/detach`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [randomUUID()], variantIds: [randomUUID()] }),
    });
    expect(res.status).toBe(401);
  });

  it('removes links and returns { detached, changedVariantCount }', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const profile = await seedProfile(org.id, store.id);
    const variant = await seedVariant(org.id, store.id);
    await seedLink(profile.id, variant.id, org.id);

    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/detach`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profile.id], variantIds: [variant.id] }),
    });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toEqual({ detached: 1, changedVariantCount: 1 });

    const remaining = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variant.id },
    });
    expect(remaining).toHaveLength(0);
  });

  it('detaches a link to an archived profile and returns 200 { detached: 1, changedVariantCount: 1 }', async () => {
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
    await seedLink(archived.id, variant.id, org.id);

    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/detach`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [archived.id], variantIds: [variant.id] }),
    });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toEqual({ detached: 1, changedVariantCount: 1 });

    const remaining = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variant.id },
    });
    expect(remaining).toHaveLength(0);
  });

  it('returns 0 when the link does not exist (idempotent)', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const profile = await seedProfile(org.id, store.id);
    const variant = await seedVariant(org.id, store.id);
    // No link seeded

    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/detach`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profile.id], variantIds: [variant.id] }),
    });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toEqual({ detached: 0, changedVariantCount: 0 });
  });

  it('the detach route still validates with the body schema without a quantity', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);
    const profile = await seedProfile(org.id, store.id);
    const variant = await seedVariant(org.id, store.id);
    await seedLink(profile.id, variant.id, org.id);

    // Not a field of the detach body: a value the attach refuses is ignored here.
    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/detach`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profile.id], variantIds: [variant.id], quantity: 0 }),
    });

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ detached: 1, changedVariantCount: 1 });

    // The documented contract says the same: only the attach body has the quantity.
    const spec = SpecBodiesSchema.parse(
      app.getOpenAPI31Document({ openapi: '3.1.0', info: { title: 'test', version: '0' } }),
    );
    expect(requestBodyRef(spec, 'detach')).toBe('#/components/schemas/AttachmentBody');
    expect(requestBodyRef(spec, 'attach')).toBe('#/components/schemas/AttachBody');
    expect(Object.keys(spec.components.schemas['AttachmentBody']?.properties ?? {})).toEqual([
      'profileIds',
      'variantIds',
    ]);
  });

  it('returns 422 COST_PROFILE_VARIANT_ORG_MISMATCH for a cross-org variant', async () => {
    const user = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, user.id);
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);
    const storeA = await createStore(orgA.id);

    const profileA = await seedProfile(orgA.id, storeA.id);
    const variantB = await seedVariant(orgB.id, storeB.id);

    const res = await app.request(`/v1/organizations/${orgA.id}/cost-profile-attachments/detach`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profileA.id], variantIds: [variantB.id] }),
    });
    expect(res.status).toBe(422);
    const err = (await res.json()) as { code: string };
    expect(err.code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');
  });
});
