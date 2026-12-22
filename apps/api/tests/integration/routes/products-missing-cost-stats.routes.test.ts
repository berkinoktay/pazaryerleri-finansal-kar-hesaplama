/**
 * Integration tests for GET /v1/organizations/:orgId/products/missing-cost-stats.
 *
 * Returns { count, missingProductCount, totalVariants, byStore: [{ storeId,
 * missingCount, missingProductCount, totalVariants }] } over the default
 * listing scope (variants still in Trendyol's feed that are not ARCHIVED).
 * A variant misses cost when no active (non-archived) product cost (COGS)
 * profile is attached, the quick amount included; an extra expense alone does
 * not count. missingProductCount counts each such product once.
 */

import { randomUUID } from 'node:crypto';

import { Decimal } from 'decimal.js';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import type { ProductVariantStatus } from '@pazarsync/db';
import { CostProfileType } from '@pazarsync/db/enums';

import { createApp } from '../../../src/app';
import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  createMembership,
  createOrganization,
  createQuickCost,
  createStore,
} from '../../helpers/factories';

const app = createApp();

// --- Seed helpers ---

async function seedProduct(organizationId: string, storeId: string) {
  return prisma.product.create({
    data: {
      organizationId,
      storeId,
      platformContentId: BigInt(Math.floor(Math.random() * 1_000_000)),
      productMainId: `pm-${randomUUID().slice(0, 8)}`,
      title: 'Test Product',
    },
  });
}

interface SeedVariantOptions {
  // Reuse an existing product to build a multi-variant product.
  productId?: string;
  status?: ProductVariantStatus;
  delisted?: boolean;
}

async function seedVariant(organizationId: string, storeId: string, opts: SeedVariantOptions = {}) {
  const productId = opts.productId ?? (await seedProduct(organizationId, storeId)).id;
  return prisma.productVariant.create({
    data: {
      organizationId,
      storeId,
      productId,
      platformVariantId: BigInt(Math.floor(Math.random() * 1_000_000)),
      barcode: `BC-${randomUUID().slice(0, 8)}`,
      stockCode: `STK-${randomUUID().slice(0, 8)}`,
      salePrice: new Decimal('100.00'),
      listPrice: new Decimal('100.00'),
      status: opts.status ?? 'ON_SALE',
      delistedAt: opts.delisted === true ? new Date() : null,
    },
  });
}

async function attachProfile(
  organizationId: string,
  storeId: string,
  variantId: string,
  opts: { archived?: boolean; type?: CostProfileType } = {},
) {
  const profile = await prisma.costProfile.create({
    data: {
      organizationId,
      storeId,
      name: `Profile ${randomUUID().slice(0, 6)}`,
      type: opts.type ?? CostProfileType.COGS,
      amountGross: new Decimal('10.00'),
      vatRate: 0,
      archivedAt: opts.archived === true ? new Date() : null,
    },
  });
  await prisma.productVariantCostProfile.create({
    data: { organizationId, profileId: profile.id, productVariantId: variantId },
  });
}

interface StoreRow {
  storeId: string;
  missingCount: number;
  missingProductCount: number;
  totalVariants: number;
}

interface MissingStatsBody {
  count: number;
  missingProductCount: number;
  totalVariants: number;
  byStore: StoreRow[];
}

async function setupOrg(): Promise<{ accessToken: string; orgId: string }> {
  const user = await createAuthenticatedTestUser();
  const org = await createOrganization();
  await createMembership(org.id, user.id);
  return { accessToken: user.accessToken, orgId: org.id };
}

async function callStats(
  accessToken: string,
  orgId: string,
): Promise<{ status: number; body: MissingStatsBody }> {
  const res = await app.request(`/v1/organizations/${orgId}/products/missing-cost-stats`, {
    headers: { Authorization: bearer(accessToken) },
  });
  const body = (await res.json()) as MissingStatsBody;
  return { status: res.status, body };
}

// --- Tests ---

describe('GET /v1/organizations/:orgId/products/missing-cost-stats', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('returns 401 without a token', async () => {
    const org = await createOrganization();
    const res = await app.request(`/v1/organizations/${org.id}/products/missing-cost-stats`);
    expect(res.status).toBe(401);
  });

  it('returns 403 when user is not a member', async () => {
    const user = await createAuthenticatedTestUser();
    const otherOrg = await createOrganization();
    const { status } = await callStats(user.accessToken, otherOrg.id);
    expect(status).toBe(403);
  });

  it('returns zeroes when org has no variants', async () => {
    const { accessToken, orgId } = await setupOrg();

    const { status, body } = await callStats(accessToken, orgId);

    expect(status).toBe(200);
    expect(body).toEqual({ count: 0, missingProductCount: 0, totalVariants: 0, byStore: [] });
  });

  it('counts variants with no profiles as missing, one product each', async () => {
    const { accessToken, orgId } = await setupOrg();
    const store = await createStore(orgId);
    await seedVariant(orgId, store.id);
    await seedVariant(orgId, store.id);

    const { status, body } = await callStats(accessToken, orgId);

    expect(status).toBe(200);
    expect(body.count).toBe(2);
    expect(body.missingProductCount).toBe(2);
    expect(body.totalVariants).toBe(2);
    // byStore carries the store's OWN counts so a store-scoped view can render
    // "N products / M variants missing" without mixing in other stores.
    expect(body.byStore).toEqual([
      { storeId: store.id, missingCount: 2, missingProductCount: 2, totalVariants: 2 },
    ]);
  });

  it('does not count variants that have an active profile attached', async () => {
    const { accessToken, orgId } = await setupOrg();
    const store = await createStore(orgId);
    const costed = await seedVariant(orgId, store.id);
    await seedVariant(orgId, store.id);
    await attachProfile(orgId, store.id, costed.id);

    const { body } = await callStats(accessToken, orgId);

    expect(body.count).toBe(1);
    expect(body.missingProductCount).toBe(1);
    expect(body.totalVariants).toBe(2);
  });

  it('does not count a variant whose only cost is a quick amount', async () => {
    const { accessToken, orgId } = await setupOrg();
    const store = await createStore(orgId);
    const quickCosted = await seedVariant(orgId, store.id);
    await seedVariant(orgId, store.id);
    await createQuickCost(orgId, store.id, quickCosted.id);

    const { body } = await callStats(accessToken, orgId);

    expect(body.count).toBe(1);
    expect(body.missingProductCount).toBe(1);
    expect(body.totalVariants).toBe(2);
  });

  it('treats a variant whose only profile is archived as missing', async () => {
    const { accessToken, orgId } = await setupOrg();
    const store = await createStore(orgId);
    const variant = await seedVariant(orgId, store.id);
    await attachProfile(orgId, store.id, variant.id, { archived: true });

    const { body } = await callStats(accessToken, orgId);

    expect(body.count).toBe(1);
    expect(body.missingProductCount).toBe(1);
  });

  it('an extra-expense-only variant counts as missing', async () => {
    const { accessToken, orgId } = await setupOrg();
    const store = await createStore(orgId);
    const extraOnly = await seedVariant(orgId, store.id);
    const costed = await seedVariant(orgId, store.id);
    await attachProfile(orgId, store.id, extraOnly.id, { type: CostProfileType.OTHER });
    await attachProfile(orgId, store.id, costed.id, { type: CostProfileType.OTHER });
    await attachProfile(orgId, store.id, costed.id);

    const { body } = await callStats(accessToken, orgId);

    expect(body.count).toBe(1);
    expect(body.missingProductCount).toBe(1);
    expect(body.totalVariants).toBe(2);
  });

  it('counts a product once when several of its variants miss cost', async () => {
    const { accessToken, orgId } = await setupOrg();
    const store = await createStore(orgId);
    const product = await seedProduct(orgId, store.id);
    await seedVariant(orgId, store.id, { productId: product.id });
    await seedVariant(orgId, store.id, { productId: product.id, status: 'NOT_ON_SALE' });
    const costed = await seedVariant(orgId, store.id, { productId: product.id });
    await attachProfile(orgId, store.id, costed.id);

    const { body } = await callStats(accessToken, orgId);

    expect(body.count).toBe(2);
    expect(body.missingProductCount).toBe(1);
    expect(body.totalVariants).toBe(3);
  });

  it('excludes ARCHIVED and delisted variants from every count', async () => {
    const { accessToken, orgId } = await setupOrg();
    const store = await createStore(orgId);
    await seedVariant(orgId, store.id, { status: 'ARCHIVED' });
    await seedVariant(orgId, store.id, { delisted: true });
    await seedVariant(orgId, store.id, { status: 'LOCKED' });
    const costed = await seedVariant(orgId, store.id, { status: 'BLACKLISTED' });
    await attachProfile(orgId, store.id, costed.id);

    const { body } = await callStats(accessToken, orgId);

    // Only the LOCKED variant is in scope and cost-less; BLACKLISTED is in scope
    // but costed; the ARCHIVED and the delisted variant are out of scope.
    expect(body.count).toBe(1);
    expect(body.missingProductCount).toBe(1);
    expect(body.totalVariants).toBe(2);
  });

  it('groups counts by store, ordered by storeId, and omits stores with nothing in scope', async () => {
    const { accessToken, orgId } = await setupOrg();
    const storeA = await createStore(orgId);
    const storeB = await createStore(orgId);
    const storeC = await createStore(orgId);
    await seedVariant(orgId, storeA.id);
    await seedVariant(orgId, storeA.id);
    const costed = await seedVariant(orgId, storeB.id);
    await attachProfile(orgId, storeB.id, costed.id);
    await seedVariant(orgId, storeC.id, { status: 'ARCHIVED' });
    await seedVariant(orgId, storeC.id, { delisted: true });

    const { status, body } = await callStats(accessToken, orgId);

    expect(status).toBe(200);
    expect(body.count).toBe(2);
    expect(body.missingProductCount).toBe(2);
    expect(body.totalVariants).toBe(3);
    const byStoreId = (left: StoreRow, right: StoreRow): number =>
      left.storeId < right.storeId ? -1 : 1;
    expect(body.byStore).toEqual(
      [
        { storeId: storeA.id, missingCount: 2, missingProductCount: 2, totalVariants: 2 },
        { storeId: storeB.id, missingCount: 0, missingProductCount: 0, totalVariants: 1 },
      ].sort(byStoreId),
    );
  });
});
