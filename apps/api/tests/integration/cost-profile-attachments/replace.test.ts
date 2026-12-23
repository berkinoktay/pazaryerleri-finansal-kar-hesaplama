import { randomUUID } from 'node:crypto';

import { Decimal } from 'decimal.js';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';

import { createApp } from '../../../src/app';
import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createMembership, createOrganization, createStore } from '../../helpers/factories';

describe('POST /v1/organizations/:orgId/cost-profile-attachments/replace', () => {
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
    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/replace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ variantIds: [randomUUID()], profileIds: [] }),
    });
    expect(res.status).toBe(401);
  });

  it('replaces profile set and returns the changed count and finalProfilesPerVariant', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const [profile1, profile2] = await Promise.all([
      seedProfile(org.id, store.id),
      seedProfile(org.id, store.id),
    ]);
    const variant = await seedVariant(org.id, store.id);

    // Attach profile1 first
    await prisma.productVariantCostProfile.create({
      data: { profileId: profile1!.id, productVariantId: variant.id, organizationId: org.id },
    });

    // Replace with profile2
    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/replace`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ variantIds: [variant.id], profileIds: [profile2!.id] }),
    });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      variantsAffected: 1,
      changedVariantCount: 1,
      finalProfilesPerVariant: 1,
    });

    const links = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variant.id },
    });
    expect(links).toHaveLength(1);
    expect(links[0]?.profileId).toBe(profile2!.id);
  });

  it('a second identical replace answers changedVariantCount 0', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const profile = await seedProfile(org.id, store.id);
    const variant = await seedVariant(org.id, store.id);

    const path = `/v1/organizations/${org.id}/cost-profile-attachments/replace`;
    const headers = { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' };
    const body = JSON.stringify({ variantIds: [variant.id], profileIds: [profile.id] });

    const first = await app.request(path, { method: 'POST', headers, body });
    expect(first.status).toBe(200);
    const firstBody: unknown = await first.json();
    expect(firstBody).toMatchObject({ variantsAffected: 1, changedVariantCount: 1 });

    const second = await app.request(path, { method: 'POST', headers, body });
    expect(second.status).toBe(200);
    const secondBody: unknown = await second.json();
    expect(secondBody).toMatchObject({
      variantsAffected: 0,
      changedVariantCount: 0,
      finalProfilesPerVariant: 1,
    });
  });

  it('replace keeps the attachedAt of a profile that stays in the set', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const [staying, added] = await Promise.all([
      seedProfile(org.id, store.id),
      seedProfile(org.id, store.id),
    ]);
    const variant = await seedVariant(org.id, store.id);

    // The cost rule judges a link by its attachedAt, so a profile that stays must keep it.
    const attachedLongAgo = new Date('2000-01-01T00:00:00Z');
    await prisma.productVariantCostProfile.create({
      data: {
        profileId: staying!.id,
        productVariantId: variant.id,
        organizationId: org.id,
        attachedAt: attachedLongAgo,
      },
    });

    const beforeReplace = Date.now();
    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/replace`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ variantIds: [variant.id], profileIds: [staying!.id, added!.id] }),
    });
    expect(res.status).toBe(200);

    const stayingLink = await prisma.productVariantCostProfile.findFirstOrThrow({
      where: { productVariantId: variant.id, profileId: staying!.id, organizationId: org.id },
    });
    expect(stayingLink.attachedAt).toEqual(attachedLongAgo);
    const addedLink = await prisma.productVariantCostProfile.findFirstOrThrow({
      where: { productVariantId: variant.id, profileId: added!.id, organizationId: org.id },
    });
    // Allow for clock skew between the app and the database.
    expect(addedLink.attachedAt.getTime()).toBeGreaterThanOrEqual(beforeReplace - 60_000);
  });

  it('replace keeps the quantity of a link that stays and gives a new link 1', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const [staying, added] = await Promise.all([
      seedProfile(org.id, store.id),
      seedProfile(org.id, store.id),
    ]);
    const variant = await seedVariant(org.id, store.id);
    await prisma.productVariantCostProfile.create({
      data: {
        profileId: staying!.id,
        productVariantId: variant.id,
        organizationId: org.id,
        quantity: 10,
      },
    });

    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/replace`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ variantIds: [variant.id], profileIds: [staying!.id, added!.id] }),
    });
    expect(res.status).toBe(200);

    const links = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variant.id, organizationId: org.id },
      select: { profileId: true, quantity: true },
    });
    const quantityOf = new Map(links.map((link) => [link.profileId, link.quantity]));
    expect(quantityOf).toEqual(
      new Map([
        [staying!.id, 10],
        [added!.id, 1],
      ]),
    );
    expect(await prisma.costLinkRemoval.count({ where: { organizationId: org.id } })).toBe(0);
  });

  it('clears all profiles when profileIds is empty', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const profile = await seedProfile(org.id, store.id);
    const variant = await seedVariant(org.id, store.id);

    await prisma.productVariantCostProfile.create({
      data: { profileId: profile.id, productVariantId: variant.id, organizationId: org.id },
    });

    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/replace`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ variantIds: [variant.id], profileIds: [] }),
    });

    expect(res.status).toBe(200);
    const body: unknown = await res.json();
    expect(body).toMatchObject({
      variantsAffected: 1,
      changedVariantCount: 1,
      finalProfilesPerVariant: 0,
    });

    const links = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variant.id },
    });
    expect(links).toHaveLength(0);
  });

  it('returns 409 when replacing with an archived profile', async () => {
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

    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/replace`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ variantIds: [variant.id], profileIds: [archived.id] }),
    });
    expect(res.status).toBe(409);
    const err = (await res.json()) as { code: string };
    expect(err.code).toBe('COST_PROFILE_ARCHIVED_CANNOT_ATTACH');
  });
});
