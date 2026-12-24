/**
 * Multi-tenancy isolation tests for cost-profile attachment routes (PR 3).
 *
 * Per spec §9.3: the service-layer cross-org guard must reject any attempt to
 * attach/detach/replace when either the profile or the variant belongs to a
 * different organization than the authenticated user's org.
 *
 * The route layer enforces org membership (403) BEFORE the service guard.
 * These tests operate as Org A users acting against Org B resources, with
 * User A being a valid member of Org A.
 */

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
  COST_FIXTURE_EPOCH,
  createCostProfile,
  createMemberStoreAccess,
  createMembership,
  createOrganization,
  createStore,
} from '../../helpers/factories';

/** What a refusal tells the caller, without the per-request id in `meta`. */
const RefusalSchema = z.object({
  type: z.string(),
  title: z.string(),
  status: z.number(),
  code: z.string(),
  detail: z.string(),
});

describe('Tenant isolation — cost-profile attachment routes', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  // ─── Shared seed helpers ──────────────────────────────────────────────────────

  // Most tests here are cross-org REJECTION cases where the profile only needs a
  // valid (throwaway) store of its own. Pass an explicit storeId for the
  // store-access test that must put the profile in a GRANTED store so the
  // variant guard (not the profile guard) is what rejects.
  async function seedProfile(orgId: string, storeId?: string) {
    const sid = storeId ?? (await createStore(orgId)).id;
    return prisma.costProfile.create({
      data: {
        organizationId: orgId,
        storeId: sid,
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

  async function setupOrgAUser() {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);
    const storeA = await createStore(orgA.id);
    return { userA, orgA, storeA };
  }

  async function setupOrgB() {
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);
    return { orgB, storeB };
  }

  // ─── §9.3 Case 1: Org A attaches Org B's profile to Org A's variant ─────────
  // Expected: 404 COST_PROFILE_NOT_FOUND (Org B's profile is invisible to Org A's guard)

  it('Case 1: Org A cannot attach Org B profile to Org A variant → 404 COST_PROFILE_NOT_FOUND', async () => {
    const { userA, orgA, storeA } = await setupOrgAUser();
    const { orgB } = await setupOrgB();

    const profileB = await seedProfile(orgB.id);
    const variantA = await seedVariant(orgA.id, storeA.id);

    const res = await app.request(`/v1/organizations/${orgA.id}/cost-profile-attachments/attach`, {
      method: 'POST',
      headers: { Authorization: bearer(userA.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profileB.id], variantIds: [variantA.id] }),
    });

    expect(res.status).toBe(404);
    const err = (await res.json()) as { code: string };
    expect(err.code).toBe('COST_PROFILE_NOT_FOUND');
  });

  // ─── §9.3 Case 2: Org A attaches Org A's profile to Org B's variant ─────────
  // Expected: 422 COST_PROFILE_VARIANT_ORG_MISMATCH (Org B variant is invisible to Org A)

  it('Case 2: Org A cannot attach Org A profile to Org B variant → 422 COST_PROFILE_VARIANT_ORG_MISMATCH', async () => {
    const { userA, orgA } = await setupOrgAUser();
    const { orgB, storeB } = await setupOrgB();

    const profileA = await seedProfile(orgA.id);
    const variantB = await seedVariant(orgB.id, storeB.id);

    const res = await app.request(`/v1/organizations/${orgA.id}/cost-profile-attachments/attach`, {
      method: 'POST',
      headers: { Authorization: bearer(userA.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profileA.id], variantIds: [variantB.id] }),
    });

    expect(res.status).toBe(422);
    const err = (await res.json()) as { code: string };
    expect(err.code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');
  });

  // ─── §9.3 Case 3: Org A cannot detach Org B's link ───────────────────────────
  // The detach guard checks profileIds belong to orgA first.
  // Org B's profile is not visible to orgA → 404.

  it('Case 3: Org A cannot detach Org B link — profile guard returns 404', async () => {
    const { userA, orgA, storeA } = await setupOrgAUser();
    const { orgB, storeB } = await setupOrgB();

    const profileB = await seedProfile(orgB.id);
    const variantB = await seedVariant(orgB.id, storeB.id);

    // Create the link as Org B (bypassing auth)
    await prisma.productVariantCostProfile.create({
      data: { profileId: profileB.id, productVariantId: variantB.id, organizationId: orgB.id },
    });

    // Org A user tries to detach via their own org URL (Org B profile → invisible to Org A)
    const variantA = await seedVariant(orgA.id, storeA.id);
    const res = await app.request(`/v1/organizations/${orgA.id}/cost-profile-attachments/detach`, {
      method: 'POST',
      headers: { Authorization: bearer(userA.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profileB.id], variantIds: [variantA.id] }),
    });

    expect(res.status).toBe(404);
    const err = (await res.json()) as { code: string };
    expect(err.code).toBe('COST_PROFILE_NOT_FOUND');
  });

  // Detach accepts an archived profile of the caller's own org, but an Org B
  // archived profile is still invisible to Org A → 404, and the Org B link stays.

  it('Case 3 (archived): Org A cannot detach an Org B archived profile link → 404 COST_PROFILE_NOT_FOUND', async () => {
    const { userA, orgA, storeA } = await setupOrgAUser();
    const { orgB, storeB } = await setupOrgB();

    const archivedB = await prisma.costProfile.create({
      data: {
        organizationId: orgB.id,
        storeId: storeB.id,
        name: `Profile-${randomUUID().slice(0, 8)}`,
        type: 'COGS',
        amountGross: new Decimal('25.50'),
        vatRate: 18,
        archivedAt: new Date(),
      },
    });
    const variantB = await seedVariant(orgB.id, storeB.id);
    await prisma.productVariantCostProfile.create({
      data: { profileId: archivedB.id, productVariantId: variantB.id, organizationId: orgB.id },
    });

    const variantA = await seedVariant(orgA.id, storeA.id);
    const res = await app.request(`/v1/organizations/${orgA.id}/cost-profile-attachments/detach`, {
      method: 'POST',
      headers: { Authorization: bearer(userA.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [archivedB.id], variantIds: [variantA.id] }),
    });

    expect(res.status).toBe(404);
    const err: unknown = await res.json();
    expect(err).toMatchObject({ code: 'COST_PROFILE_NOT_FOUND' });

    const linksB = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variantB.id },
    });
    expect(linksB).toHaveLength(1);
  });

  // --- Cross-store detach within one org ---
  // A detach takes the cost lock of one store, so its profiles and variants must
  // share one store, like attach. Expected: 422 and no link removed.

  it('detach whose profile and variants span two stores of the org is a 422 COST_PROFILE_VARIANT_ORG_MISMATCH', async () => {
    const { userA, orgA, storeA } = await setupOrgAUser();
    const storeA2 = await createStore(orgA.id);

    const profile = await seedProfile(orgA.id, storeA.id);
    const variantInStore = await seedVariant(orgA.id, storeA.id);
    const variantInOtherStore = await seedVariant(orgA.id, storeA2.id);
    await prisma.productVariantCostProfile.create({
      data: { profileId: profile.id, productVariantId: variantInStore.id, organizationId: orgA.id },
    });

    const res = await app.request(`/v1/organizations/${orgA.id}/cost-profile-attachments/detach`, {
      method: 'POST',
      headers: { Authorization: bearer(userA.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({
        profileIds: [profile.id],
        variantIds: [variantInStore.id, variantInOtherStore.id],
      }),
    });

    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: 'COST_PROFILE_VARIANT_ORG_MISMATCH' });

    // Refused before the transaction: the in-store link is still there.
    const links = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variantInStore.id, organizationId: orgA.id },
    });
    expect(links.map((link) => link.profileId)).toEqual([profile.id]);
  });

  // ─── §9.3 Case 4: Org A cannot read Org B variant's cost profiles ─────────────
  // GET /variants/:variantId/cost-profiles — Org B variant is invisible to Org A
  // Expected: 422 COST_PROFILE_VARIANT_ORG_MISMATCH (variant not found for org)

  it('Case 4: Org A cannot read Org B variant cost profiles → 422 COST_PROFILE_VARIANT_ORG_MISMATCH', async () => {
    const { userA, orgA } = await setupOrgAUser();
    const { orgB, storeB } = await setupOrgB();

    const profileB = await seedProfile(orgB.id);
    const variantB = await seedVariant(orgB.id, storeB.id);

    // Attach profile to variant in Org B
    await prisma.productVariantCostProfile.create({
      data: {
        profileId: profileB.id,
        productVariantId: variantB.id,
        organizationId: orgB.id,
        quantity: 10,
      },
    });

    // Org A tries to read Org B's variant's cost profiles
    const res = await app.request(
      `/v1/organizations/${orgA.id}/variants/${variantB.id}/cost-profiles`,
      { headers: { Authorization: bearer(userA.accessToken) } },
    );

    expect(res.status).toBe(422);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ code: 'COST_PROFILE_VARIANT_ORG_MISMATCH' });
    // The refusal discloses none of Org B's cost facts.
    expect(body).not.toHaveProperty('data');
    expect(body).not.toHaveProperty('currentCostTry');
    expect(body).not.toHaveProperty('perOrderCostTry');
    expect(body).not.toHaveProperty('defaultQuickVatRate');
    expect(JSON.stringify(body)).not.toContain('linkQuantity');
  });

  it("another organization's per-order profile is not in either total of the variant read", async () => {
    const { userA, orgA, storeA } = await setupOrgAUser();
    const { orgB, storeB } = await setupOrgB();
    const variantA = await seedVariant(orgA.id, storeA.id);
    const bagB = await createCostProfile(orgB.id, {
      storeId: storeB.id,
      type: CostProfileType.OTHER,
      chargeBasis: CostChargeBasis.PER_ORDER,
      amountGross: '9.00',
    });
    const bagA = await createCostProfile(orgA.id, {
      storeId: storeA.id,
      type: CostProfileType.OTHER,
      chargeBasis: CostChargeBasis.PER_ORDER,
      amountGross: '4.00',
    });
    // The link to org B's profile is a row no writer produces (the attach guard refuses
    // it); org A's own profile next to it is the positive control.
    await prisma.productVariantCostProfile.createMany({
      data: [bagB, bagA].map((profile) => ({
        organizationId: orgA.id,
        productVariantId: variantA.id,
        profileId: profile.id,
      })),
    });

    const res = await app.request(
      `/v1/organizations/${orgA.id}/variants/${variantA.id}/cost-profiles`,
      { headers: { Authorization: bearer(userA.accessToken) } },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ currentCostTry: null, perOrderCostTry: '4.00' });
  });

  it('MEMBER granted only store A cannot read a store B variant cost profiles (same org): 422', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const membership = await createMembership(org.id, user.id, 'MEMBER');
    const storeA = await createStore(org.id);
    const storeB = await createStore(org.id);
    await createMemberStoreAccess(org.id, membership.id, storeA.id);

    const variantB = await seedVariant(org.id, storeB.id);
    await prisma.productVariant.update({ where: { id: variantB.id }, data: { vatRate: 20 } });
    const profileB = await seedProfile(org.id, storeB.id);
    await prisma.productVariantCostProfile.create({
      data: {
        profileId: profileB.id,
        productVariantId: variantB.id,
        organizationId: org.id,
        quantity: 10,
      },
    });

    const res = await app.request(
      `/v1/organizations/${org.id}/variants/${variantB.id}/cost-profiles`,
      { headers: { Authorization: bearer(user.accessToken) } },
    );

    // The ungranted store's variant is invisible to this member: the same 422 as a
    // cross-org variant (non-disclosure), carrying none of its cost facts.
    expect(res.status).toBe(422);
    const body: unknown = await res.json();
    expect(body).toMatchObject({ code: 'COST_PROFILE_VARIANT_ORG_MISMATCH' });
    expect(body).not.toHaveProperty('data');
    expect(body).not.toHaveProperty('currentCostTry');
    expect(body).not.toHaveProperty('perOrderCostTry');
    expect(body).not.toHaveProperty('defaultQuickVatRate');
    expect(JSON.stringify(body)).not.toContain('linkQuantity');
  });

  // ─── Non-member access: Org A user tries Org B URL directly ──────────────────
  // Expected: 403 FORBIDDEN (ensureOrgMember fires before service guard)

  it('Non-member: Org A user gets 403 accessing Org B URL for attach directly', async () => {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);

    const { orgB } = await setupOrgB();

    const res = await app.request(`/v1/organizations/${orgB.id}/cost-profile-attachments/attach`, {
      method: 'POST',
      headers: { Authorization: bearer(userA.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [randomUUID()], variantIds: [randomUUID()] }),
    });

    expect(res.status).toBe(403);
  });

  it('Non-member: Org A user gets 403 accessing Org B URL for GET variant cost-profiles', async () => {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);

    const { orgB, storeB } = await setupOrgB();
    const variantB = await seedVariant(orgB.id, storeB.id);

    const res = await app.request(
      `/v1/organizations/${orgB.id}/variants/${variantB.id}/cost-profiles`,
      { headers: { Authorization: bearer(userA.accessToken) } },
    );

    expect(res.status).toBe(403);
  });

  // ─── Role gate: VIEWER (read-only) must not mutate cost links ─────────────────
  // The write routes require DATA_WRITE; a VIEWER has only DATA_READ → 403.

  it('VIEWER cannot attach cost profiles → 403 (DATA_WRITE required)', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id, 'VIEWER');
    const store = await createStore(org.id);
    const profile = await seedProfile(org.id);
    const variant = await seedVariant(org.id, store.id);

    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/attach`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profile.id], variantIds: [variant.id] }),
    });

    expect(res.status).toBe(403);
    // The read-only member changed nothing.
    const links = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variant.id },
    });
    expect(links).toHaveLength(0);
  });

  // ─── Store-access gate: MEMBER may only touch variants in granted stores ─────

  it('MEMBER granted only store A cannot attach to a store B variant (same org) → 422', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const membership = await createMembership(org.id, user.id, 'MEMBER');
    const storeA = await createStore(org.id);
    const storeB = await createStore(org.id);
    await createMemberStoreAccess(org.id, membership.id, storeA.id);

    // Profile in the GRANTED store A; only the variant is in the ungranted store
    // B — so the variant guard rejects (422), not the profile guard.
    const profile = await seedProfile(org.id, storeA.id);
    const variantB = await seedVariant(org.id, storeB.id);

    const res = await app.request(`/v1/organizations/${org.id}/cost-profile-attachments/attach`, {
      method: 'POST',
      headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profile.id], variantIds: [variantB.id] }),
    });

    // The ungranted store's variant is invisible to this member — same 422 as a
    // cross-org variant (non-disclosure).
    expect(res.status).toBe(422);
    const err = (await res.json()) as { code: string };
    expect(err.code).toBe('COST_PROFILE_VARIANT_ORG_MISMATCH');

    const links = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: variantB.id },
    });
    expect(links).toHaveLength(0);
  });

  // --- Link quantity: attach with a quantity, and the quantity edit route ---

  /** A link with quantity 3, attached long ago, so any change of it would be logged. */
  async function seedQuantityLink(orgId: string, profileId: string, variantId: string) {
    return prisma.productVariantCostProfile.create({
      data: {
        organizationId: orgId,
        profileId,
        productVariantId: variantId,
        quantity: 3,
        attachedAt: COST_FIXTURE_EPOCH,
      },
    });
  }

  /** The link still is exactly the seeded row, and no removal of it was logged. */
  async function expectLinkUntouched(
    seeded: Awaited<ReturnType<typeof seedQuantityLink>>,
  ): Promise<void> {
    const links = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: seeded.productVariantId },
    });
    expect(links).toEqual([seeded]);
    expect(
      await prisma.costLinkRemoval.count({ where: { productVariantId: seeded.productVariantId } }),
    ).toBe(0);
  }

  async function attachTen(
    token: string,
    orgId: string,
    profileId: string,
    variantIds: string[],
  ): Promise<Response> {
    return app.request(`/v1/organizations/${orgId}/cost-profile-attachments/attach`, {
      method: 'POST',
      headers: { Authorization: bearer(token), 'Content-Type': 'application/json' },
      body: JSON.stringify({ profileIds: [profileId], variantIds, quantity: 10 }),
    });
  }

  async function setQuantityTen(
    token: string,
    orgId: string,
    variantId: string,
    profileId: string,
  ): Promise<Response> {
    return app.request(
      `/v1/organizations/${orgId}/variants/${variantId}/cost-profiles/${profileId}`,
      {
        method: 'PATCH',
        headers: { Authorization: bearer(token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ quantity: 10 }),
      },
    );
  }

  /** A MEMBER granted only `granted`, in an organization that also has `ungranted`. */
  async function setupStoreMember() {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const membership = await createMembership(org.id, user.id, 'MEMBER');
    const granted = await createStore(org.id);
    const ungranted = await createStore(org.id);
    await createMemberStoreAccess(org.id, membership.id, granted.id);
    return { token: user.accessToken, orgId: org.id, granted, ungranted };
  }

  describe('attach with a quantity', () => {
    it("Org A cannot attach Org B's profile with a quantity: 404, and Org B's link keeps its quantity", async () => {
      const { userA, orgA, storeA } = await setupOrgAUser();
      const { orgB, storeB } = await setupOrgB();
      const profileB = await seedProfile(orgB.id, storeB.id);
      const variantB = await seedVariant(orgB.id, storeB.id);
      const linkB = await seedQuantityLink(orgB.id, profileB.id, variantB.id);
      const variantA = await seedVariant(orgA.id, storeA.id);

      const res = await attachTen(userA.accessToken, orgA.id, profileB.id, [variantA.id]);

      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'COST_PROFILE_NOT_FOUND' });
      await expectLinkUntouched(linkB);
      expect(
        await prisma.productVariantCostProfile.count({ where: { organizationId: orgA.id } }),
      ).toBe(0);
    });

    it('an extra expense profile of Org B is answered as missing, never as a refused quantity', async () => {
      const { userA, orgA, storeA } = await setupOrgAUser();
      const { orgB, storeB } = await setupOrgB();
      const extraB = await seedProfile(orgB.id, storeB.id);
      await prisma.costProfile.update({ where: { id: extraB.id }, data: { type: 'OTHER' } });
      const variantA = await seedVariant(orgA.id, storeA.id);

      const res = await attachTen(userA.accessToken, orgA.id, extraB.id, [variantA.id]);

      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'COST_PROFILE_NOT_FOUND' });
    });

    it("Org A cannot attach with a quantity to Org B's variant: 422, and Org B's link keeps its quantity", async () => {
      const { userA, orgA, storeA } = await setupOrgAUser();
      const { orgB, storeB } = await setupOrgB();
      const profileA = await seedProfile(orgA.id, storeA.id);
      const profileB = await seedProfile(orgB.id, storeB.id);
      const variantB = await seedVariant(orgB.id, storeB.id);
      const linkB = await seedQuantityLink(orgB.id, profileB.id, variantB.id);

      const res = await attachTen(userA.accessToken, orgA.id, profileA.id, [variantB.id]);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: 'COST_PROFILE_VARIANT_ORG_MISMATCH' });
      await expectLinkUntouched(linkB);
    });

    it('a set that spans two stores of the org is a 422, and the in-store link keeps its quantity', async () => {
      const { userA, orgA, storeA } = await setupOrgAUser();
      const storeA2 = await createStore(orgA.id);
      const profile = await seedProfile(orgA.id, storeA.id);
      const variantInStore = await seedVariant(orgA.id, storeA.id);
      const variantInOtherStore = await seedVariant(orgA.id, storeA2.id);
      const link = await seedQuantityLink(orgA.id, profile.id, variantInStore.id);

      const res = await attachTen(userA.accessToken, orgA.id, profile.id, [
        variantInStore.id,
        variantInOtherStore.id,
      ]);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: 'COST_PROFILE_VARIANT_ORG_MISMATCH' });
      await expectLinkUntouched(link);
    });

    it("a non-member gets 403 and the org's link keeps its quantity", async () => {
      const outsider = await createAuthenticatedTestUser();
      const { orgB, storeB } = await setupOrgB();
      const profileB = await seedProfile(orgB.id, storeB.id);
      const variantB = await seedVariant(orgB.id, storeB.id);
      const linkB = await seedQuantityLink(orgB.id, profileB.id, variantB.id);

      const res = await attachTen(outsider.accessToken, orgB.id, profileB.id, [variantB.id]);

      expect(res.status).toBe(403);
      await expectLinkUntouched(linkB);
    });

    it('a VIEWER gets 403 and the link keeps its quantity', async () => {
      const viewer = await createAuthenticatedTestUser();
      const { orgB, storeB } = await setupOrgB();
      await createMembership(orgB.id, viewer.id, 'VIEWER');
      const profileB = await seedProfile(orgB.id, storeB.id);
      const variantB = await seedVariant(orgB.id, storeB.id);
      const linkB = await seedQuantityLink(orgB.id, profileB.id, variantB.id);

      const res = await attachTen(viewer.accessToken, orgB.id, profileB.id, [variantB.id]);

      expect(res.status).toBe(403);
      await expectLinkUntouched(linkB);
    });

    it("a MEMBER cannot attach a granted store's profile to a variant of an ungranted store: 422, and its link keeps its quantity", async () => {
      const { token, orgId, granted, ungranted } = await setupStoreMember();
      const profile = await seedProfile(orgId, granted.id);
      const ungrantedProfile = await seedProfile(orgId, ungranted.id);
      const variant = await seedVariant(orgId, ungranted.id);
      const link = await seedQuantityLink(orgId, ungrantedProfile.id, variant.id);

      const res = await attachTen(token, orgId, profile.id, [variant.id]);

      expect(res.status).toBe(422);
      expect(await res.json()).toMatchObject({ code: 'COST_PROFILE_VARIANT_ORG_MISMATCH' });
      await expectLinkUntouched(link);
    });

    // The profile and the variant share the ungranted store, so the same-store check would
    // let the pair through: only the caller's store grants refuse it.
    it('a MEMBER cannot change a link that lies wholly in an ungranted store: 404, and the link keeps its quantity', async () => {
      const { token, orgId, ungranted } = await setupStoreMember();
      const profile = await seedProfile(orgId, ungranted.id);
      const variant = await seedVariant(orgId, ungranted.id);
      const link = await seedQuantityLink(orgId, profile.id, variant.id);

      const res = await attachTen(token, orgId, profile.id, [variant.id]);

      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'COST_PROFILE_NOT_FOUND' });
      await expectLinkUntouched(link);
    });
  });

  describe('link quantity edit', () => {
    it("Org A cannot edit the quantity of Org B's link: 404, and the link keeps its quantity", async () => {
      const { userA, orgA } = await setupOrgAUser();
      const { orgB, storeB } = await setupOrgB();
      const profileB = await seedProfile(orgB.id, storeB.id);
      const variantB = await seedVariant(orgB.id, storeB.id);
      const linkB = await seedQuantityLink(orgB.id, profileB.id, variantB.id);

      const res = await setQuantityTen(userA.accessToken, orgA.id, variantB.id, profileB.id);

      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
      await expectLinkUntouched(linkB);
    });

    it("Org B's profile on an Org A variant is a 404, and both orgs' links keep their quantity", async () => {
      const { userA, orgA, storeA } = await setupOrgAUser();
      const { orgB, storeB } = await setupOrgB();
      const profileA = await seedProfile(orgA.id, storeA.id);
      const variantA = await seedVariant(orgA.id, storeA.id);
      const linkA = await seedQuantityLink(orgA.id, profileA.id, variantA.id);
      const profileB = await seedProfile(orgB.id, storeB.id);
      const variantB = await seedVariant(orgB.id, storeB.id);
      const linkB = await seedQuantityLink(orgB.id, profileB.id, variantB.id);

      const res = await setQuantityTen(userA.accessToken, orgA.id, variantA.id, profileB.id);

      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
      await expectLinkUntouched(linkA);
      await expectLinkUntouched(linkB);
    });

    it('a MEMBER cannot edit a link of an ungranted store: 404, and the link keeps its quantity', async () => {
      const { token, orgId, ungranted } = await setupStoreMember();
      const profile = await seedProfile(orgId, ungranted.id);
      const variant = await seedVariant(orgId, ungranted.id);
      const link = await seedQuantityLink(orgId, profile.id, variant.id);

      const res = await setQuantityTen(token, orgId, variant.id, profile.id);

      expect(res.status).toBe(404);
      expect(await res.json()).toMatchObject({ code: 'NOT_FOUND' });
      await expectLinkUntouched(link);
    });

    it("the refusal of another org's link, an ungranted store's link and ids that do not exist is the same", async () => {
      const { token, orgId, ungranted } = await setupStoreMember();
      const ungrantedProfile = await seedProfile(orgId, ungranted.id);
      const ungrantedVariant = await seedVariant(orgId, ungranted.id);
      await seedQuantityLink(orgId, ungrantedProfile.id, ungrantedVariant.id);
      const { orgB, storeB } = await setupOrgB();
      const profileB = await seedProfile(orgB.id, storeB.id);
      const variantB = await seedVariant(orgB.id, storeB.id);
      await seedQuantityLink(orgB.id, profileB.id, variantB.id);

      const refusals = [
        await setQuantityTen(token, orgId, randomUUID(), randomUUID()),
        await setQuantityTen(token, orgId, variantB.id, profileB.id),
        await setQuantityTen(token, orgId, ungrantedVariant.id, ungrantedProfile.id),
      ];

      const bodies = await Promise.all(
        refusals.map(async (res) => RefusalSchema.parse(await res.json())),
      );
      expect(refusals.map((res) => res.status)).toEqual([404, 404, 404]);
      expect(bodies[1]).toEqual(bodies[0]);
      expect(bodies[2]).toEqual(bodies[0]);
    });

    it("a non-member gets 403 and the org's link keeps its quantity", async () => {
      const outsider = await createAuthenticatedTestUser();
      const { orgB, storeB } = await setupOrgB();
      const profileB = await seedProfile(orgB.id, storeB.id);
      const variantB = await seedVariant(orgB.id, storeB.id);
      const linkB = await seedQuantityLink(orgB.id, profileB.id, variantB.id);

      const res = await setQuantityTen(outsider.accessToken, orgB.id, variantB.id, profileB.id);

      expect(res.status).toBe(403);
      await expectLinkUntouched(linkB);
    });

    it('a VIEWER gets 403 and the link keeps its quantity', async () => {
      const viewer = await createAuthenticatedTestUser();
      const { orgB, storeB } = await setupOrgB();
      await createMembership(orgB.id, viewer.id, 'VIEWER');
      const profileB = await seedProfile(orgB.id, storeB.id);
      const variantB = await seedVariant(orgB.id, storeB.id);
      const linkB = await seedQuantityLink(orgB.id, profileB.id, variantB.id);

      const res = await setQuantityTen(viewer.accessToken, orgB.id, variantB.id, profileB.id);

      expect(res.status).toBe(403);
      await expectLinkUntouched(linkB);
    });
  });
});
