import { randomUUID } from 'node:crypto';

import { Decimal } from 'decimal.js';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import { CostProfileType, ProfitRecomputeReason } from '@pazarsync/db/enums';
import { acquireStoreCostLock } from '@pazarsync/profit';

import {
  attachCostProfiles,
  detachCostProfiles,
  listCostProfilesForVariant,
  replaceCostProfilesForVariants,
  setCostLinkQuantity,
} from '@/services/cost-profile-attachment.service';
import {
  CostProfileArchivedCannotAttachError,
  CostProfileNotFoundError,
  CostProfileVariantOrgMismatchError,
} from '@/lib/errors';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  COST_FIXTURE_EPOCH,
  createCostProfile,
  createOrder,
  createOrderItem,
  createOrganization,
  createQuickCost,
  createStore,
  createUserProfile,
} from '../../helpers/factories';

// The write services take `accessibleStoreIds` as their last arg: `null` for
// OWNER/ADMIN (every store, no store-grant narrowing), or the caller's granted
// store-id list for MEMBER/VIEWER. Most tests here exercise the OWNER path, so
// they pass ALL_STORES; the dedicated "store-access narrowing" block below
// passes an explicit granted list to prove the store gate.
const ALL_STORES = null;

// ─── Seed helpers ─────────────────────────────────────────────────────────────

// Cost profiles are store-scoped. A test that attaches a profile to a variant
// MUST pass the variant's storeId so both share one store (assertSameStore
// rejects a cross-store attach). Tests that only exercise the org/store guards
// (cross-org profile/variant, ungranted store) fail before that assertion, so
// they get a throwaway store auto-created here.
async function seedProfile(
  orgId: string,
  opts: { storeId?: string; archived?: boolean; name?: string } = {},
) {
  const storeId = opts.storeId ?? (await createStore(orgId)).id;
  return prisma.costProfile.create({
    data: {
      organizationId: orgId,
      storeId,
      name: opts.name ?? `Profile-${randomUUID().slice(0, 8)}`,
      type: 'COGS',
      amountGross: new Decimal('25.50'),
      vatRate: 18,
      archivedAt: opts.archived === true ? new Date() : null,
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

// Writes a link directly. Attach refuses an archived profile, so a test that
// needs a link to one seeds it here.
async function seedLink(orgId: string, profileId: string, variantId: string) {
  return prisma.productVariantCostProfile.create({
    data: { organizationId: orgId, profileId, productVariantId: variantId },
  });
}

// --- Store cost lock helpers ---

/** The holder transaction's own timeout: well past every wait in the test. */
const HOLDER_TX_OPTIONS = { maxWait: 5_000, timeout: 30_000 } as const;
/** How long a test waits for the writer to show up as a waiter in pg_locks. */
const WAITER_DEADLINE_MS = 3_000;
const WAITER_POLL_MS = 25;

const NEVER_STRADDLES = (): boolean => false;

interface HeldStoreCostLock {
  /** The backend pid of the holder transaction. */
  readonly pid: number;
  /** Opens the gate and waits for the holder to commit (safe to call twice). */
  readonly release: () => Promise<void>;
}

/**
 * Opens a transaction on another pooled connection, takes the store cost lock of
 * `storeId` EXCLUSIVE and keeps it until `release`.
 */
async function holdStoreCostLock(storeId: string): Promise<HeldStoreCostLock> {
  let signalHeld: (pid: number) => void = () => undefined;
  const held = new Promise<number>((resolve) => {
    signalHeld = resolve;
  });
  let openGate: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    openGate = resolve;
  });
  const holder = prisma.$transaction(async (tx) => {
    await acquireStoreCostLock(tx, storeId, 'EXCLUSIVE', { straddles: NEVER_STRADDLES });
    const backend = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
    signalHeld(backend[0]?.pid ?? -1);
    await gate;
  }, HOLDER_TX_OPTIONS);
  try {
    const pid = await Promise.race([
      held,
      holder.then(() => {
        throw new Error('the holder transaction ended before it took the lock');
      }),
    ]);
    return {
      pid,
      release: async () => {
        openGate();
        await holder;
      },
    };
  } catch (err) {
    // Ends the holder before the next test truncates; the first failure is the one reported.
    openGate();
    await holder.catch(() => undefined);
    throw err;
  }
}

/** Ungranted advisory lock requests on the exact lock the holder `pid` has granted. */
async function waitersOnHeldLock(holderPid: number): Promise<number> {
  const rows = await prisma.$queryRaw<Array<{ waiting: number }>>`
    SELECT count(*)::int AS waiting
      FROM pg_locks w
      JOIN pg_locks h
        ON h.locktype = 'advisory'
       AND h.granted
       AND h.pid = ${holderPid}
       AND w.database = h.database
       AND w.classid = h.classid
       AND w.objid = h.objid
       AND w.objsubid = h.objsubid
     WHERE w.locktype = 'advisory'
       AND NOT w.granted`;
  return rows[0]?.waiting ?? 0;
}

/** Resolves once a writer waits on the held lock; fails past the deadline. */
async function waitUntilWaitingOn(holderPid: number): Promise<void> {
  const deadline = Date.now() + WAITER_DEADLINE_MS;
  while (Date.now() < deadline) {
    if ((await waitersOnHeldLock(holderPid)) > 0) return;
    await new Promise<void>((resolve) => setTimeout(resolve, WAITER_POLL_MS));
  }
  throw new Error('the writer never waited on the held store cost lock');
}

// ─── Test suite ───────────────────────────────────────────────────────────────

describe('cost-profile-attachment service', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  // ─── attachCostProfiles ───────────────────────────────────────────────────

  describe('attachCostProfiles', () => {
    it('attaches profiles to variants and returns count', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);

      const result = await attachCostProfiles(
        org.id,
        [profile.id],
        [variant.id],
        user.id,
        ALL_STORES,
      );

      expect(result.attached).toBe(1);
      expect(result.changedVariantCount).toBe(1);

      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variant.id },
      });
      expect(links).toHaveLength(1);
      expect(links[0]?.profileId).toBe(profile.id);
      expect(links[0]?.attachedBy).toBe(user.id);
    });

    it('is idempotent: re-attaching the same profile returns 0 (no new rows)', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);

      // First attach
      const first = await attachCostProfiles(
        org.id,
        [profile.id],
        [variant.id],
        user.id,
        ALL_STORES,
      );
      expect(first.attached).toBe(1);
      expect(first.changedVariantCount).toBe(1);

      // Second attach — same pair, should be a no-op
      const second = await attachCostProfiles(
        org.id,
        [profile.id],
        [variant.id],
        user.id,
        ALL_STORES,
      );
      expect(second.attached).toBe(0);
      expect(second.changedVariantCount).toBe(0);

      // DB must still have exactly one link row
      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variant.id },
      });
      expect(links).toHaveLength(1);
    });

    it('attaches Cartesian product (2 profiles × 2 variants = 4 links)', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const [profile1, profile2] = await Promise.all([
        seedProfile(org.id, { storeId: store.id }),
        seedProfile(org.id, { storeId: store.id }),
      ]);
      const [variant1, variant2] = await Promise.all([
        seedVariant(org.id, store.id),
        seedVariant(org.id, store.id),
      ]);

      const result = await attachCostProfiles(
        org.id,
        [profile1!.id, profile2!.id],
        [variant1!.id, variant2!.id],
        user.id,
        ALL_STORES,
      );

      // Link rows and variants are counted apart: 4 new rows on 2 variants.
      expect(result.attached).toBe(4);
      expect(result.changedVariantCount).toBe(2);
    });

    it('attach over a partly linked selection counts only the variants that got a link', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: store.id });
      const linked = await seedVariant(org.id, store.id);
      const unlinked = await seedVariant(org.id, store.id);
      await seedLink(org.id, profile.id, linked.id);

      const result = await attachCostProfiles(
        org.id,
        [profile.id],
        [linked.id, unlinked.id],
        user.id,
        ALL_STORES,
      );

      expect(result.attached).toBe(1);
      expect(result.changedVariantCount).toBe(1);
      const links = await prisma.productVariantCostProfile.findMany({
        where: { organizationId: org.id, profileId: profile.id },
        select: { productVariantId: true },
      });
      expect(links.map((link) => link.productVariantId).sort()).toEqual(
        [linked.id, unlinked.id].sort(),
      );
    });

    it('attach with the ids spelled in uppercase does not count a link that already exists', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);
      await seedLink(org.id, profile.id, variant.id);

      const result = await attachCostProfiles(
        org.id,
        [profile.id.toUpperCase()],
        [variant.id.toUpperCase()],
        user.id,
        ALL_STORES,
      );

      expect(result.attached).toBe(0);
      expect(result.changedVariantCount).toBe(0);
    });

    it('throws CostProfileArchivedCannotAttachError for an archived profile', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const archived = await seedProfile(org.id, { storeId: store.id, archived: true });
      const variant = await seedVariant(org.id, store.id);

      await expect(
        attachCostProfiles(org.id, [archived.id], [variant.id], user.id, ALL_STORES),
      ).rejects.toBeInstanceOf(CostProfileArchivedCannotAttachError);
    });

    it('throws CostProfileNotFoundError for a cross-org profile', async () => {
      const user = await createUserProfile();
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const storeA = await createStore(orgA.id);

      const profileB = await seedProfile(orgB.id);
      const variantA = await seedVariant(orgA.id, storeA.id);

      await expect(
        attachCostProfiles(orgA.id, [profileB.id], [variantA.id], user.id, ALL_STORES),
      ).rejects.toBeInstanceOf(CostProfileNotFoundError);
    });

    it('throws CostProfileVariantOrgMismatchError for a cross-org variant', async () => {
      const user = await createUserProfile();
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const storeB = await createStore(orgB.id);

      const profileA = await seedProfile(orgA.id);
      const variantB = await seedVariant(orgB.id, storeB.id);

      await expect(
        attachCostProfiles(orgA.id, [profileA.id], [variantB.id], user.id, ALL_STORES),
      ).rejects.toBeInstanceOf(CostProfileVariantOrgMismatchError);
    });
  });

  // ─── detachCostProfiles ───────────────────────────────────────────────────

  describe('detachCostProfiles', () => {
    it('removes links and returns count', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);

      await attachCostProfiles(org.id, [profile.id], [variant.id], user.id, ALL_STORES);

      const result = await detachCostProfiles(org.id, [profile.id], [variant.id], ALL_STORES);
      expect(result.detached).toBe(1);
      expect(result.changedVariantCount).toBe(1);

      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variant.id },
      });
      expect(links).toHaveLength(0);
    });

    it('detach of a link that does not exist answers detached 0 and changedVariantCount 0', async () => {
      const org = await createOrganization();
      const store = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);

      const result = await detachCostProfiles(org.id, [profile.id], [variant.id], ALL_STORES);

      expect(result).toEqual({ detached: 0, changedVariantCount: 0 });
    });

    it('detach of two profiles from one variant counts the variant once', async () => {
      const org = await createOrganization();
      const store = await createStore(org.id);

      const [first, second] = await Promise.all([
        seedProfile(org.id, { storeId: store.id }),
        seedProfile(org.id, { storeId: store.id }),
      ]);
      const variant = await seedVariant(org.id, store.id);
      await seedLink(org.id, first!.id, variant.id);
      await seedLink(org.id, second!.id, variant.id);

      const result = await detachCostProfiles(
        org.id,
        [first!.id, second!.id],
        [variant.id],
        ALL_STORES,
      );

      expect(result).toEqual({ detached: 2, changedVariantCount: 1 });
    });

    it('throws CostProfileNotFoundError when detaching a cross-org profile', async () => {
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const storeA = await createStore(orgA.id);

      const profileB = await seedProfile(orgB.id);
      const variantA = await seedVariant(orgA.id, storeA.id);

      await expect(
        detachCostProfiles(orgA.id, [profileB.id], [variantA.id], ALL_STORES),
      ).rejects.toBeInstanceOf(CostProfileNotFoundError);
    });

    it('throws CostProfileVariantOrgMismatchError when detaching from a cross-org variant', async () => {
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const storeB = await createStore(orgB.id);

      const profileA = await seedProfile(orgA.id);
      const variantB = await seedVariant(orgB.id, storeB.id);

      await expect(
        detachCostProfiles(orgA.id, [profileA.id], [variantB.id], ALL_STORES),
      ).rejects.toBeInstanceOf(CostProfileVariantOrgMismatchError);
    });

    it('detaches an archived profile: removes the link, logs its removal and queues the recompute', async () => {
      const org = await createOrganization();
      const store = await createStore(org.id);

      const archived = await seedProfile(org.id, { storeId: store.id, archived: true });
      const variant = await seedVariant(org.id, store.id);
      await seedLink(org.id, archived.id, variant.id);
      const order = await createOrder(org.id, store.id);
      await createOrderItem(order.id, org.id, { productVariantId: variant.id });

      const result = await detachCostProfiles(org.id, [archived.id], [variant.id], ALL_STORES);

      expect(result.detached).toBe(1);
      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variant.id },
      });
      expect(links).toHaveLength(0);
      const removals = await prisma.costLinkRemoval.findMany({
        where: { organizationId: org.id, productVariantId: variant.id },
      });
      expect(removals).toHaveLength(1);
      expect(removals[0]?.profileId).toBe(archived.id);
      const request = await prisma.profitRecomputeRequest.findUnique({
        where: { orderId: order.id },
      });
      expect(request?.reason).toBe(ProfitRecomputeReason.COST_CHANGED);
    });

    it('detaches an archived and an active profile of one store in one request', async () => {
      const org = await createOrganization();
      const store = await createStore(org.id);

      const archived = await seedProfile(org.id, { storeId: store.id, archived: true });
      const active = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);
      await seedLink(org.id, archived.id, variant.id);
      await seedLink(org.id, active.id, variant.id);

      const result = await detachCostProfiles(
        org.id,
        [archived.id, active.id],
        [variant.id],
        ALL_STORES,
      );

      expect(result.detached).toBe(2);
      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variant.id },
      });
      expect(links).toHaveLength(0);
    });

    it('an archived profile of another org is still CostProfileNotFoundError and its link stays', async () => {
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const storeA = await createStore(orgA.id);
      const storeB = await createStore(orgB.id);

      const archivedB = await seedProfile(orgB.id, { storeId: storeB.id, archived: true });
      const variantB = await seedVariant(orgB.id, storeB.id);
      await seedLink(orgB.id, archivedB.id, variantB.id);
      const variantA = await seedVariant(orgA.id, storeA.id);

      await expect(
        detachCostProfiles(orgA.id, [archivedB.id], [variantA.id], ALL_STORES),
      ).rejects.toBeInstanceOf(CostProfileNotFoundError);

      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variantB.id },
      });
      expect(links).toHaveLength(1);
    });
  });

  // ─── replaceCostProfilesForVariants ──────────────────────────────────────

  describe('replaceCostProfilesForVariants', () => {
    it('replaces profile set for a variant with exactly the provided profileIds', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const [profile1, profile2, profile3] = await Promise.all([
        seedProfile(org.id, { storeId: store.id }),
        seedProfile(org.id, { storeId: store.id }),
        seedProfile(org.id, { storeId: store.id }),
      ]);
      const variant = await seedVariant(org.id, store.id);

      // Attach profiles 1 and 2 initially
      await attachCostProfiles(
        org.id,
        [profile1!.id, profile2!.id],
        [variant.id],
        user.id,
        ALL_STORES,
      );

      // Replace with just profile 3
      const result = await replaceCostProfilesForVariants(
        org.id,
        [variant.id],
        [profile3!.id],
        user.id,
        ALL_STORES,
      );

      expect(result.variantsAffected).toBe(1);
      expect(result.changedVariantCount).toBe(1);
      expect(result.finalProfilesPerVariant).toBe(1);

      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variant.id },
      });
      expect(links).toHaveLength(1);
      expect(links[0]?.profileId).toBe(profile3!.id);
    });

    it('clears all profiles for variants when profileIds is empty', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);

      await attachCostProfiles(org.id, [profile.id], [variant.id], user.id, ALL_STORES);

      const result = await replaceCostProfilesForVariants(
        org.id,
        [variant.id],
        [],
        user.id,
        ALL_STORES,
      );

      expect(result.variantsAffected).toBe(1);
      expect(result.changedVariantCount).toBe(1);
      expect(result.finalProfilesPerVariant).toBe(0);

      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variant.id },
      });
      expect(links).toHaveLength(0);
    });

    it('variant ends with EXACTLY profileIds — no old links survive', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const [profileA, profileB, profileC] = await Promise.all([
        seedProfile(org.id, { storeId: store.id }),
        seedProfile(org.id, { storeId: store.id }),
        seedProfile(org.id, { storeId: store.id }),
      ]);
      const variant = await seedVariant(org.id, store.id);

      // Attach A and B
      await attachCostProfiles(
        org.id,
        [profileA!.id, profileB!.id],
        [variant.id],
        user.id,
        ALL_STORES,
      );

      // Replace with B and C — A must disappear, B survives, C appears
      await replaceCostProfilesForVariants(
        org.id,
        [variant.id],
        [profileB!.id, profileC!.id],
        user.id,
        ALL_STORES,
      );

      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variant.id },
        orderBy: { profileId: 'asc' },
      });
      const profileIds = links.map((l) => l.profileId).sort();
      expect(profileIds).toEqual([profileB!.id, profileC!.id].sort());
    });

    it('replace with the set a variant already has answers 0', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);
      const link = await seedLink(org.id, profile.id, variant.id);

      const result = await replaceCostProfilesForVariants(
        org.id,
        [variant.id],
        [profile.id],
        user.id,
        ALL_STORES,
      );

      expect(result.variantsAffected).toBe(0);
      expect(result.changedVariantCount).toBe(0);
      expect(result.finalProfilesPerVariant).toBe(1);
      // The kept link is the same row: nothing was deleted and written again.
      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variant.id },
      });
      expect(links.map((row) => row.id)).toEqual([link.id]);
    });

    it('replace counts only the variants whose links differ', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const [target, other] = await Promise.all([
        seedProfile(org.id, { storeId: store.id }),
        seedProfile(org.id, { storeId: store.id }),
      ]);
      const [alreadyOnSet, onOtherProfile, bare] = await Promise.all([
        seedVariant(org.id, store.id),
        seedVariant(org.id, store.id),
        seedVariant(org.id, store.id),
      ]);
      await seedLink(org.id, target!.id, alreadyOnSet!.id);
      // This variant loses one link and gains another: it still counts once.
      await seedLink(org.id, other!.id, onOtherProfile!.id);

      const result = await replaceCostProfilesForVariants(
        org.id,
        [alreadyOnSet!.id, onOtherProfile!.id, bare!.id],
        [target!.id],
        user.id,
        ALL_STORES,
      );

      expect(result.variantsAffected).toBe(2);
      expect(result.changedVariantCount).toBe(2);
    });

    it('replace with an empty set on a variant without shared links answers 0', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const variant = await seedVariant(org.id, store.id);

      const result = await replaceCostProfilesForVariants(
        org.id,
        [variant.id],
        [],
        user.id,
        ALL_STORES,
      );

      expect(result.variantsAffected).toBe(0);
      expect(result.changedVariantCount).toBe(0);
      expect(result.finalProfilesPerVariant).toBe(0);
    });

    it('replace that only drops a link to an archived profile counts the variant', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const active = await seedProfile(org.id, { storeId: store.id });
      const archived = await seedProfile(org.id, { storeId: store.id, archived: true });
      const variant = await seedVariant(org.id, store.id);
      await seedLink(org.id, active.id, variant.id);
      await seedLink(org.id, archived.id, variant.id);

      const result = await replaceCostProfilesForVariants(
        org.id,
        [variant.id],
        [active.id],
        user.id,
        ALL_STORES,
      );

      expect(result.variantsAffected).toBe(1);
      expect(result.changedVariantCount).toBe(1);
      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variant.id },
      });
      expect(links.map((link) => link.profileId)).toEqual([active.id]);
    });

    it('throws CostProfileArchivedCannotAttachError when replacing with an archived profile', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const archived = await seedProfile(org.id, { storeId: store.id, archived: true });
      const variant = await seedVariant(org.id, store.id);

      await expect(
        replaceCostProfilesForVariants(org.id, [variant.id], [archived.id], user.id, ALL_STORES),
      ).rejects.toBeInstanceOf(CostProfileArchivedCannotAttachError);
    });

    it('throws CostProfileVariantOrgMismatchError for a cross-org variant', async () => {
      const user = await createUserProfile();
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const storeB = await createStore(orgB.id);

      const profileA = await seedProfile(orgA.id);
      const variantB = await seedVariant(orgB.id, storeB.id);

      await expect(
        replaceCostProfilesForVariants(orgA.id, [variantB.id], [profileA.id], user.id, ALL_STORES),
      ).rejects.toBeInstanceOf(CostProfileVariantOrgMismatchError);
    });
  });

  // ─── single purchase source (quick amount vs COGS profiles, plan D10) ──────
  // A variant's purchase cost comes from its quick amount (the link to its own
  // LISTING_OWN profile) or from COGS profiles, never both. Attach and replace drop
  // the quick amount link only when their set holds a COGS profile; the own profile
  // and its versions always stay.

  describe('single purchase source', () => {
    interface QuickCostedVariant {
      readonly orgId: string;
      readonly storeId: string;
      readonly userId: string;
      readonly variantId: string;
      readonly ownProfileId: string;
    }

    async function seedQuickCostedVariant(): Promise<QuickCostedVariant> {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);
      const variant = await seedVariant(org.id, store.id);
      const own = await createQuickCost(org.id, store.id, variant.id);
      return {
        orgId: org.id,
        storeId: store.id,
        userId: user.id,
        variantId: variant.id,
        ownProfileId: own.id,
      };
    }

    async function seedSharedProfile(fixture: QuickCostedVariant, type: CostProfileType) {
      return createCostProfile(fixture.orgId, { storeId: fixture.storeId, type });
    }

    /** The profile ids the variant links, sorted. */
    async function linkedProfileIds(fixture: QuickCostedVariant): Promise<string[]> {
      const links = await prisma.productVariantCostProfile.findMany({
        where: { organizationId: fixture.orgId, productVariantId: fixture.variantId },
        select: { profileId: true },
      });
      return links.map((link) => link.profileId).sort();
    }

    async function removalsOf(fixture: QuickCostedVariant) {
      return prisma.costLinkRemoval.findMany({
        where: { organizationId: fixture.orgId, productVariantId: fixture.variantId },
        orderBy: { id: 'asc' },
      });
    }

    /** The own profile row and its versions, to prove a write left them untouched. */
    async function ownProfileState(fixture: QuickCostedVariant) {
      const [profile, versions] = await Promise.all([
        prisma.costProfile.findUniqueOrThrow({ where: { id: fixture.ownProfileId } }),
        prisma.costProfileVersion.findMany({
          where: { profileId: fixture.ownProfileId },
          orderBy: { version: 'asc' },
        }),
      ]);
      return { profile, versions };
    }

    it('attach of a COGS profile deletes the quick amount link, logs its removal and keeps the own profile', async () => {
      const fixture = await seedQuickCostedVariant();
      const cogs = await seedSharedProfile(fixture, CostProfileType.COGS);
      const before = await ownProfileState(fixture);

      const result = await attachCostProfiles(
        fixture.orgId,
        [cogs.id],
        [fixture.variantId],
        fixture.userId,
        ALL_STORES,
      );

      expect(result.attached).toBe(1);
      expect(result.changedVariantCount).toBe(1);
      expect(await linkedProfileIds(fixture)).toEqual([cogs.id]);
      const removals = await removalsOf(fixture);
      expect(removals).toHaveLength(1);
      expect(removals[0]).toMatchObject({
        profileId: fixture.ownProfileId,
        attachedAt: COST_FIXTURE_EPOCH,
      });
      expect(await ownProfileState(fixture)).toEqual(before);
      expect(before.versions).toHaveLength(1);
    });

    it('attach of a set holding a COGS profile next to an extra expense one deletes the quick amount link', async () => {
      const fixture = await seedQuickCostedVariant();
      const packaging = await seedSharedProfile(fixture, CostProfileType.OTHER);
      const cogs = await seedSharedProfile(fixture, CostProfileType.COGS);

      await attachCostProfiles(
        fixture.orgId,
        [packaging.id, cogs.id],
        [fixture.variantId],
        fixture.userId,
        ALL_STORES,
      );

      expect(await linkedProfileIds(fixture)).toEqual([packaging.id, cogs.id].sort());
      const removals = await removalsOf(fixture);
      expect(removals.map((removal) => removal.profileId)).toEqual([fixture.ownProfileId]);
    });

    it('attach of an extra expense profile keeps the quick amount link', async () => {
      const fixture = await seedQuickCostedVariant();
      const packaging = await seedSharedProfile(fixture, CostProfileType.OTHER);

      const result = await attachCostProfiles(
        fixture.orgId,
        [packaging.id],
        [fixture.variantId],
        fixture.userId,
        ALL_STORES,
      );

      expect(result.attached).toBe(1);
      expect(result.changedVariantCount).toBe(1);
      expect(await linkedProfileIds(fixture)).toEqual([fixture.ownProfileId, packaging.id].sort());
      expect(await removalsOf(fixture)).toHaveLength(0);
    });

    it('replace with an empty set deletes the shared links and keeps the quick amount link', async () => {
      const fixture = await seedQuickCostedVariant();
      const packaging = await seedSharedProfile(fixture, CostProfileType.OTHER);
      const shipping = await seedSharedProfile(fixture, CostProfileType.OTHER);
      await attachCostProfiles(
        fixture.orgId,
        [packaging.id, shipping.id],
        [fixture.variantId],
        fixture.userId,
        ALL_STORES,
      );

      await replaceCostProfilesForVariants(
        fixture.orgId,
        [fixture.variantId],
        [],
        fixture.userId,
        ALL_STORES,
      );

      expect(await linkedProfileIds(fixture)).toEqual([fixture.ownProfileId]);
      const removals = await removalsOf(fixture);
      expect(removals.map((removal) => removal.profileId).sort()).toEqual(
        [packaging.id, shipping.id].sort(),
      );
    });

    it('replace with an extra-expense-only set keeps the quick amount link', async () => {
      const fixture = await seedQuickCostedVariant();
      const packaging = await seedSharedProfile(fixture, CostProfileType.OTHER);
      const shipping = await seedSharedProfile(fixture, CostProfileType.OTHER);
      await attachCostProfiles(
        fixture.orgId,
        [shipping.id],
        [fixture.variantId],
        fixture.userId,
        ALL_STORES,
      );

      const result = await replaceCostProfilesForVariants(
        fixture.orgId,
        [fixture.variantId],
        [packaging.id],
        fixture.userId,
        ALL_STORES,
      );

      expect(result.changedVariantCount).toBe(1);
      expect(await linkedProfileIds(fixture)).toEqual([fixture.ownProfileId, packaging.id].sort());
      const removals = await removalsOf(fixture);
      expect(removals.map((removal) => removal.profileId)).toEqual([shipping.id]);
    });

    it('an extra-expense-only replace on a variant already on it keeps the quick amount and answers 0', async () => {
      const fixture = await seedQuickCostedVariant();
      const packaging = await seedSharedProfile(fixture, CostProfileType.OTHER);
      await attachCostProfiles(
        fixture.orgId,
        [packaging.id],
        [fixture.variantId],
        fixture.userId,
        ALL_STORES,
      );

      const result = await replaceCostProfilesForVariants(
        fixture.orgId,
        [fixture.variantId],
        [packaging.id],
        fixture.userId,
        ALL_STORES,
      );

      expect(result.variantsAffected).toBe(0);
      expect(result.changedVariantCount).toBe(0);
      expect(await linkedProfileIds(fixture)).toEqual([fixture.ownProfileId, packaging.id].sort());
      expect(await removalsOf(fixture)).toHaveLength(0);
    });

    it('replace with a COGS set deletes the quick amount link and keeps the own profile', async () => {
      const fixture = await seedQuickCostedVariant();
      const packaging = await seedSharedProfile(fixture, CostProfileType.OTHER);
      const cogs = await seedSharedProfile(fixture, CostProfileType.COGS);
      await attachCostProfiles(
        fixture.orgId,
        [packaging.id],
        [fixture.variantId],
        fixture.userId,
        ALL_STORES,
      );
      const before = await ownProfileState(fixture);

      const result = await replaceCostProfilesForVariants(
        fixture.orgId,
        [fixture.variantId],
        [cogs.id],
        fixture.userId,
        ALL_STORES,
      );

      // One variant: its packaging link and its quick amount went, its COGS link came.
      expect(result.changedVariantCount).toBe(1);
      expect(await linkedProfileIds(fixture)).toEqual([cogs.id]);
      const removals = await removalsOf(fixture);
      expect(removals.map((removal) => removal.profileId).sort()).toEqual(
        [fixture.ownProfileId, packaging.id].sort(),
      );
      expect(await ownProfileState(fixture)).toEqual(before);
    });
  });

  // ─── store-access narrowing (MEMBER/VIEWER granted-store gate) ─────────────
  // A MEMBER granted only store A must not attach/detach/replace cost profiles
  // on store B's variants — even though both stores belong to the same org.
  // The service receives the caller's granted store-id list; a variant outside
  // it is rejected exactly like a cross-org variant (non-disclosure).

  describe('store-access narrowing', () => {
    it('attach — a variant in an ungranted store (same org) is rejected', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const storeA = await createStore(org.id);
      const storeB = await createStore(org.id);

      // Profile is in the GRANTED store A; only the variant is in the ungranted
      // store B — so the variant guard is what rejects (422), not the profile guard.
      const profile = await seedProfile(org.id, { storeId: storeA.id });
      const variantB = await seedVariant(org.id, storeB.id);

      // Caller is granted only store A.
      await expect(
        attachCostProfiles(org.id, [profile.id], [variantB.id], user.id, [storeA.id]),
      ).rejects.toBeInstanceOf(CostProfileVariantOrgMismatchError);

      // Nothing was written.
      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variantB.id },
      });
      expect(links).toHaveLength(0);
    });

    it('attach — a variant in a granted store succeeds', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const storeA = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: storeA.id });
      const variantA = await seedVariant(org.id, storeA.id);

      const result = await attachCostProfiles(org.id, [profile.id], [variantA.id], user.id, [
        storeA.id,
      ]);
      expect(result.attached).toBe(1);
    });

    it('replace — an ungranted-store variant is rejected before any delete runs', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const storeA = await createStore(org.id);
      const storeB = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: storeB.id });
      const variantB = await seedVariant(org.id, storeB.id);
      // Pre-existing link on store B (as if an OWNER attached it earlier).
      await attachCostProfiles(org.id, [profile.id], [variantB.id], user.id, ALL_STORES);

      await expect(
        replaceCostProfilesForVariants(org.id, [variantB.id], [], user.id, [storeA.id]),
      ).rejects.toBeInstanceOf(CostProfileVariantOrgMismatchError);

      // The guard runs before the transaction, so the existing link survives.
      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variantB.id },
      });
      expect(links).toHaveLength(1);
    });

    it('detach — an ungranted-store variant is rejected', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const storeA = await createStore(org.id);
      const storeB = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: storeB.id });
      const variantB = await seedVariant(org.id, storeB.id);
      await attachCostProfiles(org.id, [profile.id], [variantB.id], user.id, ALL_STORES);

      // Both the profile and the variant live in the ungranted store B; the
      // profile guard runs first, so the ungranted-store profile is invisible → 404
      // (uniform non-disclosure — no 422-vs-404 existence oracle).
      await expect(
        detachCostProfiles(org.id, [profile.id], [variantB.id], [storeA.id]),
      ).rejects.toBeInstanceOf(CostProfileNotFoundError);
    });

    it('detach — an archived profile in an ungranted store is CostProfileNotFoundError', async () => {
      const org = await createOrganization();
      const storeA = await createStore(org.id);
      const storeB = await createStore(org.id);

      const archivedB = await seedProfile(org.id, { storeId: storeB.id, archived: true });
      const variantB = await seedVariant(org.id, storeB.id);
      await seedLink(org.id, archivedB.id, variantB.id);

      // Detach accepts an archived profile, but an ungranted store's profile stays
      // invisible: the store filter hides it, so it reads as missing → 404.
      await expect(
        detachCostProfiles(org.id, [archivedB.id], [variantB.id], [storeA.id]),
      ).rejects.toBeInstanceOf(CostProfileNotFoundError);

      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variantB.id },
      });
      expect(links).toHaveLength(1);
    });
  });

  // ─── listCostProfilesForVariant ───────────────────────────────────────────

  describe('listCostProfilesForVariant', () => {
    it('returns attached non-archived profiles with their link quantity, ordered by name', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const variant = await seedVariant(org.id, store.id);
      // Created and attached in an order that is neither the name order nor its reverse.
      const ids = new Map<string, string>();
      for (const [name, quantity] of [
        ['Profile B', undefined],
        ['Profile C', 10],
        ['Profile A', 3],
      ] as const) {
        const profile = await seedProfile(org.id, { storeId: store.id, name });
        ids.set(name, profile.id);
        await attachCostProfiles(org.id, [profile.id], [variant.id], user.id, ALL_STORES, quantity);
      }

      const { profiles, quickAmount } = await listCostProfilesForVariant(
        org.id,
        variant.id,
        ALL_STORES,
      );

      expect(quickAmount).toBeNull();
      expect(profiles.map(({ id, linkQuantity }) => ({ id, linkQuantity }))).toEqual([
        { id: ids.get('Profile A'), linkQuantity: 3 },
        { id: ids.get('Profile B'), linkQuantity: 1 },
        { id: ids.get('Profile C'), linkQuantity: 10 },
      ]);
    });

    it('returns empty list when no profiles are attached', async () => {
      const org = await createOrganization();
      const store = await createStore(org.id);
      const variant = await seedVariant(org.id, store.id);

      const { profiles, quickAmount } = await listCostProfilesForVariant(
        org.id,
        variant.id,
        ALL_STORES,
      );
      expect(profiles).toHaveLength(0);
      expect(quickAmount).toBeNull();
    });

    it("returns the variant's quick amount apart from its listed profiles", async () => {
      const org = await createOrganization();
      const store = await createStore(org.id);
      const variant = await seedVariant(org.id, store.id);
      const own = await createQuickCost(org.id, store.id, variant.id, {
        amountGross: '0',
        vatRate: 10,
      });

      const { profiles, quickAmount } = await listCostProfilesForVariant(
        org.id,
        variant.id,
        ALL_STORES,
      );

      // The own profile is never listed; a zero quick amount is still an entry.
      expect(profiles.map((profile) => profile.id)).not.toContain(own.id);
      expect(quickAmount).toEqual({ amountGross: '0.00', vatRate: 10 });
    });

    it('throws CostProfileVariantOrgMismatchError for a cross-org variant', async () => {
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const storeB = await createStore(orgB.id);

      const variantB = await seedVariant(orgB.id, storeB.id);

      await expect(
        listCostProfilesForVariant(orgA.id, variantB.id, ALL_STORES),
      ).rejects.toBeInstanceOf(CostProfileVariantOrgMismatchError);
    });
  });

  // ─── profit recompute queueing ────────────────────────────────────────────

  describe('profit recompute queueing', () => {
    it('queues the non-final orders of variants attached, detached or replaced, never a final one', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);

      const profile = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);

      // Seller inputs still follow the order's day: every link change reaches it.
      const order = await createOrder(org.id, store.id);
      await createOrderItem(order.id, org.id, { productVariantId: variant.id });
      // Same variant, but the day-close pass made the seller inputs final: never queued.
      const finalOrder = await createOrder(org.id, store.id, { sellerInputsFinalAt: new Date() });
      await createOrderItem(finalOrder.id, org.id, { productVariantId: variant.id });

      const requestReason = async (orderId: string): Promise<ProfitRecomputeReason | undefined> =>
        (await prisma.profitRecomputeRequest.findUnique({ where: { orderId } }))?.reason;
      const clearRequest = async (): Promise<void> => {
        await prisma.profitRecomputeRequest.deleteMany({ where: { orderId: order.id } });
      };

      // attach → queued
      await attachCostProfiles(org.id, [profile.id], [variant.id], user.id, ALL_STORES);
      expect(await requestReason(order.id)).toBe(ProfitRecomputeReason.COST_CHANGED);
      expect(await requestReason(finalOrder.id)).toBeUndefined();

      // detach → queued again (clear first so each op must re-enqueue on its own)
      await clearRequest();
      await detachCostProfiles(org.id, [profile.id], [variant.id], ALL_STORES);
      expect(await requestReason(order.id)).toBe(ProfitRecomputeReason.COST_CHANGED);
      expect(await requestReason(finalOrder.id)).toBeUndefined();

      // replace → queued again
      await clearRequest();
      await replaceCostProfilesForVariants(org.id, [variant.id], [profile.id], user.id, ALL_STORES);
      expect(await requestReason(order.id)).toBe(ProfitRecomputeReason.COST_CHANGED);
      expect(await requestReason(finalOrder.id)).toBeUndefined();
    });
  });

  // --- store cost lock ---

  describe('store cost lock', () => {
    it('an attach waits while another transaction holds the store cost lock and commits after its release', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);
      const profile = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);

      const held = await holdStoreCostLock(store.id);
      const outcome = attachCostProfiles(
        org.id,
        [profile.id],
        [variant.id],
        user.id,
        ALL_STORES,
      ).then(
        (result) => result,
        (err: unknown) => err,
      );
      try {
        // Barrier: the attach is a waiter on the very lock the holder has.
        await waitUntilWaitingOn(held.pid);
        expect(
          await prisma.productVariantCostProfile.count({
            where: { productVariantId: variant.id, organizationId: org.id },
          }),
        ).toBe(0);
      } finally {
        // Release first, then drain the writer, so no transaction outlives the test.
        await held.release();
        await outcome;
      }

      expect(await outcome).toEqual({
        attached: 1,
        updated: 0,
        changedVariantCount: 1,
        bufferEntriesPromoted: 0,
      });
      const links = await prisma.productVariantCostProfile.findMany({
        where: { productVariantId: variant.id, organizationId: org.id },
      });
      expect(links.map((link) => link.profileId)).toEqual([profile.id]);
    });

    it('a link quantity edit waits while another transaction holds the store cost lock and commits after its release', async () => {
      const org = await createOrganization();
      const store = await createStore(org.id);
      const profile = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);
      const link = await seedLink(org.id, profile.id, variant.id);
      const storedQuantity = async (): Promise<number> =>
        (await prisma.productVariantCostProfile.findUniqueOrThrow({ where: { id: link.id } }))
          .quantity;

      const held = await holdStoreCostLock(store.id);
      const outcome = setCostLinkQuantity(org.id, variant.id, profile.id, 10, ALL_STORES).then(
        (result) => result,
        (err: unknown) => err,
      );
      try {
        // Barrier: the edit is a waiter on the very lock the holder has.
        await waitUntilWaitingOn(held.pid);
        expect(await storedQuantity()).toBe(1);
      } finally {
        // Release first, then drain the writer, so no transaction outlives the test.
        await held.release();
        await outcome;
      }

      expect(await outcome).toEqual({ quantity: 10, changed: true });
      expect(await storedQuantity()).toBe(10);
    });

    it('an attach whose profile was archived while it waited for the lock answers CostProfileArchivedCannotAttachError and writes nothing', async () => {
      const user = await createUserProfile();
      const org = await createOrganization();
      const store = await createStore(org.id);
      const profile = await seedProfile(org.id, { storeId: store.id });
      const variant = await seedVariant(org.id, store.id);
      const order = await createOrder(org.id, store.id);
      await createOrderItem(order.id, org.id, { productVariantId: variant.id });

      const held = await holdStoreCostLock(store.id);
      const outcome = attachCostProfiles(
        org.id,
        [profile.id],
        [variant.id],
        user.id,
        ALL_STORES,
      ).then(
        () => null,
        (err: unknown) => err,
      );
      try {
        // The guards passed before the transaction; the attach now waits on the lock.
        await waitUntilWaitingOn(held.pid);
        const archivedRows = await prisma.$executeRaw`
          UPDATE cost_profiles
             SET archived_at = now(), updated_at = now()
           WHERE id = ${profile.id}::uuid
             AND organization_id = ${org.id}::uuid`;
        expect(archivedRows).toBe(1);
      } finally {
        await held.release();
        await outcome;
      }

      const error = await outcome;
      expect(error).toBeInstanceOf(CostProfileArchivedCannotAttachError);
      expect(
        await prisma.productVariantCostProfile.count({
          where: { productVariantId: variant.id, organizationId: org.id },
        }),
      ).toBe(0);
      expect(
        await prisma.profitRecomputeRequest.count({
          where: { organizationId: org.id, orderId: order.id },
        }),
      ).toBe(0);
    });
  });
});
