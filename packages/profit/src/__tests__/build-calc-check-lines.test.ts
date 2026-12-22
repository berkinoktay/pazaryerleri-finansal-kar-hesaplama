/**
 * Integration tests for buildCalcCheckLines (plan PR-2c, Gorev 3; PR-3b cost rule;
 * PR-1 day-end inputs): each order line is resolved by barcode inside its store and
 * carries the cost of a link in force at `at` (attached by then, its profile's version
 * at `at` not an archive version), its effective desi at `at` (seller override, else
 * the Trendyol desi; empty when neither exists; 0 is a real desi) and its digital
 * flag, read in the variant query plus one day-end loader call.
 *
 * Requires: `supabase start` + `pnpm db:test-setup` before running.
 */

import { randomUUID } from 'node:crypto';

import { prisma } from '@pazarsync/db';
import { CostProfileType, ProfitRule } from '@pazarsync/db/enums';
import { getBusinessDayRange, getBusinessDayRangeOfDate } from '@pazarsync/utils';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildCalcCheckLines } from '../build-calc-check-lines';
import { costDecisionTime } from '../core/seller-costs/cost-profile-in-force';
import {
  attachCostProfile,
  attachQuickCost,
  createAdditionalStore,
  ensureDbReachable,
  truncateAll,
} from '../persistence/__tests__/helpers/melontik-parcel';
import {
  purchaseCostRuleFrom,
  setProfitRuleCutover,
} from '../persistence/__tests__/helpers/profit-rule-cutovers';

async function createOrg(): Promise<string> {
  const org = await prisma.organization.create({
    data: { name: 'Calc Check Org', slug: `calc-check-${randomUUID().slice(0, 8)}` },
  });
  return org.id;
}

async function createVariant(params: {
  readonly organizationId: string;
  readonly storeId: string;
  readonly barcode: string;
  readonly syncedDimensionalWeight: string | null;
  readonly dimensionalWeightOverride?: string | null;
  readonly isDigital?: boolean;
}): Promise<string> {
  const product = await prisma.product.create({
    data: {
      organizationId: params.organizationId,
      storeId: params.storeId,
      platformContentId: BigInt(Math.floor(Math.random() * 1e9)),
      productMainId: `pm-${params.barcode}-${randomUUID().slice(0, 6)}`,
      title: `Calc ${params.barcode}`,
    },
  });
  const variant = await prisma.productVariant.create({
    data: {
      organizationId: params.organizationId,
      storeId: params.storeId,
      productId: product.id,
      platformVariantId: BigInt(Math.floor(Math.random() * 1e12)),
      barcode: params.barcode,
      stockCode: `sk-${params.barcode}`,
      salePrice: '100',
      listPrice: '100',
      syncedDimensionalWeight: params.syncedDimensionalWeight,
      dimensionalWeightOverride: params.dimensionalWeightOverride ?? null,
      isDigital: params.isDigital ?? false,
    },
  });
  return variant.id;
}

/**
 * Archives a profile the way the cost-profile service does: the profile row is
 * stamped and an archive version (archivedAt = effectiveFrom = the archive instant)
 * is appended after the existing ones.
 */
async function archiveProfile(profileId: string, archivedAt: Date): Promise<void> {
  const profile = await prisma.costProfile.findUniqueOrThrow({
    where: { id: profileId },
    include: { versions: { select: { version: true } } },
  });
  const nextVersion = Math.max(0, ...profile.versions.map((v) => v.version)) + 1;
  await prisma.costProfileVersion.create({
    data: {
      profileId,
      organizationId: profile.organizationId,
      version: nextVersion,
      name: profile.name,
      type: profile.type,
      amountGross: profile.amountGross,
      vatRate: profile.vatRate,
      archivedAt,
      changedFields: ['archivedAt'],
      changedAt: archivedAt,
      effectiveFrom: archivedAt,
    },
  });
  await prisma.costProfile.update({ where: { id: profileId }, data: { archivedAt } });
}

// The decision time of today's order: the end of today's business day.
function todayDecisionTime(): Date {
  return getBusinessDayRange(new Date()).end;
}

// A fixed past business day's end, for the attach/archive timing cases.
const PAST_AT = getBusinessDayRange(new Date('2026-06-05T08:00:00Z')).end;
const ONE_SECOND_MS = 1000;
const ONE_MINUTE_MS = 60 * 1000;
const ONE_DAY_MS = 24 * 60 * 60 * 1000;

describe('buildCalcCheckLines', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('carries the effective desi (override ?? synced), an empty desi as null and 0 as a real desi', async () => {
    const organizationId = await createOrg();
    const storeId = await createAdditionalStore({ organizationId, name: 'Store A' });
    const overrideId = await createVariant({
      organizationId,
      storeId,
      barcode: 'OVR',
      syncedDimensionalWeight: '1',
      dimensionalWeightOverride: '2.5',
    });
    const syncedId = await createVariant({
      organizationId,
      storeId,
      barcode: 'SYN',
      syncedDimensionalWeight: '1.5',
    });
    const zeroId = await createVariant({
      organizationId,
      storeId,
      barcode: 'ZERO',
      syncedDimensionalWeight: '0',
    });
    const overrideZeroId = await createVariant({
      organizationId,
      storeId,
      barcode: 'OVR-ZERO',
      syncedDimensionalWeight: '3',
      dimensionalWeightOverride: '0',
    });
    const noneId = await createVariant({
      organizationId,
      storeId,
      barcode: 'NONE',
      syncedDimensionalWeight: null,
    });
    await attachCostProfile({
      organizationId,
      storeId,
      productVariantId: overrideId,
      amountGross: '40.00',
      vatRate: '20',
    });

    const lines = await buildCalcCheckLines(prisma, {
      organizationId,
      storeId,
      lines: [
        { barcode: 'OVR' },
        { barcode: 'SYN' },
        { barcode: 'ZERO' },
        { barcode: 'OVR-ZERO' },
        { barcode: 'NONE' },
      ],
      at: todayDecisionTime(),
    });

    expect(lines).toEqual([
      {
        barcode: 'OVR',
        variantId: overrideId,
        unitCostSnapshotNet: '40',
        unitDesi: '2.5',
        isDigital: false,
      },
      {
        barcode: 'SYN',
        variantId: syncedId,
        unitCostSnapshotNet: null,
        unitDesi: '1.5',
        isDigital: false,
      },
      {
        barcode: 'ZERO',
        variantId: zeroId,
        unitCostSnapshotNet: null,
        unitDesi: '0',
        isDigital: false,
      },
      {
        barcode: 'OVR-ZERO',
        variantId: overrideZeroId,
        unitCostSnapshotNet: null,
        unitDesi: '0',
        isDigital: false,
      },
      {
        barcode: 'NONE',
        variantId: noneId,
        unitCostSnapshotNet: null,
        unitDesi: null,
        isDigital: false,
      },
    ]);
  });

  it('carries the digital flag of the variant', async () => {
    const organizationId = await createOrg();
    const storeId = await createAdditionalStore({ organizationId, name: 'Store A' });
    const digitalId = await createVariant({
      organizationId,
      storeId,
      barcode: 'DIG',
      syncedDimensionalWeight: null,
      isDigital: true,
    });

    const [lineResult] = await buildCalcCheckLines(prisma, {
      organizationId,
      storeId,
      lines: [{ barcode: 'DIG' }],
      at: todayDecisionTime(),
    });

    expect(lineResult).toEqual({
      barcode: 'DIG',
      variantId: digitalId,
      unitCostSnapshotNet: null,
      unitDesi: null,
      isDigital: true,
    });
  });

  it('an unresolved line (unknown barcode, or a barcode of another store) has no variant, desi or digital flag', async () => {
    const organizationId = await createOrg();
    const storeId = await createAdditionalStore({ organizationId, name: 'Store A' });
    const otherStoreId = await createAdditionalStore({ organizationId, name: 'Store B' });
    await createVariant({
      organizationId,
      storeId: otherStoreId,
      barcode: 'OTHER-STORE',
      syncedDimensionalWeight: '2',
      isDigital: true,
    });

    const lines = await buildCalcCheckLines(prisma, {
      organizationId,
      storeId,
      lines: [{ barcode: 'UNKNOWN' }, { barcode: 'OTHER-STORE' }],
      at: todayDecisionTime(),
    });

    expect(lines).toEqual([
      {
        barcode: 'UNKNOWN',
        variantId: null,
        unitCostSnapshotNet: null,
        unitDesi: null,
        isDigital: false,
      },
      {
        barcode: 'OTHER-STORE',
        variantId: null,
        unitCostSnapshotNet: null,
        unitDesi: null,
        isDigital: false,
      },
    ]);
  });

  it("does not resolve another organization's variant, even with that store id and barcode", async () => {
    const ownOrganizationId = await createOrg();
    const otherOrganizationId = await createOrg();
    const otherStoreId = await createAdditionalStore({
      organizationId: otherOrganizationId,
      name: 'Other Org Store',
    });
    const otherVariantId = await createVariant({
      organizationId: otherOrganizationId,
      storeId: otherStoreId,
      barcode: 'OTHER-ORG',
      syncedDimensionalWeight: '2',
    });
    await attachCostProfile({
      organizationId: otherOrganizationId,
      storeId: otherStoreId,
      productVariantId: otherVariantId,
      amountGross: '40.00',
      vatRate: '20',
    });

    const lines = await buildCalcCheckLines(prisma, {
      organizationId: ownOrganizationId,
      storeId: otherStoreId,
      lines: [{ barcode: 'OTHER-ORG' }],
      at: todayDecisionTime(),
    });

    expect(lines).toEqual([
      {
        barcode: 'OTHER-ORG',
        variantId: null,
        unitCostSnapshotNet: null,
        unitDesi: null,
        isDigital: false,
      },
    ]);

    // Positive control: the owning organization resolves the same line.
    const [ownedLine] = await buildCalcCheckLines(prisma, {
      organizationId: otherOrganizationId,
      storeId: otherStoreId,
      lines: [{ barcode: 'OTHER-ORG' }],
      at: todayDecisionTime(),
    });
    expect(ownedLine?.variantId).toBe(otherVariantId);
  });

  describe('cost links in force at the decision time', () => {
    async function seedStoreVariant(
      barcode: string,
    ): Promise<{ organizationId: string; storeId: string; variantId: string }> {
      const organizationId = await createOrg();
      const storeId = await createAdditionalStore({ organizationId, name: 'Store A' });
      const variantId = await createVariant({
        organizationId,
        storeId,
        barcode,
        syncedDimensionalWeight: '1',
      });
      return { organizationId, storeId, variantId };
    }

    it('a variant whose only linked profile is archived has no cost', async () => {
      const { organizationId, storeId, variantId } = await seedStoreVariant('ARCHIVED');
      const profileId = await attachCostProfile({
        organizationId,
        storeId,
        productVariantId: variantId,
        amountGross: '40.00',
        vatRate: '20',
      });
      await archiveProfile(profileId, new Date(Date.now() - ONE_DAY_MS));

      const [line] = await buildCalcCheckLines(prisma, {
        organizationId,
        storeId,
        lines: [{ barcode: 'ARCHIVED' }],
        at: todayDecisionTime(),
      });

      expect(line).toEqual({
        barcode: 'ARCHIVED',
        variantId,
        unitCostSnapshotNet: null,
        unitDesi: '1',
        isDigital: false,
      });
    });

    it('an older active link counts when the newest link is archived', async () => {
      const { organizationId, storeId, variantId } = await seedStoreVariant('OLDER');
      await attachCostProfile({
        organizationId,
        storeId,
        productVariantId: variantId,
        amountGross: '30.00',
        vatRate: '20',
        attachedAt: new Date('2026-01-01T00:00:00Z'),
      });
      const newerProfileId = await attachCostProfile({
        organizationId,
        storeId,
        productVariantId: variantId,
        amountGross: '50.00',
        vatRate: '20',
        attachedAt: new Date('2026-02-01T00:00:00Z'),
      });
      await archiveProfile(newerProfileId, new Date(Date.now() - ONE_DAY_MS));

      const [line] = await buildCalcCheckLines(prisma, {
        organizationId,
        storeId,
        lines: [{ barcode: 'OLDER' }],
        at: todayDecisionTime(),
      });

      expect(line?.unitCostSnapshotNet).toBe('30');
    });

    it('a link attached after `at` does not count', async () => {
      const { organizationId, storeId, variantId } = await seedStoreVariant('LATE-LINK');
      await attachCostProfile({
        organizationId,
        storeId,
        productVariantId: variantId,
        amountGross: '40.00',
        vatRate: '20',
        attachedAt: new Date(PAST_AT.getTime() + ONE_MINUTE_MS),
      });

      const [line] = await buildCalcCheckLines(prisma, {
        organizationId,
        storeId,
        lines: [{ barcode: 'LATE-LINK' }],
        at: PAST_AT,
      });

      expect(line?.variantId).toBe(variantId);
      expect(line?.unitCostSnapshotNet).toBeNull();
    });

    it('a profile with no version row does not count', async () => {
      const { organizationId, storeId, variantId } = await seedStoreVariant('NO-VERSION');
      const profile = await prisma.costProfile.create({
        data: {
          organizationId,
          storeId,
          name: `COGS ${randomUUID().slice(0, 8)}`,
          type: 'COGS',
          amountGross: '40.00',
          vatRate: '20',
        },
      });
      await prisma.productVariantCostProfile.create({
        data: {
          organizationId,
          productVariantId: variantId,
          profileId: profile.id,
          attachedAt: new Date('2026-01-01T00:00:00Z'),
        },
      });

      const [line] = await buildCalcCheckLines(prisma, {
        organizationId,
        storeId,
        lines: [{ barcode: 'NO-VERSION' }],
        at: todayDecisionTime(),
      });

      expect(line?.variantId).toBe(variantId);
      expect(line?.unitCostSnapshotNet).toBeNull();
    });

    it('a profile archived after `at` still counts', async () => {
      const { organizationId, storeId, variantId } = await seedStoreVariant('LATE-ARCHIVE');
      const profileId = await attachCostProfile({
        organizationId,
        storeId,
        productVariantId: variantId,
        amountGross: '40.00',
        vatRate: '20',
      });
      await archiveProfile(profileId, new Date(PAST_AT.getTime() + ONE_MINUTE_MS));

      const [line] = await buildCalcCheckLines(prisma, {
        organizationId,
        storeId,
        lines: [{ barcode: 'LATE-ARCHIVE' }],
        at: PAST_AT,
      });

      expect(line?.unitCostSnapshotNet).toBe('40');
    });
  });

  // The purchase cost rule: from the stored cutover on, only a purchase version (a quick
  // amount or a product cost profile) gives the line a cost. PAST_AT is the end of the
  // business day PAST_DAY; a cutover at that day's start puts it under the rule, a cutover
  // at the next day's start (PAST_AT itself) leaves it on the old rule.
  describe('purchase cost rule', () => {
    const PAST_DAY = new Date('2026-06-05T08:00:00Z');
    const NEXT_DAY = new Date(PAST_DAY.getTime() + ONE_DAY_MS);

    async function seedStoreVariant(
      barcode: string,
    ): Promise<{ organizationId: string; storeId: string; variantId: string }> {
      const organizationId = await createOrg();
      const storeId = await createAdditionalStore({ organizationId, name: 'Store A' });
      const variantId = await createVariant({
        organizationId,
        storeId,
        barcode,
        syncedDimensionalWeight: '1',
      });
      return { organizationId, storeId, variantId };
    }

    async function costAt(
      scope: { organizationId: string; storeId: string },
      barcode: string,
      at: Date,
    ): Promise<string | null> {
      const [line] = await buildCalcCheckLines(prisma, {
        organizationId: scope.organizationId,
        storeId: scope.storeId,
        lines: [{ barcode }],
        at,
      });
      return line?.unitCostSnapshotNet ?? null;
    }

    it('under the rule a line whose only link is an extra expense has no cost; the same line has a cost when the cutover is the next day', async () => {
      const scope = await seedStoreVariant('EXTRA-ONLY');
      await attachCostProfile({
        ...scope,
        productVariantId: scope.variantId,
        amountGross: '12.00',
        vatRate: '20',
        type: CostProfileType.OTHER,
      });

      await purchaseCostRuleFrom(PAST_DAY);
      expect(await costAt(scope, 'EXTRA-ONLY', PAST_AT)).toBeNull();

      await purchaseCostRuleFrom(NEXT_DAY);
      expect(await costAt(scope, 'EXTRA-ONLY', PAST_AT)).toBe('12');
    });

    it('under the rule the newest purchase link prices the line when a newer extra-expense link exists', async () => {
      const scope = await seedStoreVariant('PURCHASE-AND-EXTRA');
      await attachCostProfile({
        ...scope,
        productVariantId: scope.variantId,
        amountGross: '30.00',
        vatRate: '20',
        attachedAt: new Date('2026-01-01T00:00:00Z'),
      });
      await attachCostProfile({
        ...scope,
        productVariantId: scope.variantId,
        amountGross: '50.00',
        vatRate: '20',
        type: CostProfileType.OTHER,
        attachedAt: new Date('2026-02-01T00:00:00Z'),
      });

      await purchaseCostRuleFrom(PAST_DAY);
      expect(await costAt(scope, 'PURCHASE-AND-EXTRA', PAST_AT)).toBe('30');

      // The old rule takes the newest link whatever its role.
      await purchaseCostRuleFrom(NEXT_DAY);
      expect(await costAt(scope, 'PURCHASE-AND-EXTRA', PAST_AT)).toBe('50');
    });

    it('under the rule a quick amount (own profile) counts', async () => {
      const scope = await seedStoreVariant('QUICK-AND-EXTRA');
      await attachQuickCost({
        ...scope,
        productVariantId: scope.variantId,
        amountGross: '45.00',
        vatRate: '20',
      });
      await attachCostProfile({
        ...scope,
        productVariantId: scope.variantId,
        amountGross: '50.00',
        vatRate: '20',
        type: CostProfileType.OTHER,
        attachedAt: new Date('2026-02-01T00:00:00Z'),
      });

      await purchaseCostRuleFrom(PAST_DAY);
      expect(await costAt(scope, 'QUICK-AND-EXTRA', PAST_AT)).toBe('45');
    });

    it('under the rule an archived product cost next to an active extra expense has no cost', async () => {
      const scope = await seedStoreVariant('ARCHIVED-PURCHASE');
      const purchaseProfileId = await attachCostProfile({
        ...scope,
        productVariantId: scope.variantId,
        amountGross: '30.00',
        vatRate: '20',
        attachedAt: new Date('2026-01-01T00:00:00Z'),
      });
      await attachCostProfile({
        ...scope,
        productVariantId: scope.variantId,
        amountGross: '12.00',
        vatRate: '20',
        type: CostProfileType.OTHER,
        attachedAt: new Date('2026-01-01T00:00:00Z'),
      });
      await archiveProfile(purchaseProfileId, new Date(PAST_AT.getTime() - ONE_DAY_MS));

      await purchaseCostRuleFrom(PAST_DAY);
      expect(await costAt(scope, 'ARCHIVED-PURCHASE', PAST_AT)).toBeNull();

      // The old rule: the active extra expense still gives the line a cost.
      await purchaseCostRuleFrom(NEXT_DAY);
      expect(await costAt(scope, 'ARCHIVED-PURCHASE', PAST_AT)).toBe('12');
    });

    it('a past-day line keeps the old rule when its day end equals the cutover', async () => {
      const scope = await seedStoreVariant('BOUNDARY');
      await attachCostProfile({
        ...scope,
        productVariantId: scope.variantId,
        amountGross: '12.00',
        vatRate: '20',
        type: CostProfileType.OTHER,
      });
      // The cutover is the start of 2026-06-06 (Istanbul). An order placed in the last
      // second of 2026-06-05 has its day end exactly at the cutover: the old rule. An
      // order placed at the first second of 2026-06-06 is under the rule.
      const cutoverDay = getBusinessDayRangeOfDate('2026-06-06');
      await setProfitRuleCutover(ProfitRule.PURCHASE_COST_REQUIRED, cutoverDay.start);
      const lastOrderBefore = new Date(cutoverDay.start.getTime() - ONE_SECOND_MS);

      expect(costDecisionTime(lastOrderBefore).getTime()).toBe(cutoverDay.start.getTime());
      expect(await costAt(scope, 'BOUNDARY', costDecisionTime(lastOrderBefore))).toBe('12');
      expect(await costAt(scope, 'BOUNDARY', costDecisionTime(cutoverDay.start))).toBeNull();
    });
  });

  // Same-day edit window (plan PR-1, P1-08): a past-day line is judged by the seller
  // inputs in force at its day end T, rebuilt from the history logs; a write stamped
  // after T does not reach it. Each case also reads today's day end, where the same
  // write does apply (the open day equals the live row).
  describe('seller inputs at the end of the order day', () => {
    function yesterdayDecisionTime(): Date {
      return getBusinessDayRange(new Date(Date.now() - ONE_DAY_MS)).end;
    }

    it('a past-day line whose only link was detached after T still has a cost', async () => {
      const organizationId = await createOrg();
      const storeId = await createAdditionalStore({ organizationId, name: 'Store A' });
      const variantId = await createVariant({
        organizationId,
        storeId,
        barcode: 'DETACHED',
        syncedDimensionalWeight: '1',
      });
      await attachCostProfile({
        organizationId,
        storeId,
        productVariantId: variantId,
        amountGross: '40.00',
        vatRate: '20',
      });
      // Taken before the write, so a run across midnight still detaches after it.
      const pastAt = yesterdayDecisionTime();
      // Detached now: the removal is stamped after yesterday's day end.
      await prisma.productVariantCostProfile.deleteMany({
        where: { organizationId, productVariantId: variantId },
      });

      const [pastLine] = await buildCalcCheckLines(prisma, {
        organizationId,
        storeId,
        lines: [{ barcode: 'DETACHED' }],
        at: pastAt,
      });
      const [todayLine] = await buildCalcCheckLines(prisma, {
        organizationId,
        storeId,
        lines: [{ barcode: 'DETACHED' }],
        at: todayDecisionTime(),
      });

      expect(pastLine?.variantId).toBe(variantId);
      expect(pastLine?.unitCostSnapshotNet).toBe('40');
      expect(todayLine?.unitCostSnapshotNet).toBeNull();
    });

    it('a past-day line whose desi was cleared after T still has its desi', async () => {
      const organizationId = await createOrg();
      const storeId = await createAdditionalStore({ organizationId, name: 'Store A' });
      const variantId = await createVariant({
        organizationId,
        storeId,
        barcode: 'DESI-CLEARED',
        syncedDimensionalWeight: '1.5',
      });
      // Taken before the write, so a run across midnight still changes after it.
      const pastAt = yesterdayDecisionTime();
      // Cleared now: the change is stamped after yesterday's day end.
      await prisma.productVariant.update({
        where: { id: variantId },
        data: { syncedDimensionalWeight: null },
      });

      const [pastLine] = await buildCalcCheckLines(prisma, {
        organizationId,
        storeId,
        lines: [{ barcode: 'DESI-CLEARED' }],
        at: pastAt,
      });
      const [todayLine] = await buildCalcCheckLines(prisma, {
        organizationId,
        storeId,
        lines: [{ barcode: 'DESI-CLEARED' }],
        at: todayDecisionTime(),
      });

      expect(pastLine?.unitDesi).toBe('1.5');
      expect(todayLine?.unitDesi).toBeNull();
    });

    it('a past-day line whose desi was first entered after T has none', async () => {
      const organizationId = await createOrg();
      const storeId = await createAdditionalStore({ organizationId, name: 'Store A' });
      const variantId = await createVariant({
        organizationId,
        storeId,
        barcode: 'DESI-LATE',
        syncedDimensionalWeight: null,
      });
      // Taken before the write, so a run across midnight still changes after it.
      const pastAt = yesterdayDecisionTime();
      // Entered now: the change is stamped after yesterday's day end.
      await prisma.productVariant.update({
        where: { id: variantId },
        data: { dimensionalWeightOverride: '2' },
      });

      const [pastLine] = await buildCalcCheckLines(prisma, {
        organizationId,
        storeId,
        lines: [{ barcode: 'DESI-LATE' }],
        at: pastAt,
      });
      const [todayLine] = await buildCalcCheckLines(prisma, {
        organizationId,
        storeId,
        lines: [{ barcode: 'DESI-LATE' }],
        at: todayDecisionTime(),
      });

      expect(pastLine?.variantId).toBe(variantId);
      expect(pastLine?.unitDesi).toBeNull();
      expect(todayLine?.unitDesi).toBe('2');
    });
  });
});
