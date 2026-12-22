/**
 * A quick-cost set racing a COGS attach on the same variant (cost entry redesign, slice
 * 1, plan T8). Both writers take the store cost lock first, so they serialize: whichever
 * commits second sees the first one's rows and keeps the variant at exactly one purchase
 * source. Barrier: a test transaction holds the store lock, both writers are seen waiting
 * on it in pg_locks, then the lock is released.
 *
 * A quick-amount convert queued behind a set on the same store lock runs on the set's
 * committed rows: it converts the amount the set wrote and appends the next version.
 */

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import { CostProfileScope, CostProfileType } from '@pazarsync/db/enums';
import { acquireStoreCostLock } from '@pazarsync/profit';

import { QuickCostPurchaseProfileConflictError } from '@/lib/errors';
import { attachCostProfiles } from '@/services/cost-profile-attachment.service';
import { convertQuickCostToProfile, setQuickCost } from '@/services/quick-cost.service';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  createCostProfile,
  createOrganization,
  createProduct,
  createProductVariant,
  createStore,
  createUserProfile,
} from '../../helpers/factories';

// --- Store cost lock helpers ---

/** The holder transaction's own timeout: well past every wait in the test. */
const HOLDER_TX_OPTIONS = { maxWait: 5_000, timeout: 30_000 } as const;
/** How long the test waits for the writers to show up as waiters in pg_locks. */
const WAITER_DEADLINE_MS = 5_000;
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

/** Resolves once `count` writers wait on the held lock; fails past the deadline. */
async function waitUntilWaitersOn(holderPid: number, count: number): Promise<void> {
  const deadline = Date.now() + WAITER_DEADLINE_MS;
  while (Date.now() < deadline) {
    if ((await waitersOnHeldLock(holderPid)) >= count) return;
    await new Promise<void>((resolve) => setTimeout(resolve, WAITER_POLL_MS));
  }
  throw new Error(`fewer than ${String(count)} writers waited on the held store cost lock`);
}

// --- Seed ---

async function seedFixture() {
  const user = await createUserProfile();
  const org = await createOrganization();
  const store = await createStore(org.id);
  const product = await createProduct(org.id, store.id);
  const variant = await createProductVariant(org.id, store.id, product.id);
  await prisma.productVariant.update({ where: { id: variant.id }, data: { vatRate: 20 } });
  const cogs = await createCostProfile(org.id, { storeId: store.id, type: CostProfileType.COGS });
  return {
    userId: user.id,
    orgId: org.id,
    storeId: store.id,
    variantId: variant.id,
    cogsProfileId: cogs.id,
  };
}

describe('quick-cost set racing a COGS attach', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('serializes on the store cost lock and leaves exactly one purchase source', async () => {
    const fx = await seedFixture();
    const holder = await holdStoreCostLock(fx.storeId);

    const quickSet = setQuickCost({
      orgId: fx.orgId,
      actorId: fx.userId,
      accessibleStoreIds: null,
      target: { kind: 'VARIANTS', variantIds: [fx.variantId] },
      amountGross: '10.00',
      vatRate: 20,
      detachPurchaseProfiles: false,
    });
    const attach = attachCostProfiles(
      fx.orgId,
      [fx.cogsProfileId],
      [fx.variantId],
      fx.userId,
      null,
    );
    const settled = Promise.allSettled([quickSet, attach]);
    try {
      // Barrier: both writers wait on the held store cost lock before either writes.
      await waitUntilWaitersOn(holder.pid, 2);
      expect(await prisma.productVariantCostProfile.count()).toBe(0);
      expect(
        await prisma.costProfile.count({ where: { scope: CostProfileScope.LISTING_OWN } }),
      ).toBe(0);
    } finally {
      await holder.release();
    }

    const [setOutcome, attachOutcome] = await settled;
    expect(attachOutcome.status).toBe('fulfilled');
    if (setOutcome.status === 'rejected') {
      // The attach committed first: the quick set saw the active COGS link and refused.
      expect(setOutcome.reason).toBeInstanceOf(QuickCostPurchaseProfileConflictError);
    }

    // Either order ends with the SHARED COGS link as the only purchase source: a quick set
    // that committed first had its own link removed by the attach.
    const purchaseLinks = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: fx.variantId, profile: { type: CostProfileType.COGS } },
      select: { profileId: true },
    });
    expect(purchaseLinks).toEqual([{ profileId: fx.cogsProfileId }]);

    const ownProfiles = await prisma.costProfile.findMany({
      where: { ownerVariantId: fx.variantId },
      select: { id: true },
    });
    const removals = await prisma.costLinkRemoval.findMany({
      where: { productVariantId: fx.variantId },
      select: { profileId: true },
    });
    if (setOutcome.status === 'fulfilled') {
      expect(ownProfiles).toHaveLength(1);
      expect(removals).toEqual([{ profileId: ownProfiles[0]?.id }]);
    } else {
      expect(ownProfiles).toEqual([]);
      expect(removals).toEqual([]);
    }
  });
});

describe('quick-amount convert waiting behind a quick-cost set', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('a convert waiting on the store lock runs after the set queued before it: the profile ends SHARED with the set amount, consecutive versions, one purchase source', async () => {
    const fx = await seedFixture();
    const target = { kind: 'VARIANTS' as const, variantIds: [fx.variantId] };
    await setQuickCost({
      orgId: fx.orgId,
      actorId: fx.userId,
      accessibleStoreIds: null,
      target,
      amountGross: '10.00',
      vatRate: 20,
      detachPurchaseProfiles: false,
    });
    const own = await prisma.costProfile.findUniqueOrThrow({
      where: { ownerVariantId: fx.variantId },
    });

    const holder = await holdStoreCostLock(fx.storeId);
    let settled: Promise<[PromiseSettledResult<unknown>, PromiseSettledResult<unknown>]>;
    try {
      // Postgres grants a released lock to its waiters in queue order, so the set, queued
      // first, runs first and the convert runs on its committed rows.
      const quickSet = setQuickCost({
        orgId: fx.orgId,
        actorId: fx.userId,
        accessibleStoreIds: null,
        target,
        amountGross: '25.00',
        vatRate: 20,
        detachPurchaseProfiles: false,
      });
      // Keeps an early rejection from going unhandled until both are awaited below.
      quickSet.catch(() => undefined);
      await waitUntilWaitersOn(holder.pid, 1);
      const convert = convertQuickCostToProfile({
        orgId: fx.orgId,
        actorId: fx.userId,
        accessibleStoreIds: null,
        variantId: fx.variantId,
        name: 'Converted',
      });
      settled = Promise.allSettled([quickSet, convert]);
      // Barrier: both writers wait on the held store cost lock before either writes.
      await waitUntilWaitersOn(holder.pid, 2);
      const before = await prisma.costProfile.findUniqueOrThrow({ where: { id: own.id } });
      expect(before.scope).toBe(CostProfileScope.LISTING_OWN);
      expect(before.amountGross.toString()).toBe('10');
    } finally {
      await holder.release();
    }

    const [setOutcome, convertOutcome] = await settled;
    expect(setOutcome.status).toBe('fulfilled');
    expect(convertOutcome.status).toBe('fulfilled');

    const profile = await prisma.costProfile.findUniqueOrThrow({
      where: { id: own.id },
      include: { versions: { orderBy: { version: 'asc' } } },
    });
    expect(profile).toMatchObject({
      scope: CostProfileScope.SHARED,
      name: 'Converted',
      ownerVariantId: null,
    });
    expect(profile.amountGross.toString()).toBe('25');
    expect(profile.versions.map((v) => [v.version, v.name, v.changedFields])).toEqual([
      [1, null, []],
      [2, null, ['amountGross']],
      [3, 'Converted', ['name', 'scope']],
    ]);
    expect(profile.versions[2]?.amountGross.toString()).toBe('25');

    const purchaseLinks = await prisma.productVariantCostProfile.findMany({
      where: { productVariantId: fx.variantId, profile: { type: CostProfileType.COGS } },
      select: { profileId: true },
    });
    expect(purchaseLinks).toEqual([{ profileId: own.id }]);
  });
});
