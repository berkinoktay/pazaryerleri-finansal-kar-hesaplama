/**
 * Multi-tenancy isolation tests for cost-profile routes (PR 2).
 *
 * Per spec §9.3: Org A user receives 404 (not 403) when trying to access
 * Org B's profile or any of its sub-resources. 404 is used instead of 403
 * to avoid information disclosure (existence non-disclosure, SECURITY.md §3).
 *
 * Org A user cannot list Org B's profiles (the list response only includes
 * profiles from the org derived from the URL + membership check).
 */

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
  createMemberStoreAccess,
  createMembership,
  createOrganization,
  createProduct,
  createProductVariant,
  createQuickCost,
  createStore,
  createUserProfile,
} from '../../helpers/factories';

// The parts of a version history body the changer-name test reads.
const VersionListSchema = z.object({
  data: z.array(
    z.object({
      changedBy: z.string().nullable(),
      changedByName: z.string().nullable(),
      changedByKind: z.string(),
    }),
  ),
});

// The parts of a list body the search test reads.
const ProfileIdListSchema = z.object({
  data: z.array(z.object({ id: z.string() })),
});

// The parts of a list body the attached variant count test reads.
const ProfileCountListSchema = z.object({
  data: z.array(z.object({ id: z.string(), attachedVariantCount: z.number() })),
});

describe('Tenant isolation — cost-profile routes', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  // ─── Shared seed ─────────────────────────────────────────────────────────────

  async function seedOrgBProfile() {
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);
    const profile = await prisma.costProfile.create({
      data: {
        organizationId: orgB.id,
        storeId: storeB.id,
        name: 'Org B COGS',
        type: 'COGS',
        amountGross: new Decimal('15.00'),
        vatRate: 0,
      },
    });
    await prisma.costProfileVersion.create({
      data: {
        profileId: profile.id,
        organizationId: orgB.id,
        version: 1,
        name: profile.name,
        type: profile.type,
        amountGross: profile.amountGross,
        vatRate: profile.vatRate,
        changedFields: [],
      },
    });
    return { orgB, profile };
  }

  async function setupOrgAUser() {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);
    return { userA, orgA };
  }

  // ─── GET /cost-profiles (list) — Org A cannot see Org B's profiles ────────

  it("Org A list does not include Org B's profiles", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const storeA = await createStore(orgA.id);
    await seedOrgBProfile();

    // Create one profile in Org A to confirm the list still works for own profiles
    await prisma.costProfile.create({
      data: {
        organizationId: orgA.id,
        storeId: storeA.id,
        name: 'Org A COGS',
        type: 'COGS',
        amountGross: new Decimal('10.00'),
        vatRate: 0,
      },
    });

    const res = await app.request(
      `/v1/organizations/${orgA.id}/cost-profiles?storeId=${storeA.id}`,
      { headers: { Authorization: bearer(userA.accessToken) } },
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { name: string }[] };
    // Only Org A's profile should appear
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.name).toBe('Org A COGS');
  });

  it("Org A's search never lists Org B's profile of the same name", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const storeA = await createStore(orgA.id);
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);
    const profileA = await createCostProfile(orgA.id, { storeId: storeA.id, name: 'Ortak' });
    await createCostProfile(orgB.id, { storeId: storeB.id, name: 'Ortak' });

    const res = await app.request(
      `/v1/organizations/${orgA.id}/cost-profiles?storeId=${storeA.id}&q=ortak`,
      { headers: { Authorization: bearer(userA.accessToken) } },
    );
    expect(res.status).toBe(200);
    const body = ProfileIdListSchema.parse(await res.json());
    expect(body.data.map((profile) => profile.id)).toEqual([profileA.id]);
  });

  it("Org A's count ignores a link row whose organization_id is Org B", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const storeA = await createStore(orgA.id);
    const profileA = await createCostProfile(orgA.id, { storeId: storeA.id });
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);
    const productB = await createProduct(orgB.id, storeB.id);
    const variantB = await createProductVariant(orgB.id, storeB.id, productB.id);
    // No writer produces such a row; it stands for a corrupted link.
    await prisma.productVariantCostProfile.create({
      data: { organizationId: orgB.id, productVariantId: variantB.id, profileId: profileA.id },
    });

    const res = await app.request(
      `/v1/organizations/${orgA.id}/cost-profiles?storeId=${storeA.id}`,
      { headers: { Authorization: bearer(userA.accessToken) } },
    );
    expect(res.status).toBe(200);
    const body = ProfileCountListSchema.parse(await res.json());
    expect(body.data).toEqual([{ id: profileA.id, attachedVariantCount: 0 }]);
  });

  // ─── GET /cost-profiles/:id — 404, not 403 ───────────────────────────────────

  it("Org A user gets 404 (not 403) when accessing Org B's profile via Org A URL", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const { profile: profileB } = await seedOrgBProfile();

    // User A is a member of Org A; they try to read Org B's profile via Org A's URL
    const res = await app.request(`/v1/organizations/${orgA.id}/cost-profiles/${profileB.id}`, {
      headers: { Authorization: bearer(userA.accessToken) },
    });
    expect(res.status).toBe(404);
    const err = (await res.json()) as { code: string };
    expect(err.code).toBe('COST_PROFILE_NOT_FOUND');
  });

  // ─── GET /cost-profiles/:id — Org B's own (quick amount) profile, 404 ────────

  it("Org A user gets 404 when reading Org B's own (quick amount) profile", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);
    const productB = await createProduct(orgB.id, storeB.id);
    const variantB = await createProductVariant(orgB.id, storeB.id, productB.id);
    const ownB = await createQuickCost(orgB.id, storeB.id, variantB.id);

    const res = await app.request(`/v1/organizations/${orgA.id}/cost-profiles/${ownB.id}`, {
      headers: { Authorization: bearer(userA.accessToken) },
    });
    expect(res.status).toBe(404);
    const err: { code?: string } = await res.json();
    expect(err.code).toBe('COST_PROFILE_NOT_FOUND');
  });

  // ─── PATCH /cost-profiles/:id — 404 for cross-org ───────────────────────────

  it("Org A user gets 404 when PATCHing Org B's profile", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const { profile: profileB } = await seedOrgBProfile();

    const res = await app.request(`/v1/organizations/${orgA.id}/cost-profiles/${profileB.id}`, {
      method: 'PATCH',
      headers: { Authorization: bearer(userA.accessToken), 'Content-Type': 'application/json' },
      // GROSS konvansiyon: çapraz-org PATCH gross para alanını dener; yine 404
      // (route org filtresinde reddeder, gövde işlenmeden önce — sızıntı yok).
      body: JSON.stringify({ name: 'Hijacked', amountGross: '999.00' }),
    });
    expect(res.status).toBe(404);
  });

  // ─── PATCH chargeBasis — 404 for cross-org and for an ungranted store ────────

  /** PATCHes the basis of `profileId` to PER_ORDER through `orgId`'s URL. */
  async function patchToPerOrder(
    accessToken: string,
    orgId: string,
    profileId: string,
  ): Promise<Response> {
    return app.request(`/v1/organizations/${orgId}/cost-profiles/${profileId}`, {
      method: 'PATCH',
      headers: { Authorization: bearer(accessToken), 'Content-Type': 'application/json' },
      body: JSON.stringify({ chargeBasis: CostChargeBasis.PER_ORDER }),
    });
  }

  /** The refused PATCH wrote neither the row nor a version. */
  async function expectBasisUntouched(profileId: string): Promise<void> {
    const stored = await prisma.costProfile.findUniqueOrThrow({ where: { id: profileId } });
    expect(stored.chargeBasis).toBe(CostChargeBasis.PER_UNIT);
    expect(await prisma.costProfileVersion.count({ where: { profileId } })).toBe(1);
  }

  it("a PATCH with chargeBasis on another organization's profile is 404 and leaves its basis", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const orgB = await createOrganization();
    // One extra expense and one product cost: the role of a foreign profile must not show
    // through a 422 either.
    for (const type of [CostProfileType.OTHER, CostProfileType.COGS]) {
      const profileB = await createCostProfile(orgB.id, { type });

      const res = await patchToPerOrder(userA.accessToken, orgA.id, profileB.id);

      expect(res.status, type).toBe(404);
      const err: { code?: string } = await res.json();
      expect(err.code, type).toBe('COST_PROFILE_NOT_FOUND');
      await expectBasisUntouched(profileB.id);
    }

    // Positive control: the same PATCH on Org A's own extra expense goes through.
    const profileA = await createCostProfile(orgA.id, { type: CostProfileType.OTHER });
    const own = await patchToPerOrder(userA.accessToken, orgA.id, profileA.id);
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ chargeBasis: CostChargeBasis.PER_ORDER });
  });

  it('a PATCH with chargeBasis on a profile of a store the member was not granted is 404 and leaves its basis', async () => {
    const member = await createAuthenticatedTestUser();
    const org = await createOrganization();
    const membership = await createMembership(org.id, member.id, 'MEMBER');
    const grantedStore = await createStore(org.id);
    const otherStore = await createStore(org.id);
    await createMemberStoreAccess(org.id, membership.id, grantedStore.id);
    for (const type of [CostProfileType.OTHER, CostProfileType.COGS]) {
      const ungranted = await createCostProfile(org.id, { storeId: otherStore.id, type });

      const res = await patchToPerOrder(member.accessToken, org.id, ungranted.id);

      expect(res.status, type).toBe(404);
      const err: { code?: string } = await res.json();
      expect(err.code, type).toBe('COST_PROFILE_NOT_FOUND');
      await expectBasisUntouched(ungranted.id);
    }

    // Positive control: the member may change the basis in the granted store.
    const granted = await createCostProfile(org.id, {
      storeId: grantedStore.id,
      type: CostProfileType.OTHER,
    });
    const own = await patchToPerOrder(member.accessToken, org.id, granted.id);
    expect(own.status).toBe(200);
    expect(await own.json()).toMatchObject({ chargeBasis: CostChargeBasis.PER_ORDER });
  });

  // ─── POST /cost-profiles/:id/archive — 404 for cross-org ────────────────────

  it("Org A user gets 404 when archiving Org B's profile", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const { profile: profileB } = await seedOrgBProfile();

    const res = await app.request(
      `/v1/organizations/${orgA.id}/cost-profiles/${profileB.id}/archive`,
      { method: 'POST', headers: { Authorization: bearer(userA.accessToken) } },
    );
    expect(res.status).toBe(404);
  });

  // ─── POST /cost-profiles/:id/restore — 404 for cross-org ───────────────────

  it("Org A user gets 404 when restoring Org B's profile and Org B's links survive a REMOVE", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const { orgB, profile: profileB } = await seedOrgBProfile();
    const productB = await createProduct(orgB.id, profileB.storeId);
    const variantB = await createProductVariant(orgB.id, profileB.storeId, productB.id);
    await prisma.productVariantCostProfile.create({
      data: { organizationId: orgB.id, profileId: profileB.id, productVariantId: variantB.id },
    });

    // First archive Org B's profile (as Prisma, bypassing RLS)
    await prisma.costProfile.update({
      where: { id: profileB.id, organizationId: orgB.id },
      data: { archivedAt: new Date() },
    });

    const res = await app.request(
      `/v1/organizations/${orgA.id}/cost-profiles/${profileB.id}/restore`,
      {
        method: 'POST',
        headers: { Authorization: bearer(userA.accessToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ links: 'REMOVE' }),
      },
    );
    expect(res.status).toBe(404);
    const err: { code?: string } = await res.json();
    expect(err.code).toBe('COST_PROFILE_NOT_FOUND');

    // Org B's profile stays archived and keeps its link.
    const stored = await prisma.costProfile.findUniqueOrThrow({ where: { id: profileB.id } });
    expect(stored.archivedAt).not.toBeNull();
    expect(
      await prisma.productVariantCostProfile.count({ where: { profileId: profileB.id } }),
    ).toBe(1);
    expect(await prisma.costLinkRemoval.count({ where: { profileId: profileB.id } })).toBe(0);
  });

  it("Org A user gets 404, never 409, when restoring Org B's active profile and Org B's links survive a REMOVE", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const { orgB, profile: profileB } = await seedOrgBProfile();
    const productB = await createProduct(orgB.id, profileB.storeId);
    const variantB = await createProductVariant(orgB.id, profileB.storeId, productB.id);
    await prisma.productVariantCostProfile.create({
      data: { organizationId: orgB.id, profileId: profileB.id, productVariantId: variantB.id },
    });

    const restoreRemove = (profileId: string): Promise<Response> =>
      Promise.resolve(
        app.request(`/v1/organizations/${orgA.id}/cost-profiles/${profileId}/restore`, {
          method: 'POST',
          headers: {
            Authorization: bearer(userA.accessToken),
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ links: 'REMOVE' }),
        }),
      );

    // Org B's profile was never archived: the answer is the cross-org 404, not the 409.
    const res = await restoreRemove(profileB.id);
    expect(res.status).toBe(404);
    const err: { code?: string; changedVariantCount?: number } = await res.json();
    expect(err.code).toBe('COST_PROFILE_NOT_FOUND');
    expect(err.changedVariantCount).toBeUndefined();

    // Org B's profile stays active with its one version, and keeps its link.
    const stored = await prisma.costProfile.findUniqueOrThrow({ where: { id: profileB.id } });
    expect(stored.archivedAt).toBeNull();
    expect(await prisma.costProfileVersion.count({ where: { profileId: profileB.id } })).toBe(1);
    expect(
      await prisma.productVariantCostProfile.count({ where: { profileId: profileB.id } }),
    ).toBe(1);
    expect(await prisma.costLinkRemoval.count({ where: { profileId: profileB.id } })).toBe(0);

    // Positive control: Org A's own active profile is found and refused as not archived.
    const storeA = await createStore(orgA.id);
    const profileA = await createCostProfile(orgA.id, { storeId: storeA.id });
    const own = await restoreRemove(profileA.id);
    expect(own.status).toBe(409);
    const ownErr: { code?: string } = await own.json();
    expect(ownErr.code).toBe('COST_PROFILE_NOT_ARCHIVED');
  });

  // ─── GET /cost-profiles/:id/versions — 404 for cross-org ─────────────────────

  it("Org A user gets 404 when listing Org B's profile versions", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const { profile: profileB } = await seedOrgBProfile();

    const res = await app.request(
      `/v1/organizations/${orgA.id}/cost-profiles/${profileB.id}/versions`,
      { headers: { Authorization: bearer(userA.accessToken) } },
    );
    expect(res.status).toBe(404);
  });

  it("Org A's version history never names a user who belongs only to Org B", async () => {
    const { userA, orgA } = await setupOrgAUser();
    const orgB = await createOrganization();
    const outsider = await createUserProfile({ fullName: 'Org B Only' });
    await createMembership(orgB.id, outsider.id, 'OWNER');
    const profileA = await createCostProfile(orgA.id, { seedVersion: false });
    await prisma.costProfileVersion.create({
      data: {
        profileId: profileA.id,
        organizationId: orgA.id,
        version: 1,
        name: profileA.name,
        type: profileA.type,
        amountGross: profileA.amountGross,
        vatRate: profileA.vatRate,
        changedFields: [],
        changedBy: outsider.id,
      },
    });

    const res = await app.request(
      `/v1/organizations/${orgA.id}/cost-profiles/${profileA.id}/versions`,
      { headers: { Authorization: bearer(userA.accessToken) } },
    );
    expect(res.status).toBe(200);
    const raw = await res.text();
    const body = VersionListSchema.parse(JSON.parse(raw));
    expect(body.data).toHaveLength(1);
    expect(body.data[0]?.changedBy).toBe(outsider.id);
    expect(body.data[0]?.changedByName).toBeNull();
    expect(body.data[0]?.changedByKind).toBe('FORMER_MEMBER');
    expect(raw).not.toContain('Org B Only');
    expect(raw).not.toContain(outsider.email);
  });

  // ─── Non-member access to Org B routes directly ───────────────────────────────

  it('Org A user gets 403 (not 404) when accessing Org B URL directly (not a member)', async () => {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id);

    const { orgB, profile: profileB } = await seedOrgBProfile();

    // User A is NOT a member of Org B — ensureOrgMember returns 403 before
    // the service gets a chance to run. This is the correct first line of defence.
    const res = await app.request(`/v1/organizations/${orgB.id}/cost-profiles/${profileB.id}`, {
      headers: { Authorization: bearer(userA.accessToken) },
    });
    expect(res.status).toBe(403);
  });
});
