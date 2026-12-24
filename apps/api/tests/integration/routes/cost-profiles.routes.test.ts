import { randomUUID } from 'node:crypto';

import { z } from '@hono/zod-openapi';
import { Decimal } from 'decimal.js';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import {
  CostChargeBasis,
  CostProfileType,
  ProductVariantStatus,
  ProfitRecomputeReason,
} from '@pazarsync/db/enums';
import { COST_PROFILE_NAME_MAX_LENGTH } from '@pazarsync/utils';

import { createApp } from '../../../src/app';
import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { openBusinessDayInstant } from '../../helpers/completed-day';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  COST_FIXTURE_EPOCH,
  createCostProfile,
  createMemberStoreAccess,
  createMembership,
  createOrder,
  createOrderItem,
  createOrganization,
  createProduct,
  createProductVariant,
  createQuickCost,
  createStore,
  createUserProfile,
  type MemberRole,
} from '../../helpers/factories';

// The parts of a 422 body the amount cap tests read (field issues without their meta).
const ValidationProblemSchema = z.object({
  code: z.string(),
  errors: z.array(z.object({ field: z.string(), code: z.string() })).optional(),
});

// The parts of a list body the role filter test reads.
const ProfileListSchema = z.object({
  data: z.array(z.object({ id: z.string(), type: z.string() })),
});

// The parts of a list page the search tests read.
const ProfileSearchPageSchema = z.object({
  data: z.array(z.object({ id: z.string() })),
  meta: z.object({ nextCursor: z.string().nullable() }),
});

// The parts of a list body the attached variant count tests read.
const ProfileCountListSchema = z.object({
  data: z.array(z.object({ id: z.string(), attachedVariantCount: z.number() })),
});

// The parts of a version history body the version name tests read.
const VersionNameListSchema = z.object({
  data: z.array(z.object({ version: z.number(), name: z.string().nullable() })),
});

// The parts of a version history body the changedByName tests read.
const VersionListSchema = z.object({
  data: z.array(
    z.object({
      version: z.number(),
      changedBy: z.string().nullable(),
      changedByName: z.string().nullable(),
      changedByKind: z.string(),
    }),
  ),
});

// The parts of a profile body and of a list or version history body the basis tests read.
const ProfileBasisSchema = z.object({ id: z.string(), chargeBasis: z.string() });
const BasisListSchema = z.object({ data: z.array(z.object({ chargeBasis: z.string() })) });

// The ceiling of the Decimal(12,2) amount column, and the first amount above it.
const AMOUNT_CEILING = '9999999999.99';
const AMOUNT_ABOVE_CEILING = '10000000000.00';

describe('Cost profile routes', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  // ─── Shared seed helper ─────────────────────────────────────────────────────

  // Cost profiles are store-scoped. Tests that assert list results pass an
  // explicit storeId so the seed lands in the store they query; the rest fetch
  // the profile by id and don't care which store it belongs to, so a throwaway
  // store is auto-created here.
  async function seedProfile(
    orgId: string,
    opts: { storeId?: string; name?: string; vatRate?: number; note?: string } = {},
  ) {
    const storeId = opts.storeId ?? (await createStore(orgId)).id;
    return prisma.costProfile.create({
      data: {
        organizationId: orgId,
        storeId,
        name: opts.name ?? 'Test COGS',
        type: 'COGS',
        amountGross: new Decimal('25.50'),
        vatRate: opts.vatRate ?? 18,
        note: opts.note ?? null,
      },
    });
  }

  // ─── GET /v1/organizations/:orgId/cost-profiles ─────────────────────────────

  describe('GET /v1/organizations/:orgId/cost-profiles', () => {
    it('returns 401 without a token', async () => {
      const org = await createOrganization();
      const res = await app.request(`/v1/organizations/${org.id}/cost-profiles`);
      expect(res.status).toBe(401);
    });

    it('returns 403 when not a member', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      // storeId is a required query param; a non-member is rejected at the
      // membership gate (403) before the store existence check, so any valid
      // uuid works.
      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=11111111-1111-4111-8111-111111111111`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(403);
    });

    it('returns an empty list for a store with no profiles', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: unknown[]; meta: { nextCursor: string | null } };
      expect(body.data).toEqual([]);
      expect(body.meta.nextCursor).toBeNull();
    });

    it('returns active profiles and excludes archived ones by default', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      await seedProfile(org.id, { storeId: store.id, name: 'Active COGS' });
      const archived = await seedProfile(org.id, { storeId: store.id, name: 'Archived COGS' });
      await prisma.costProfile.update({
        where: { id: archived.id },
        data: { archivedAt: new Date() },
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { name: string }[] };
      expect(body.data).toHaveLength(1);
      expect(body.data[0]?.name).toBe('Active COGS');
    });

    it('scopes the list to the storeId query — excludes other stores in the org', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const storeA = await createStore(org.id);
      const storeB = await createStore(org.id);

      await seedProfile(org.id, { storeId: storeA.id, name: 'Store A COGS' });
      await seedProfile(org.id, { storeId: storeB.id, name: 'Store B COGS' });

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=${storeA.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { name: string }[] };
      // Only store A's profile — store B's is another store's data.
      expect(body.data).toHaveLength(1);
      expect(body.data[0]?.name).toBe('Store A COGS');
    });

    it('filters by role: type=OTHER lists the extra expense profiles and not the COGS one', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      await createCostProfile(org.id, { storeId: store.id, type: CostProfileType.COGS });
      const extraA = await createCostProfile(org.id, {
        storeId: store.id,
        type: CostProfileType.OTHER,
      });
      const extraB = await createCostProfile(org.id, {
        storeId: store.id,
        type: CostProfileType.OTHER,
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}&type=${CostProfileType.OTHER}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = ProfileListSchema.parse(await res.json());
      expect(body.data.map((profile) => profile.id).sort()).toEqual([extraA.id, extraB.id].sort());
      expect(body.data.every((profile) => profile.type === CostProfileType.OTHER)).toBe(true);
    });

    it('finds İp by ip, IŞIK by ışık and Şapka by şapka', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const dottedI = await seedProfile(org.id, { storeId: store.id, name: 'İp' });
      const capitalI = await seedProfile(org.id, { storeId: store.id, name: 'IŞIK' });
      const cedilla = await seedProfile(org.id, { storeId: store.id, name: 'Şapka' });

      const cases = [
        { q: 'ip', id: dottedI.id },
        { q: 'ışık', id: capitalI.id },
        { q: 'şapka', id: cedilla.id },
      ];
      for (const { q, id } of cases) {
        const res = await app.request(
          `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}&q=${encodeURIComponent(q)}`,
          { headers: { Authorization: bearer(user.accessToken) } },
        );
        expect(res.status).toBe(200);
        const body = ProfileSearchPageSchema.parse(await res.json());
        expect(body.data.map((profile) => profile.id)).toEqual([id]);
      }
    });

    it('a percent sign matches only a literal percent', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const percent = await seedProfile(org.id, { storeId: store.id, name: '%10 indirim' });
      await seedProfile(org.id, { storeId: store.id, name: 'A10 kutu' });

      // A raw `%10` in a URL decodes to the control character U+0010, so the term is
      // encoded (`q=%2510`) to reach the server as a percent sign.
      const percentRes = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}&q=${encodeURIComponent('%10')}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(percentRes.status).toBe(200);
      const percentBody = ProfileSearchPageSchema.parse(await percentRes.json());
      expect(percentBody.data.map((profile) => profile.id)).toEqual([percent.id]);

      const underscoreRes = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}&q=_10`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(underscoreRes.status).toBe(200);
      const underscoreBody = ProfileSearchPageSchema.parse(await underscoreRes.json());
      expect(underscoreBody.data).toEqual([]);
    });

    it('cursor paging keeps the search', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const flags = [
        await seedProfile(org.id, { storeId: store.id, name: 'Bayrak A' }),
        await seedProfile(org.id, { storeId: store.id, name: 'Bayrak B' }),
        await seedProfile(org.id, { storeId: store.id, name: 'Bayrak C' }),
      ];
      await seedProfile(org.id, { storeId: store.id, name: 'Kutu' });

      const listUrl = `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}&q=bayrak&limit=2`;
      const firstRes = await app.request(listUrl, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(firstRes.status).toBe(200);
      const first = ProfileSearchPageSchema.parse(await firstRes.json());
      expect(first.data).toHaveLength(2);
      expect(first.meta.nextCursor).not.toBeNull();

      const secondRes = await app.request(
        `${listUrl}&cursor=${encodeURIComponent(first.meta.nextCursor ?? '')}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(secondRes.status).toBe(200);
      const second = ProfileSearchPageSchema.parse(await secondRes.json());
      expect(second.data).toHaveLength(1);
      expect(second.meta.nextCursor).toBeNull();

      const listedIds = [...first.data, ...second.data].map((profile) => profile.id).sort();
      expect(listedIds).toEqual(flags.map((profile) => profile.id).sort());
    });

    it('the profile named exactly as typed comes first, once, whatever its age', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const exact = await seedProfile(org.id, { storeId: store.id, name: 'Bayrak' });
      const newer = [
        await seedProfile(org.id, { storeId: store.id, name: 'Bayrak A' }),
        await seedProfile(org.id, { storeId: store.id, name: 'Bayrak B' }),
        await seedProfile(org.id, { storeId: store.id, name: 'Bayrak C' }),
      ];

      const listUrl = `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}&q=BAYRAK&limit=2`;
      const headers = { Authorization: bearer(user.accessToken) };
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const res: Response = await app.request(
          cursor === null ? listUrl : `${listUrl}&cursor=${encodeURIComponent(cursor)}`,
          { headers },
        );
        expect(res.status).toBe(200);
        const page = ProfileSearchPageSchema.parse(await res.json());
        expect(page.data.length).toBeLessThanOrEqual(2);
        seen.push(...page.data.map((profile) => profile.id));
        cursor = page.meta.nextCursor;
      } while (cursor !== null);

      expect(seen[0]).toBe(exact.id);
      expect([...seen].sort()).toEqual([exact, ...newer].map((profile) => profile.id).sort());
    });

    it('a name saved with combining marks is found by the typed letters', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const name = 'İp Şapka'.normalize('NFD');
      const profile = await seedProfile(org.id, { storeId: store.id, name });

      for (const q of ['ip', 'şapka', name]) {
        const res = await app.request(
          `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}&q=${encodeURIComponent(q)}`,
          { headers: { Authorization: bearer(user.accessToken) } },
        );
        expect(res.status).toBe(200);
        const page = ProfileSearchPageSchema.parse(await res.json());
        expect(page.data.map((row) => row.id)).toEqual([profile.id]);
      }
    });

    it('a search of only spaces is a 422', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}&q=%20%20`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(422);
      const body = ValidationProblemSchema.parse(await res.json());
      expect(body.code).toBe('VALIDATION_ERROR');
    });

    it('a search as long as the longest allowed name finds that profile', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const longestName = 'Bayrak 100x150 '.padEnd(COST_PROFILE_NAME_MAX_LENGTH, 'x');
      const longest = await seedProfile(org.id, { storeId: store.id, name: longestName });

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}&q=${encodeURIComponent(longestName)}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = ProfileSearchPageSchema.parse(await res.json());
      expect(body.data.map((profile) => profile.id)).toEqual([longest.id]);

      const tooLongRes = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}&q=${encodeURIComponent(`${longestName}x`)}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(tooLongRes.status).toBe(422);
    });

    it('attachedVariantCount counts the listed variants: a profile linked to a listed variant and to a delisted one counts 1; an unlinked profile counts 0; an archived variant link does not count', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const product = await createProduct(org.id, store.id);
      const listed = await createProductVariant(org.id, store.id, product.id);
      const delisted = await createProductVariant(org.id, store.id, product.id);
      await prisma.productVariant.update({
        where: { id: delisted.id },
        data: { delistedAt: new Date() },
      });
      const archived = await createProductVariant(org.id, store.id, product.id);
      await prisma.productVariant.update({
        where: { id: archived.id },
        data: { status: ProductVariantStatus.ARCHIVED },
      });

      const linked = await seedProfile(org.id, { storeId: store.id, name: 'Linked' });
      const archivedOnly = await seedProfile(org.id, { storeId: store.id, name: 'Archived only' });
      const unlinked = await seedProfile(org.id, { storeId: store.id, name: 'Unlinked' });
      await prisma.productVariantCostProfile.createMany({
        data: [
          { organizationId: org.id, productVariantId: listed.id, profileId: linked.id },
          { organizationId: org.id, productVariantId: delisted.id, profileId: linked.id },
          { organizationId: org.id, productVariantId: archived.id, profileId: archivedOnly.id },
        ],
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = ProfileCountListSchema.parse(await res.json());
      const countOf = new Map(body.data.map((row) => [row.id, row.attachedVariantCount]));
      expect(countOf).toEqual(
        new Map([
          [linked.id, 1],
          [archivedOnly.id, 0],
          [unlinked.id, 0],
        ]),
      );
    });

    it('a search counts the variants of the exactly named profile and of the rest', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const product = await createProduct(org.id, store.id);
      const first = await createProductVariant(org.id, store.id, product.id);
      const second = await createProductVariant(org.id, store.id, product.id);
      const exact = await seedProfile(org.id, { storeId: store.id, name: 'Bayrak' });
      const partial = await seedProfile(org.id, { storeId: store.id, name: 'Bayrak A' });
      await prisma.productVariantCostProfile.createMany({
        data: [
          { organizationId: org.id, productVariantId: first.id, profileId: exact.id },
          { organizationId: org.id, productVariantId: second.id, profileId: exact.id },
          { organizationId: org.id, productVariantId: first.id, profileId: partial.id },
        ],
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles?storeId=${store.id}&q=bayrak`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = ProfileCountListSchema.parse(await res.json());
      expect(body.data).toEqual([
        { id: exact.id, attachedVariantCount: 2 },
        { id: partial.id, attachedVariantCount: 1 },
      ]);
    });
  });

  // ─── POST /v1/organizations/:orgId/cost-profiles ────────────────────────────

  describe('POST /v1/organizations/:orgId/cost-profiles', () => {
    it('creates a profile and returns 201', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const res = await app.request(`/v1/organizations/${org.id}/cost-profiles`, {
        method: 'POST',
        headers: {
          Authorization: bearer(user.accessToken),
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          storeId: store.id,
          name: 'Flag 100x150',
          type: 'COGS',
          amountGross: '25.50',
          vatRate: 18,
        }),
      });
      expect(res.status).toBe(201);
      const body = (await res.json()) as { id: string; name: string; amountGross: string };
      expect(body.name).toBe('Flag 100x150');
      expect(body.amountGross).toBe('25.5');

      // Verify version was seeded
      const versions = await prisma.costProfileVersion.findMany({
        where: { profileId: body.id },
      });
      expect(versions).toHaveLength(1);
      expect(versions[0]?.version).toBe(1);
      expect(versions[0]?.changedFields).toEqual([]);
    });

    it('returns 409 when name is already taken', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const createBody = JSON.stringify({
        storeId: store.id,
        name: 'Duplicate',
        type: 'OTHER',
        amountGross: '10.00',
      });

      const first = await app.request(`/v1/organizations/${org.id}/cost-profiles`, {
        method: 'POST',
        headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
        body: createBody,
      });
      expect(first.status).toBe(201);

      const second = await app.request(`/v1/organizations/${org.id}/cost-profiles`, {
        method: 'POST',
        headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
        body: createBody,
      });
      expect(second.status).toBe(409);
      const err = (await second.json()) as { code: string };
      expect(err.code).toBe('COST_PROFILE_NAME_TAKEN');
    });

    describe('amount cap (Decimal(12,2) ceiling)', () => {
      async function postProfile(amountGross: string): Promise<{ res: Response; orgId: string }> {
        const user = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, user.id);
        const store = await createStore(org.id);
        const res = await app.request(`/v1/organizations/${org.id}/cost-profiles`, {
          method: 'POST',
          headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            storeId: store.id,
            name: 'Capped COGS',
            type: 'COGS',
            amountGross,
            vatRate: 18,
          }),
        });
        return { res, orgId: org.id };
      }

      it('an amount above the ceiling is a 422 AMOUNT_TOO_LARGE on amountGross and writes nothing', async () => {
        const { res, orgId } = await postProfile(AMOUNT_ABOVE_CEILING);

        expect(res.status).toBe(422);
        const body = ValidationProblemSchema.parse(await res.json());
        expect(body.code).toBe('VALIDATION_ERROR');
        expect(body.errors).toEqual([{ field: 'amountGross', code: 'AMOUNT_TOO_LARGE' }]);
        expect(await prisma.costProfile.count({ where: { organizationId: orgId } })).toBe(0);
      });

      it('the ceiling itself is stored', async () => {
        const { res, orgId } = await postProfile(AMOUNT_CEILING);

        expect(res.status).toBe(201);
        const stored = await prisma.costProfile.findFirstOrThrow({
          where: { organizationId: orgId },
        });
        expect(stored.amountGross.toString()).toBe(AMOUNT_CEILING);
      });

      it('a malformed amount is a 422 AMOUNT_INVALID_FORMAT only, never a 500', async () => {
        const { res, orgId } = await postProfile('abc');

        expect(res.status).toBe(422);
        const body = ValidationProblemSchema.parse(await res.json());
        expect(body.code).toBe('VALIDATION_ERROR');
        expect(body.errors).toEqual([{ field: 'amountGross', code: 'AMOUNT_INVALID_FORMAT' }]);
        expect(await prisma.costProfile.count({ where: { organizationId: orgId } })).toBe(0);
      });
    });

    describe('charge basis', () => {
      async function postProfile(
        input: Record<string, unknown>,
      ): Promise<{ res: Response; orgId: string }> {
        const user = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, user.id);
        const store = await createStore(org.id);
        const res = await app.request(`/v1/organizations/${org.id}/cost-profiles`, {
          method: 'POST',
          headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            storeId: store.id,
            name: 'Shipping bag',
            amountGross: '4.00',
            vatRate: 20,
            ...input,
          }),
        });
        return { res, orgId: org.id };
      }

      /** The basis stored on the profile row and on each of its versions, oldest first. */
      async function storedBases(
        profileId: string,
      ): Promise<{ profile: CostChargeBasis; versions: CostChargeBasis[] }> {
        const stored = await prisma.costProfile.findUniqueOrThrow({
          where: { id: profileId },
          include: { versions: { orderBy: { version: 'asc' } } },
        });
        return {
          profile: stored.chargeBasis,
          versions: stored.versions.map((version) => version.chargeBasis),
        };
      }

      it('create without chargeBasis stores PER_UNIT on the profile and on version 1', async () => {
        const { res } = await postProfile({ type: CostProfileType.OTHER });

        expect(res.status).toBe(201);
        const body = ProfileBasisSchema.parse(await res.json());
        expect(body.chargeBasis).toBe(CostChargeBasis.PER_UNIT);
        expect(await storedBases(body.id)).toEqual({
          profile: CostChargeBasis.PER_UNIT,
          versions: [CostChargeBasis.PER_UNIT],
        });
      });

      it('an extra expense with PER_ORDER stores it on the profile and on version 1', async () => {
        const { res } = await postProfile({
          type: CostProfileType.OTHER,
          chargeBasis: CostChargeBasis.PER_ORDER,
        });

        expect(res.status).toBe(201);
        const body = ProfileBasisSchema.parse(await res.json());
        expect(body.chargeBasis).toBe(CostChargeBasis.PER_ORDER);
        expect(await storedBases(body.id)).toEqual({
          profile: CostChargeBasis.PER_ORDER,
          versions: [CostChargeBasis.PER_ORDER],
        });
      });

      it('a product cost with PER_ORDER is a 422 on chargeBasis and writes nothing', async () => {
        const { res, orgId } = await postProfile({
          type: CostProfileType.COGS,
          chargeBasis: CostChargeBasis.PER_ORDER,
        });

        expect(res.status).toBe(422);
        const body = ValidationProblemSchema.parse(await res.json());
        expect(body.code).toBe('VALIDATION_ERROR');
        expect(body.errors).toEqual([
          { field: 'chargeBasis', code: 'CHARGE_BASIS_ONLY_FOR_EXTRA_EXPENSE' },
        ]);
        expect(await prisma.costProfile.count({ where: { organizationId: orgId } })).toBe(0);
        expect(await prisma.costProfileVersion.count({ where: { organizationId: orgId } })).toBe(0);
      });

      it('a product cost with PER_UNIT is accepted', async () => {
        const { res } = await postProfile({
          type: CostProfileType.COGS,
          chargeBasis: CostChargeBasis.PER_UNIT,
        });

        expect(res.status).toBe(201);
        const body = ProfileBasisSchema.parse(await res.json());
        expect(body.chargeBasis).toBe(CostChargeBasis.PER_UNIT);
      });
    });
  });

  // ─── GET /v1/organizations/:orgId/cost-profiles/:id ─────────────────────────

  describe('GET /v1/organizations/:orgId/cost-profiles/:id', () => {
    it('returns 200 with the profile', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const profile = await seedProfile(org.id);

      const res = await app.request(`/v1/organizations/${org.id}/cost-profiles/${profile.id}`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { id: string };
      expect(body.id).toBe(profile.id);
    });

    it('returns 404 for unknown id', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles/00000000-0000-0000-0000-000000000000`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(404);
      const err = (await res.json()) as { code: string };
      expect(err.code).toBe('COST_PROFILE_NOT_FOUND');
    });
  });

  // ─── PATCH /v1/organizations/:orgId/cost-profiles/:id ───────────────────────

  describe('PATCH /v1/organizations/:orgId/cost-profiles/:id', () => {
    it('updates fields and returns 200', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const profile = await seedProfile(org.id);

      const res = await app.request(`/v1/organizations/${org.id}/cost-profiles/${profile.id}`, {
        method: 'PATCH',
        headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Updated Name', vatRate: 20 }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { name: string; vatRate: number };
      expect(body.name).toBe('Updated Name');
      expect(body.vatRate).toBe(20);
    });

    it('keeps the stored VAT rate when the PATCH does not send one', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const profile = await seedProfile(org.id, { vatRate: 20 });
      const url = `/v1/organizations/${org.id}/cost-profiles/${profile.id}`;
      const headers = {
        Authorization: bearer(user.accessToken),
        'Content-Type': 'application/json',
      };

      const amountRes = await app.request(url, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ amountGross: '30.00' }),
      });
      expect(amountRes.status).toBe(200);
      expect(await amountRes.json()).toMatchObject({ amountGross: '30', vatRate: 20 });

      const nameRes = await app.request(url, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ name: 'Renamed COGS' }),
      });
      expect(nameRes.status).toBe(200);
      expect(await nameRes.json()).toMatchObject({ name: 'Renamed COGS', vatRate: 20 });

      const stored = await prisma.costProfile.findUniqueOrThrow({ where: { id: profile.id } });
      expect(stored.vatRate.toString()).toBe('20');
      expect(stored.amountGross.toString()).toBe('30');

      // Both versions pin the kept rate and neither records a VAT change.
      const versions = await prisma.costProfileVersion.findMany({
        where: { profileId: profile.id },
        orderBy: { version: 'asc' },
      });
      expect(versions).toHaveLength(2);
      for (const version of versions) {
        expect(version.vatRate.toString()).toBe('20');
        expect(version.changedFields).not.toContain('vatRate');
      }
      expect(versions[0]?.changedFields).toEqual(['amountGross']);
      expect(versions[1]?.changedFields).toEqual(['name']);
    });

    it('a PATCH equal to the saved profile answers 200, writes no version, queues no recompute and keeps updatedAt', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const profile = await seedProfile(org.id);
      // An attached variant with a non-final order: any real change queues its recompute.
      const product = await createProduct(org.id, profile.storeId);
      const variant = await createProductVariant(org.id, profile.storeId, product.id);
      await prisma.productVariantCostProfile.create({
        data: { organizationId: org.id, profileId: profile.id, productVariantId: variant.id },
      });
      const order = await createOrder(org.id, profile.storeId);
      await createOrderItem(order.id, org.id, { productVariantId: variant.id });
      const url = `/v1/organizations/${org.id}/cost-profiles/${profile.id}`;
      const headers = {
        Authorization: bearer(user.accessToken),
        'Content-Type': 'application/json',
      };
      const versionsBefore = await prisma.costProfileVersion.count({
        where: { profileId: profile.id },
      });

      // The body the web sends for an untouched save: every field, the name padded and no note.
      const res = await app.request(url, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          name: ' Test COGS ',
          type: 'COGS',
          amountGross: '25.50',
          vatRate: 18,
          note: null,
        }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        name: 'Test COGS',
        amountGross: '25.5',
        vatRate: 18,
        note: null,
      });
      expect(await prisma.costProfileVersion.count({ where: { profileId: profile.id } })).toBe(
        versionsBefore,
      );
      expect(
        await prisma.profitRecomputeRequest.findUnique({ where: { orderId: order.id } }),
      ).toBeNull();
      const stored = await prisma.costProfile.findUniqueOrThrow({ where: { id: profile.id } });
      expect(stored.updatedAt).toEqual(profile.updatedAt);
      expect(stored.updatedBy).toBe(profile.updatedBy);

      // A real change on the same profile still writes a version and queues the recompute.
      const changedRes = await app.request(url, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({ amountGross: '26.00' }),
      });
      expect(changedRes.status).toBe(200);
      expect(await prisma.costProfileVersion.count({ where: { profileId: profile.id } })).toBe(
        versionsBefore + 1,
      );
      expect(
        await prisma.profitRecomputeRequest.findUnique({ where: { orderId: order.id } }),
      ).not.toBeNull();
    });

    it('a null note clears the saved note and writes one version that records the note', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const profile = await seedProfile(org.id, { note: 'Fabric and sewing' });

      const res = await app.request(`/v1/organizations/${org.id}/cost-profiles/${profile.id}`, {
        method: 'PATCH',
        headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: null }),
      });

      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ note: null });
      const stored = await prisma.costProfile.findUniqueOrThrow({ where: { id: profile.id } });
      expect(stored.note).toBeNull();
      const versions = await prisma.costProfileVersion.findMany({
        where: { profileId: profile.id },
      });
      expect(versions).toHaveLength(1);
      expect(versions[0]?.changedFields).toEqual(['note']);
      expect(versions[0]?.note).toBeNull();
    });

    it('a null note against a stored empty note is no change: 200 and no new version', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const profile = await seedProfile(org.id, { note: '' });
      const versionsBefore = await prisma.costProfileVersion.count({
        where: { profileId: profile.id },
      });

      const res = await app.request(`/v1/organizations/${org.id}/cost-profiles/${profile.id}`, {
        method: 'PATCH',
        headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ note: null }),
      });

      expect(res.status).toBe(200);
      expect(await prisma.costProfileVersion.count({ where: { profileId: profile.id } })).toBe(
        versionsBefore,
      );
      const stored = await prisma.costProfile.findUniqueOrThrow({ where: { id: profile.id } });
      expect(stored.updatedAt).toEqual(profile.updatedAt);
    });

    it('an amount above the ceiling is a 422 AMOUNT_TOO_LARGE on amountGross and changes nothing', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const profile = await seedProfile(org.id);
      const versionsBefore = await prisma.costProfileVersion.count({
        where: { profileId: profile.id },
      });

      const res = await app.request(`/v1/organizations/${org.id}/cost-profiles/${profile.id}`, {
        method: 'PATCH',
        headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountGross: AMOUNT_ABOVE_CEILING }),
      });

      expect(res.status).toBe(422);
      const body = ValidationProblemSchema.parse(await res.json());
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(body.errors).toEqual([{ field: 'amountGross', code: 'AMOUNT_TOO_LARGE' }]);
      const stored = await prisma.costProfile.findUniqueOrThrow({ where: { id: profile.id } });
      expect(stored.amountGross.toString()).toBe(profile.amountGross.toString());
      expect(await prisma.costProfileVersion.count({ where: { profileId: profile.id } })).toBe(
        versionsBefore,
      );
    });

    // A role is fixed at creation: the update request has no type field, so a type
    // sent in a PATCH body is stripped and never reaches the row or a version.
    describe('the role is fixed', () => {
      async function patchProfile(
        accessToken: string,
        orgId: string,
        profileId: string,
        body: Record<string, unknown>,
      ): Promise<Response> {
        return app.request(`/v1/organizations/${orgId}/cost-profiles/${profileId}`, {
          method: 'PATCH',
          headers: { Authorization: bearer(accessToken), 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
      }

      it('a PATCH that sends type OTHER on a COGS profile answers 200 with type COGS and writes no row update and no version', async () => {
        const user = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, user.id);
        const cogs = await createCostProfile(org.id, { type: CostProfileType.COGS });

        const res = await patchProfile(user.accessToken, org.id, cogs.id, {
          type: CostProfileType.OTHER,
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ type: CostProfileType.COGS });
        const stored = await prisma.costProfile.findUniqueOrThrow({ where: { id: cogs.id } });
        expect(stored.type).toBe(CostProfileType.COGS);
        expect(stored.amountGross.toString()).toBe(cogs.amountGross.toString());
        expect(stored.updatedAt).toEqual(cogs.updatedAt);
        expect(await prisma.costProfileVersion.count({ where: { profileId: cogs.id } })).toBe(1);
      });

      it('a PATCH that sends type with a changed amount applies the amount, keeps the type and writes one version of amountGross', async () => {
        const user = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, user.id);
        const cogs = await createCostProfile(org.id, { type: CostProfileType.COGS });

        const res = await patchProfile(user.accessToken, org.id, cogs.id, {
          type: CostProfileType.OTHER,
          amountGross: '99.00',
        });

        expect(res.status).toBe(200);
        expect(await res.json()).toMatchObject({ type: CostProfileType.COGS, amountGross: '99' });
        const stored = await prisma.costProfile.findUniqueOrThrow({ where: { id: cogs.id } });
        expect(stored.type).toBe(CostProfileType.COGS);
        const versions = await prisma.costProfileVersion.findMany({
          where: { profileId: cogs.id },
          orderBy: { version: 'asc' },
        });
        expect(versions).toHaveLength(2);
        expect(versions[1]?.type).toBe(CostProfileType.COGS);
        expect(versions[1]?.changedFields).toEqual(['amountGross']);
      });

      it('a POST with a retired type answers 422 VALIDATION_ERROR with an issue on type and creates nothing', async () => {
        const user = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, user.id);
        const store = await createStore(org.id);

        const res = await app.request(`/v1/organizations/${org.id}/cost-profiles`, {
          method: 'POST',
          headers: { Authorization: bearer(user.accessToken), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            storeId: store.id,
            name: 'Retired type',
            type: 'PACKAGING',
            amountGross: '10.00',
          }),
        });

        expect(res.status).toBe(422);
        const body = ValidationProblemSchema.parse(await res.json());
        expect(body.code).toBe('VALIDATION_ERROR');
        expect((body.errors ?? []).map((issue) => issue.field)).toEqual(['type']);
        expect(await prisma.costProfile.count({ where: { organizationId: org.id } })).toBe(0);
      });

      it('accepts a COGS PATCH without a type, and one that keeps the COGS type, with 200', async () => {
        const user = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, user.id);
        const cogs = await createCostProfile(org.id, { type: CostProfileType.COGS });

        const amountRes = await patchProfile(user.accessToken, org.id, cogs.id, {
          amountGross: '30.00',
        });
        expect(amountRes.status).toBe(200);
        expect(await amountRes.json()).toMatchObject({
          type: CostProfileType.COGS,
          amountGross: '30',
        });

        const sameTypeRes = await patchProfile(user.accessToken, org.id, cogs.id, {
          type: CostProfileType.COGS,
        });
        expect(sameTypeRes.status).toBe(200);
        expect(await sameTypeRes.json()).toMatchObject({ type: CostProfileType.COGS });
      });
    });

    describe('charge basis', () => {
      interface BasisFixture {
        accessToken: string;
        orgId: string;
        profileId: string;
        openOrderId: string;
        finalOrderId: string;
      }

      /**
       * A profile (one version) linked to a variant that a non-final and a final order
       * carry, and nothing queued.
       */
      async function seedLinkedProfile(
        type: CostProfileType,
        chargeBasis: CostChargeBasis,
      ): Promise<BasisFixture> {
        const user = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, user.id);
        const store = await createStore(org.id);
        const profile = await createCostProfile(org.id, { storeId: store.id, type, chargeBasis });
        const product = await createProduct(org.id, store.id);
        const variant = await createProductVariant(org.id, store.id, product.id);
        await prisma.productVariantCostProfile.create({
          data: { organizationId: org.id, profileId: profile.id, productVariantId: variant.id },
        });
        const open = await createOrder(org.id, store.id);
        const final = await createOrder(org.id, store.id, { sellerInputsFinalAt: new Date() });
        for (const order of [open, final]) {
          await createOrderItem(order.id, org.id, { productVariantId: variant.id });
        }
        return {
          accessToken: user.accessToken,
          orgId: org.id,
          profileId: profile.id,
          openOrderId: open.id,
          finalOrderId: final.id,
        };
      }

      function patch(fixture: BasisFixture, body: Record<string, unknown>): Promise<Response> {
        return Promise.resolve(
          app.request(`/v1/organizations/${fixture.orgId}/cost-profiles/${fixture.profileId}`, {
            method: 'PATCH',
            headers: {
              Authorization: bearer(fixture.accessToken),
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(body),
          }),
        );
      }

      async function versionsOf(
        profileId: string,
      ): Promise<{ chargeBasis: CostChargeBasis; changedFields: string[] }[]> {
        return prisma.costProfileVersion.findMany({
          where: { profileId },
          orderBy: { version: 'asc' },
          select: { chargeBasis: true, changedFields: true },
        });
      }

      it('a basis-only change writes one version with changedFields chargeBasis and queues the open orders, no final order', async () => {
        const fixture = await seedLinkedProfile(CostProfileType.OTHER, CostChargeBasis.PER_UNIT);

        const res = await patch(fixture, { chargeBasis: CostChargeBasis.PER_ORDER });

        expect(res.status).toBe(200);
        expect(ProfileBasisSchema.parse(await res.json()).chargeBasis).toBe(
          CostChargeBasis.PER_ORDER,
        );
        const stored = await prisma.costProfile.findUniqueOrThrow({
          where: { id: fixture.profileId },
        });
        expect(stored.chargeBasis).toBe(CostChargeBasis.PER_ORDER);
        expect(await versionsOf(fixture.profileId)).toEqual([
          { chargeBasis: CostChargeBasis.PER_UNIT, changedFields: [] },
          { chargeBasis: CostChargeBasis.PER_ORDER, changedFields: ['chargeBasis'] },
        ]);
        const queued = await prisma.profitRecomputeRequest.findMany({
          select: { orderId: true, reason: true },
        });
        expect(queued).toEqual([
          { orderId: fixture.openOrderId, reason: ProfitRecomputeReason.COST_CHANGED },
        ]);
      });

      it('a PATCH without chargeBasis keeps PER_ORDER on the profile and on the new version', async () => {
        const fixture = await seedLinkedProfile(CostProfileType.OTHER, CostChargeBasis.PER_ORDER);

        const res = await patch(fixture, { amountGross: '4.50' });

        expect(res.status).toBe(200);
        expect(ProfileBasisSchema.parse(await res.json()).chargeBasis).toBe(
          CostChargeBasis.PER_ORDER,
        );
        const stored = await prisma.costProfile.findUniqueOrThrow({
          where: { id: fixture.profileId },
        });
        expect(stored.chargeBasis).toBe(CostChargeBasis.PER_ORDER);
        expect(await versionsOf(fixture.profileId)).toEqual([
          { chargeBasis: CostChargeBasis.PER_ORDER, changedFields: [] },
          { chargeBasis: CostChargeBasis.PER_ORDER, changedFields: ['amountGross'] },
        ]);
      });

      it('the same basis again writes no version and queues nothing', async () => {
        const fixture = await seedLinkedProfile(CostProfileType.OTHER, CostChargeBasis.PER_ORDER);

        const res = await patch(fixture, { chargeBasis: CostChargeBasis.PER_ORDER });

        expect(res.status).toBe(200);
        expect(await versionsOf(fixture.profileId)).toHaveLength(1);
        expect(await prisma.profitRecomputeRequest.count()).toBe(0);
      });

      it('PER_ORDER on a product cost is a 422 on chargeBasis and changes nothing, whatever else the PATCH sends', async () => {
        const fixture = await seedLinkedProfile(CostProfileType.COGS, CostChargeBasis.PER_UNIT);
        const before = await prisma.costProfile.findUniqueOrThrow({
          where: { id: fixture.profileId },
        });

        // A type in the body is stripped, so it cannot open the way for the basis.
        const res = await patch(fixture, {
          type: CostProfileType.OTHER,
          amountGross: '99.00',
          chargeBasis: CostChargeBasis.PER_ORDER,
        });

        expect(res.status).toBe(422);
        const body = ValidationProblemSchema.parse(await res.json());
        expect(body.code).toBe('VALIDATION_ERROR');
        expect(body.errors).toEqual([
          { field: 'chargeBasis', code: 'CHARGE_BASIS_ONLY_FOR_EXTRA_EXPENSE' },
        ]);
        expect(
          await prisma.costProfile.findUniqueOrThrow({ where: { id: fixture.profileId } }),
        ).toEqual(before);
        expect(await versionsOf(fixture.profileId)).toHaveLength(1);
        expect(await prisma.profitRecomputeRequest.count()).toBe(0);
      });

      it('PER_UNIT on a product cost is accepted and is no change', async () => {
        const fixture = await seedLinkedProfile(CostProfileType.COGS, CostChargeBasis.PER_UNIT);

        const res = await patch(fixture, { chargeBasis: CostChargeBasis.PER_UNIT });

        expect(res.status).toBe(200);
        expect(await versionsOf(fixture.profileId)).toHaveLength(1);
      });

      it('the single read, the list, archive, restore and the history return the basis', async () => {
        const fixture = await seedLinkedProfile(CostProfileType.OTHER, CostChargeBasis.PER_ORDER);
        const { storeId } = await prisma.costProfile.findUniqueOrThrow({
          where: { id: fixture.profileId },
        });
        const base = `/v1/organizations/${fixture.orgId}/cost-profiles`;
        const request = async (path: string, method = 'GET'): Promise<unknown> => {
          const res = await app.request(`${base}${path}`, {
            method,
            headers: { Authorization: bearer(fixture.accessToken) },
          });
          expect(res.status, `${method} ${path}`).toBe(200);
          return res.json();
        };

        const single = ProfileBasisSchema.parse(await request(`/${fixture.profileId}`));
        expect(single.chargeBasis).toBe(CostChargeBasis.PER_ORDER);
        const list = BasisListSchema.parse(await request(`?storeId=${storeId}`));
        expect(list.data).toEqual([{ chargeBasis: CostChargeBasis.PER_ORDER }]);

        for (const action of ['archive', 'restore']) {
          const body = await request(`/${fixture.profileId}/${action}`, 'POST');
          expect(ProfileBasisSchema.parse(body).chargeBasis, action).toBe(
            CostChargeBasis.PER_ORDER,
          );
        }

        const changed = await patch(fixture, { chargeBasis: CostChargeBasis.PER_UNIT });
        expect(changed.status).toBe(200);
        const history = BasisListSchema.parse(await request(`/${fixture.profileId}/versions`));
        // Newest first: the basis change, the restore, the archive, the creation.
        expect(history.data.map((version) => version.chargeBasis)).toEqual([
          CostChargeBasis.PER_UNIT,
          CostChargeBasis.PER_ORDER,
          CostChargeBasis.PER_ORDER,
          CostChargeBasis.PER_ORDER,
        ]);
      });
    });
  });

  // ─── POST .../archive ────────────────────────────────────────────────────────

  describe('POST /v1/organizations/:orgId/cost-profiles/:id/archive', () => {
    it('archives the profile and returns 200 with non-null archivedAt', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const profile = await seedProfile(org.id);

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles/${profile.id}/archive`,
        { method: 'POST', headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { archivedAt: string | null };
      expect(body.archivedAt).not.toBeNull();
    });
  });

  // ─── POST .../restore ────────────────────────────────────────────────────────

  describe('POST /v1/organizations/:orgId/cost-profiles/:id/restore', () => {
    // The parts of a restore response the tests read.
    const RestoreResponseSchema = z.object({
      id: z.string(),
      archivedAt: z.string().nullable(),
      changedVariantCount: z.number(),
    });
    const ProblemCodeSchema = z.object({ code: z.string() });

    interface LinkedProfileFixture {
      accessToken: string;
      orgId: string;
      profileId: string;
      variantIds: string[];
    }

    /**
     * A caller of `role` and a profile of one store linked to `linkCount` variants of
     * that store, archived unless `archived` is false. The profile has no version row,
     * so every version the tests count was written by the request.
     */
    async function seedLinkedProfile(
      linkCount: number,
      opts: { role?: MemberRole; archived?: boolean } = {},
    ): Promise<LinkedProfileFixture> {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id, opts.role ?? 'OWNER');
      const store = await createStore(org.id);
      const profile = await seedProfile(org.id, { storeId: store.id });
      const variantIds: string[] = [];
      for (let index = 0; index < linkCount; index += 1) {
        const product = await createProduct(org.id, store.id);
        const variant = await createProductVariant(org.id, store.id, product.id);
        await prisma.productVariantCostProfile.create({
          data: { organizationId: org.id, profileId: profile.id, productVariantId: variant.id },
        });
        variantIds.push(variant.id);
      }
      if (opts.archived !== false) {
        await prisma.costProfile.update({
          where: { id: profile.id },
          data: { archivedAt: new Date() },
        });
      }
      return { accessToken: user.accessToken, orgId: org.id, profileId: profile.id, variantIds };
    }

    /** POST .../restore as the fixture's caller; no body at all when `body` is undefined. */
    function restore(fixture: LinkedProfileFixture, body?: unknown): Promise<Response> {
      return Promise.resolve(
        app.request(
          `/v1/organizations/${fixture.orgId}/cost-profiles/${fixture.profileId}/restore`,
          {
            method: 'POST',
            headers: {
              Authorization: bearer(fixture.accessToken),
              ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
          },
        ),
      );
    }

    function linkCount(profileId: string): Promise<number> {
      return prisma.productVariantCostProfile.count({ where: { profileId } });
    }

    function removalCount(profileId: string): Promise<number> {
      return prisma.costLinkRemoval.count({ where: { profileId } });
    }

    function versionCount(profileId: string): Promise<number> {
      return prisma.costProfileVersion.count({ where: { profileId } });
    }

    it('KEEP restores an archived profile with its links and counts the linked variants', async () => {
      const fixture = await seedLinkedProfile(2);

      const res = await restore(fixture, { links: 'KEEP' });

      expect(res.status).toBe(200);
      const body = RestoreResponseSchema.parse(await res.json());
      expect(body.archivedAt).toBeNull();
      expect(body.changedVariantCount).toBe(2);
      expect(await linkCount(fixture.profileId)).toBe(2);
      expect(await removalCount(fixture.profileId)).toBe(0);
    });

    it('a restore without a body or without links keeps the links', async () => {
      for (const body of [undefined, {}]) {
        const fixture = await seedLinkedProfile(2);

        const res = await restore(fixture, body);

        const label = body === undefined ? 'no body' : 'empty body';
        expect(res.status, label).toBe(200);
        const parsed = RestoreResponseSchema.parse(await res.json());
        expect(parsed.archivedAt, label).toBeNull();
        expect(parsed.changedVariantCount, label).toBe(2);
        expect(await linkCount(fixture.profileId), label).toBe(2);
      }
    });

    it('REMOVE restores the profile, deletes every link and logs one removal per link', async () => {
      const fixture = await seedLinkedProfile(3);

      const res = await restore(fixture, { links: 'REMOVE' });

      expect(res.status).toBe(200);
      const body = RestoreResponseSchema.parse(await res.json());
      expect(body.archivedAt).toBeNull();
      expect(body.changedVariantCount).toBe(3);
      expect(await linkCount(fixture.profileId)).toBe(0);
      const removals = await prisma.costLinkRemoval.findMany({
        where: { profileId: fixture.profileId },
        select: { productVariantId: true },
      });
      expect(removals.map((removal) => removal.productVariantId).sort()).toEqual(
        [...fixture.variantIds].sort(),
      );
      const versions = await prisma.costProfileVersion.findMany({
        where: { profileId: fixture.profileId },
      });
      expect(versions).toHaveLength(1);
      expect(versions[0]?.changedFields).toEqual(['archivedAt']);
      expect(versions[0]?.archivedAt).toBeNull();
    });

    it('an unknown links value answers 422 VALIDATION_ERROR and changes nothing', async () => {
      const fixture = await seedLinkedProfile(1);

      const res = await restore(fixture, { links: 'DROP' });

      expect(res.status).toBe(422);
      const body = ValidationProblemSchema.parse(await res.json());
      expect(body.code).toBe('VALIDATION_ERROR');
      expect(body.errors?.map((issue) => issue.field)).toEqual(['links']);
      const stored = await prisma.costProfile.findUniqueOrThrow({
        where: { id: fixture.profileId },
      });
      expect(stored.archivedAt).not.toBeNull();
      expect(await linkCount(fixture.profileId)).toBe(1);
      expect(await versionCount(fixture.profileId)).toBe(0);
    });

    it('restoring an active profile answers 409 COST_PROFILE_NOT_ARCHIVED in both modes, appends no version and deletes nothing', async () => {
      const fixture = await seedLinkedProfile(2, { archived: false });

      for (const body of [{ links: 'KEEP' }, { links: 'REMOVE' }, undefined]) {
        const label = body === undefined ? 'no body' : body.links;
        const res = await restore(fixture, body);
        expect(res.status, label).toBe(409);
        expect(ProblemCodeSchema.parse(await res.json()).code, label).toBe(
          'COST_PROFILE_NOT_ARCHIVED',
        );
      }

      expect(await versionCount(fixture.profileId)).toBe(0);
      expect(await linkCount(fixture.profileId)).toBe(2);
      expect(await removalCount(fixture.profileId)).toBe(0);
    });

    it('a VIEWER gets 403 on archive and restore and nothing changes', async () => {
      const archived = await seedLinkedProfile(1, { role: 'VIEWER' });
      const restoreRes = await restore(archived, { links: 'REMOVE' });
      expect(restoreRes.status).toBe(403);

      const active = await seedLinkedProfile(1, { role: 'VIEWER', archived: false });
      const archiveRes = await app.request(
        `/v1/organizations/${active.orgId}/cost-profiles/${active.profileId}/archive`,
        { method: 'POST', headers: { Authorization: bearer(active.accessToken) } },
      );
      expect(archiveRes.status).toBe(403);

      const archivedRow = await prisma.costProfile.findUniqueOrThrow({
        where: { id: archived.profileId },
      });
      expect(archivedRow.archivedAt).not.toBeNull();
      expect(await linkCount(archived.profileId)).toBe(1);
      expect(await versionCount(archived.profileId)).toBe(0);
      const activeRow = await prisma.costProfile.findUniqueOrThrow({
        where: { id: active.profileId },
      });
      expect(activeRow.archivedAt).toBeNull();
      expect(await versionCount(active.profileId)).toBe(0);
    });
  });

  // ─── GET .../versions ────────────────────────────────────────────────────────

  describe('GET /v1/organizations/:orgId/cost-profiles/:id/versions', () => {
    it('returns 200 with the version list', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const profile = await seedProfile(org.id);

      // Seed a version manually
      await prisma.costProfileVersion.create({
        data: {
          profileId: profile.id,
          organizationId: org.id,
          version: 1,
          name: profile.name,
          type: profile.type,
          amountGross: profile.amountGross,
          vatRate: profile.vatRate,
          changedFields: [],
        },
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles/${profile.id}/versions`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = VersionNameListSchema.parse(await res.json());
      expect(body.data.length).toBeGreaterThan(0);
      expect(body.data[0]?.version).toBe(1);
      expect(body.data[0]?.name).toBe(profile.name);
    });

    it('returns null for the name of a version written as a quick amount', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const profile = await seedProfile(org.id);
      await prisma.costProfileVersion.create({
        data: {
          profileId: profile.id,
          organizationId: org.id,
          version: 1,
          name: null,
          type: profile.type,
          amountGross: profile.amountGross,
          vatRate: profile.vatRate,
          changedFields: [],
        },
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/cost-profiles/${profile.id}/versions`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = VersionNameListSchema.parse(await res.json());
      expect(body.data).toHaveLength(1);
      expect(body.data[0]?.name).toBeNull();
    });

    it('returns 404 for a profile that does not belong to the org', async () => {
      const user = await createAuthenticatedTestUser();
      const orgA = await createOrganization();
      await createMembership(orgA.id, user.id);

      const res = await app.request(
        `/v1/organizations/${orgA.id}/cost-profiles/00000000-0000-0000-0000-000000000000/versions`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(404);
    });

    describe('changer', () => {
      // Seeds one version of a fresh profile in `orgId`, written by `changedBy`.
      async function seedVersionBy(orgId: string, changedBy: string | null, storeId?: string) {
        const profile = await seedProfile(orgId, { storeId, name: `Profile ${randomUUID()}` });
        await prisma.costProfileVersion.create({
          data: {
            profileId: profile.id,
            organizationId: orgId,
            version: 1,
            name: profile.name,
            type: profile.type,
            amountGross: profile.amountGross,
            vatRate: profile.vatRate,
            changedFields: [],
            changedBy,
          },
        });
        return profile;
      }

      async function readVersions(orgId: string, profileId: string, accessToken: string) {
        const res = await app.request(
          `/v1/organizations/${orgId}/cost-profiles/${profileId}/versions`,
          { headers: { Authorization: bearer(accessToken) } },
        );
        expect(res.status).toBe(200);
        const raw = await res.text();
        return { versions: VersionListSchema.parse(JSON.parse(raw)).data, raw };
      }

      it('names a current member by their full name and keeps changedBy', async () => {
        const reader = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, reader.id);
        const changer = await createUserProfile({ fullName: 'Ayse Yilmaz' });
        await createMembership(org.id, changer.id, 'MEMBER');
        const profile = await seedVersionBy(org.id, changer.id);

        const {
          versions: [version],
        } = await readVersions(org.id, profile.id, reader.accessToken);
        expect(version?.changedBy).toBe(changer.id);
        expect(version?.changedByName).toBe('Ayse Yilmaz');
        expect(version?.changedByKind).toBe('MEMBER');
      });

      it('names a member without a full name by email for an owner', async () => {
        const reader = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, reader.id);
        // The factory turns a null override into its default name, so clear it after.
        const noName = await createUserProfile({ email: `no-name-${randomUUID()}@test.local` });
        await prisma.userProfile.update({ where: { id: noName.id }, data: { fullName: null } });
        const blankName = await createUserProfile({
          email: `blank-name-${randomUUID()}@test.local`,
          fullName: '   ',
        });

        for (const changer of [noName, blankName]) {
          await createMembership(org.id, changer.id, 'MEMBER');
          const profile = await seedVersionBy(org.id, changer.id);
          const {
            versions: [version],
          } = await readVersions(org.id, profile.id, reader.accessToken);
          expect(version?.changedByKind).toBe('MEMBER');
          expect(version?.changedByName).toBe(changer.email);
        }
      });

      it.each(['MEMBER', 'VIEWER'] as const)(
        'tells a %s neither the name nor the membership of another changer',
        async (role) => {
          const reader = await createAuthenticatedTestUser();
          const org = await createOrganization();
          const readerMembership = await createMembership(org.id, reader.id, role);
          const store = await createStore(org.id);
          await createMemberStoreAccess(org.id, readerMembership.id, store.id);
          const member = await createUserProfile({ fullName: 'Hidden Member' });
          await createMembership(org.id, member.id, 'ADMIN');
          const former = await createUserProfile({ fullName: 'Hidden Former' });

          for (const changer of [member, former]) {
            const profile = await seedVersionBy(org.id, changer.id, store.id);
            const {
              versions: [version],
              raw,
            } = await readVersions(org.id, profile.id, reader.accessToken);
            expect(version?.changedByKind).toBe('UNDISCLOSED');
            expect(version?.changedByName).toBeNull();
            expect(version?.changedBy).toBeNull();
            expect(raw).not.toContain(changer.id);
            expect(raw).not.toContain('Hidden');
            expect(raw).not.toContain(changer.email);
          }

          const own = await seedVersionBy(org.id, reader.id, store.id);
          const { versions } = await readVersions(org.id, own.id, reader.accessToken);
          expect(versions[0]?.changedByKind).toBe('SELF');
        },
      );

      it('yields null for a former member and keeps changedBy', async () => {
        const reader = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, reader.id);
        // The profile row stays after the member leaves the organization.
        const former = await createUserProfile({ fullName: 'Former Member' });
        const profile = await seedVersionBy(org.id, former.id);

        const {
          versions: [version],
        } = await readVersions(org.id, profile.id, reader.accessToken);
        expect(version?.changedBy).toBe(former.id);
        expect(version?.changedByName).toBeNull();
        expect(version?.changedByKind).toBe('FORMER_MEMBER');
      });

      it('yields null for a system change', async () => {
        const reader = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, reader.id);
        const profile = await seedVersionBy(org.id, null);

        const {
          versions: [version],
        } = await readVersions(org.id, profile.id, reader.accessToken);
        expect(version?.changedBy).toBeNull();
        expect(version?.changedByName).toBeNull();
        expect(version?.changedByKind).toBe('SYSTEM');
      });

      // A changer who belongs only to another organization: tenant-isolation/cost-profiles.test.ts.

      it('names each changer of a page, newest first', async () => {
        const reader = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, reader.id);
        const first = await createUserProfile({ fullName: 'First Changer' });
        const second = await createUserProfile({ fullName: 'Second Changer' });
        await createMembership(org.id, first.id, 'MEMBER');
        await createMembership(org.id, second.id, 'ADMIN');
        const profile = await seedVersionBy(org.id, first.id);
        await prisma.costProfileVersion.create({
          data: {
            profileId: profile.id,
            organizationId: org.id,
            version: 2,
            name: profile.name,
            type: profile.type,
            amountGross: new Decimal('30.00'),
            vatRate: profile.vatRate,
            changedFields: ['amountGross'],
            changedBy: second.id,
          },
        });

        const { versions } = await readVersions(org.id, profile.id, reader.accessToken);
        expect(versions.map((v) => v.changedByName)).toEqual(['Second Changer', 'First Changer']);
      });
    });
  });

  // ─── Own (quick amount) profiles are hidden (cost entry slice 1, plan D9) ───

  describe('own (quick amount) profiles', () => {
    interface OwnProfileFixture {
      accessToken: string;
      orgId: string;
      storeId: string;
      variantId: string;
      ownProfileId: string;
    }

    /**
     * A caller of `role` (granted the store when MEMBER/VIEWER) and a store with one
     * variant whose only cost is a quick amount (its own LISTING_OWN profile).
     */
    async function seedOwnProfile(role: MemberRole = 'OWNER'): Promise<OwnProfileFixture> {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      const membership = await createMembership(org.id, user.id, role);
      const store = await createStore(org.id);
      if (role === 'MEMBER' || role === 'VIEWER') {
        await createMemberStoreAccess(org.id, membership.id, store.id);
      }
      const product = await createProduct(org.id, store.id);
      const variant = await createProductVariant(org.id, store.id, product.id);
      const own = await createQuickCost(org.id, store.id, variant.id);
      return {
        accessToken: user.accessToken,
        orgId: org.id,
        storeId: store.id,
        variantId: variant.id,
        ownProfileId: own.id,
      };
    }

    /** A request under `/v1/organizations/:orgId` as the fixture's caller. */
    function call(
      fixture: OwnProfileFixture,
      path: string,
      init: { method?: 'GET' | 'POST' | 'PATCH'; body?: unknown } = {},
    ): Promise<Response> {
      return Promise.resolve(
        app.request(`/v1/organizations/${fixture.orgId}${path}`, {
          method: init.method ?? 'GET',
          headers: {
            Authorization: bearer(fixture.accessToken),
            ...(init.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          },
          ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
        }),
      );
    }

    async function expectProfileNotFound(res: Response): Promise<void> {
      expect(res.status).toBe(404);
      const body: { code?: string } = await res.json();
      expect(body.code).toBe('COST_PROFILE_NOT_FOUND');
    }

    it('never lists an own profile, whatever the archive and type filters', async () => {
      const fixture = await seedOwnProfile();
      // A second own profile, archived, so the archived filter has an own row to skip.
      const product = await createProduct(fixture.orgId, fixture.storeId);
      const variant = await createProductVariant(fixture.orgId, fixture.storeId, product.id);
      const archivedOwn = await createQuickCost(fixture.orgId, fixture.storeId, variant.id);
      await prisma.costProfile.update({
        where: { id: archivedOwn.id },
        data: { archivedAt: new Date() },
      });
      const active = await seedProfile(fixture.orgId, {
        storeId: fixture.storeId,
        name: 'Active COGS',
      });
      const archived = await seedProfile(fixture.orgId, {
        storeId: fixture.storeId,
        name: 'Archived COGS',
      });
      await prisma.costProfile.update({
        where: { id: archived.id },
        data: { archivedAt: new Date() },
      });

      const cases = [
        { query: '', expected: [active.id] },
        { query: '&archived=false', expected: [active.id] },
        { query: '&archived=true', expected: [archived.id] },
        { query: '&type=COGS', expected: [active.id] },
        { query: '&type=COGS&archived=true', expected: [archived.id] },
      ];
      for (const { query, expected } of cases) {
        const res = await call(fixture, `/cost-profiles?storeId=${fixture.storeId}${query}`);
        expect(res.status, query).toBe(200);
        const body: { data: { id: string }[] } = await res.json();
        expect(
          body.data.map((profile) => profile.id),
          query,
        ).toEqual(expected);
      }
    });

    it('answers 404 for an own profile id on get and versions', async () => {
      const fixture = await seedOwnProfile();
      for (const suffix of ['', '/versions']) {
        await expectProfileNotFound(
          await call(fixture, `/cost-profiles/${fixture.ownProfileId}${suffix}`),
        );
      }
    });

    it('answers 404 for an own profile id to a member granted its store', async () => {
      const fixture = await seedOwnProfile('MEMBER');
      await expectProfileNotFound(await call(fixture, `/cost-profiles/${fixture.ownProfileId}`));
    });

    it('answers 404 for an own profile id on PATCH, archive and restore and changes nothing', async () => {
      const fixture = await seedOwnProfile();
      const path = `/cost-profiles/${fixture.ownProfileId}`;

      await expectProfileNotFound(
        await call(fixture, path, { method: 'PATCH', body: { amountGross: '99.00' } }),
      );
      await expectProfileNotFound(await call(fixture, `${path}/archive`, { method: 'POST' }));
      // Archived first, so a restore that reached the row would have something to undo.
      await prisma.costProfile.update({
        where: { id: fixture.ownProfileId },
        data: { archivedAt: new Date() },
      });
      // A restore that removes links: an own profile's link must not be touched.
      await expectProfileNotFound(
        await call(fixture, `${path}/restore`, { method: 'POST', body: { links: 'REMOVE' } }),
      );

      const stored = await prisma.costProfile.findUniqueOrThrow({
        where: { id: fixture.ownProfileId },
      });
      expect(stored.amountGross.toString()).toBe('60');
      expect(stored.archivedAt).not.toBeNull();
      expect(await prisma.costProfileVersion.count({ where: { profileId: stored.id } })).toBe(1);
      expect(
        await prisma.productVariantCostProfile.count({ where: { profileId: stored.id } }),
      ).toBe(1);
    });

    it('answers 404 for an own profile id on attach, detach and replace and keeps the own link', async () => {
      const fixture = await seedOwnProfile();
      const body = { profileIds: [fixture.ownProfileId], variantIds: [fixture.variantId] };

      for (const action of ['attach', 'detach', 'replace']) {
        await expectProfileNotFound(
          await call(fixture, `/cost-profile-attachments/${action}`, { method: 'POST', body }),
        );
      }

      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: fixture.variantId },
        select: { profileId: true },
      });
      expect(links).toEqual([{ profileId: fixture.ownProfileId }]);
    });

    it('answers 404 for an own profile id in the today-impact preview and drops it from a detach', async () => {
      const fixture = await seedOwnProfile();
      // An order of today whose only cost is the quick amount: a detach that reached
      // the own link would count it as changed and as left without a cost.
      const order = await createOrder(fixture.orgId, fixture.storeId, {
        orderDate: openBusinessDayInstant(),
      });
      await createOrderItem(order.id, fixture.orgId, { productVariantId: fixture.variantId });
      const path = `/stores/${fixture.storeId}/live-performance/today-order-impact`;

      for (const kind of ['COST_PROFILE_EDIT', 'COST_PROFILE_ARCHIVE', 'COST_PROFILE_RESTORE']) {
        await expectProfileNotFound(
          await call(fixture, path, {
            method: 'POST',
            body: { kind, profileId: fixture.ownProfileId },
          }),
        );
      }

      const res = await call(fixture, path, {
        method: 'POST',
        body: {
          kind: 'COST_DETACH',
          profileIds: [fixture.ownProfileId],
          variantIds: [fixture.variantId],
        },
      });
      expect(res.status).toBe(200);
      const impact: { changedOrderCount: number; uncalculableOrderCount: number } =
        await res.json();
      expect(impact.changedOrderCount).toBe(0);
      expect(impact.uncalculableOrderCount).toBe(0);
    });

    it('keeps the own link pricing the variant when a detach names it next to a shared profile', async () => {
      const fixture = await seedOwnProfile();
      // An extra expense: the purchase-source trigger refuses a SHARED COGS link next to an own one.
      const packaging = await createCostProfile(fixture.orgId, {
        storeId: fixture.storeId,
        type: 'OTHER',
      });
      await prisma.productVariantCostProfile.create({
        data: {
          organizationId: fixture.orgId,
          productVariantId: fixture.variantId,
          profileId: packaging.id,
          attachedAt: COST_FIXTURE_EPOCH,
        },
      });
      const order = await createOrder(fixture.orgId, fixture.storeId, {
        orderDate: openBusinessDayInstant(),
      });
      await createOrderItem(order.id, fixture.orgId, { productVariantId: fixture.variantId });
      const path = `/stores/${fixture.storeId}/live-performance/today-order-impact`;

      // The own id must count exactly like an id that names no profile at all: the
      // detach changes today's order, and the quick amount still prices it.
      const missingProfileId = '11111111-1111-4111-8111-111111111111';
      for (const secondId of [fixture.ownProfileId, missingProfileId]) {
        const res = await call(fixture, path, {
          method: 'POST',
          body: {
            kind: 'COST_DETACH',
            profileIds: [packaging.id, secondId],
            variantIds: [fixture.variantId],
          },
        });
        expect(res.status, secondId).toBe(200);
        const impact: { changedOrderCount: number; uncalculableOrderCount: number } =
          await res.json();
        expect(impact.changedOrderCount, secondId).toBe(1);
        expect(impact.uncalculableOrderCount, secondId).toBe(0);
      }
    });

    it("leaves the own profile out of the variant's cost profile list", async () => {
      const fixture = await seedOwnProfile();
      // An extra expense: the purchase-source trigger refuses a SHARED COGS link next to an own one.
      const packaging = await createCostProfile(fixture.orgId, {
        storeId: fixture.storeId,
        type: 'OTHER',
      });
      await prisma.productVariantCostProfile.create({
        data: {
          organizationId: fixture.orgId,
          productVariantId: fixture.variantId,
          profileId: packaging.id,
          attachedAt: COST_FIXTURE_EPOCH,
        },
      });

      const res = await call(fixture, `/variants/${fixture.variantId}/cost-profiles`);
      expect(res.status).toBe(200);
      const body: { data: { id: string }[] } = await res.json();
      expect(body.data.map((profile) => profile.id)).toEqual([packaging.id]);
    });
  });
});
