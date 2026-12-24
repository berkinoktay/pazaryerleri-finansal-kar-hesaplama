/**
 * Integration tests for the cost-aggregate fields on the products list response.
 *
 * Each variant carries:
 *   currentCostTry: string | null   (per-unit profiles only)
 *   perOrderCostTry: string | null  (the expenses charged once per order)
 *   profileCount: number
 *   costStatus: 'OK' | 'NO_PURCHASE_COST'
 *
 * Test matrix:
 *   1. Variant with 0 profiles → NO_PURCHASE_COST, currentCostTry null
 *   2. 1 profile               → OK, currentCostTry = profile.amount
 *   3. 2 profiles              → OK, currentCostTry = sum
 *
 * Each product carries missingCostVariantCount: its listed variants whose
 * costStatus is NO_PURCHASE_COST, in the same scope as variantCount.
 */

import { randomUUID } from 'node:crypto';

import { z } from '@hono/zod-openapi';
import { Decimal } from 'decimal.js';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';
import { CostChargeBasis, CostProfileType, ProductVariantStatus } from '@pazarsync/db/enums';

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

const app = createApp();

// ─── Seed helpers ─────────────────────────────────────────────────────────────

async function seedVariant(
  organizationId: string,
  storeId: string,
  productId: string,
  opts: { platformVariantId?: number; status?: ProductVariantStatus } = {},
) {
  return prisma.productVariant.create({
    data: {
      organizationId,
      storeId,
      productId,
      status: opts.status,
      platformVariantId: BigInt(opts.platformVariantId ?? Math.floor(Math.random() * 1_000_000)),
      barcode: `BC-${randomUUID().slice(0, 8)}`,
      stockCode: `STK-${randomUUID().slice(0, 8)}`,
      salePrice: new Decimal('100.00'),
      listPrice: new Decimal('100.00'),
    },
  });
}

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

async function seedProfile(
  organizationId: string,
  storeId: string,
  opts: { amount: string; name?: string },
) {
  const profile = await prisma.costProfile.create({
    data: {
      organizationId,
      storeId,
      name: opts.name ?? `Profile ${randomUUID().slice(0, 6)}`,
      type: 'COGS',
      amountGross: new Decimal(opts.amount),
      vatRate: 0,
    },
  });
  return profile;
}

async function attachProfile(organizationId: string, profileId: string, variantId: string) {
  return prisma.productVariantCostProfile.create({
    data: { organizationId, profileId, productVariantId: variantId },
  });
}

// ─── Test setup ───────────────────────────────────────────────────────────────

interface TestCtx {
  accessToken: string;
  orgId: string;
  storeId: string;
}

async function setup(): Promise<TestCtx> {
  const user = await createAuthenticatedTestUser();
  const org = await createOrganization();
  await createMembership(org.id, user.id);
  const store = await createStore(org.id);
  return { accessToken: user.accessToken, orgId: org.id, storeId: store.id };
}

interface VariantBody {
  id: string;
  profileCount: number;
  purchaseProfileCount: number;
  sharedProfileCount: number;
  quickAmount: { amountGross: string; vatRate: number } | null;
  costStatus: string;
  currentCostTry: string | null;
  perOrderCostTry: string | null;
}

async function getVariants(ctx: TestCtx): Promise<VariantBody[]> {
  const url = `/v1/organizations/${ctx.orgId}/stores/${ctx.storeId}/products`;
  const res = await app.request(url, {
    headers: { Authorization: bearer(ctx.accessToken) },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { data: { variants: VariantBody[] }[] };
  return body.data.flatMap((p) => p.variants);
}

const ProductCostCountsSchema = z.object({
  id: z.string(),
  variantCount: z.number(),
  missingCostVariantCount: z.number(),
  variants: z.array(z.object({ id: z.string(), costStatus: z.string() })),
});

const ProductCostCountsBodySchema = z.object({ data: z.array(ProductCostCountsSchema) });

type ProductCostCounts = z.infer<typeof ProductCostCountsSchema>;

async function getProducts(ctx: TestCtx, query = ''): Promise<ProductCostCounts[]> {
  const url = `/v1/organizations/${ctx.orgId}/stores/${ctx.storeId}/products${query}`;
  const res = await app.request(url, {
    headers: { Authorization: bearer(ctx.accessToken) },
  });
  expect(res.status).toBe(200);
  return ProductCostCountsBodySchema.parse(await res.json()).data;
}

async function getProduct(ctx: TestCtx, productId: string, query = ''): Promise<ProductCostCounts> {
  const product = (await getProducts(ctx, query)).find((p) => p.id === productId);
  if (product === undefined) throw new Error(`product ${productId} is missing from the list`);
  return product;
}

const FacetsMissingCostBodySchema = z.object({
  overrideCounts: z.object({ missingCost: z.number() }),
});

async function getFacetsMissingCost(ctx: TestCtx): Promise<number> {
  const url = `/v1/organizations/${ctx.orgId}/stores/${ctx.storeId}/products/facets`;
  const res = await app.request(url, {
    headers: { Authorization: bearer(ctx.accessToken) },
  });
  expect(res.status).toBe(200);
  return FacetsMissingCostBodySchema.parse(await res.json()).overrideCounts.missingCost;
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('GET /products — cost aggregate fields', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('variant with 0 profiles → NO_PURCHASE_COST, null currentCostTry', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    await seedVariant(ctx.orgId, ctx.storeId, product.id);

    const variants = await getVariants(ctx);
    expect(variants).toHaveLength(1);
    expect(variants[0]?.profileCount).toBe(0);
    expect(variants[0]?.costStatus).toBe('NO_PURCHASE_COST');
    expect(variants[0]?.currentCostTry).toBeNull();
    expect(variants[0]?.perOrderCostTry).toBeNull();
    expect(variants[0]?.sharedProfileCount).toBe(0);
    expect(variants[0]?.quickAmount).toBeNull();
  });

  it('quick amount + shared packaging profile: both counted, quick amount split out', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    const variant = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    await createQuickCost(ctx.orgId, ctx.storeId, variant.id, {
      amountGross: '50.00',
      vatRate: 10,
    });
    const packaging = await createCostProfile(ctx.orgId, {
      storeId: ctx.storeId,
      type: CostProfileType.OTHER,
      amountGross: '2.50',
    });
    await attachProfile(ctx.orgId, packaging.id, variant.id);

    const variants = await getVariants(ctx);
    expect(variants[0]).toMatchObject({
      profileCount: 2,
      sharedProfileCount: 1,
      quickAmount: { amountGross: '50.00', vatRate: 10 },
      costStatus: 'OK',
      // 50.00 + 2.50 = 52.50
      currentCostTry: '52.50',
      perOrderCostTry: null,
    });
  });

  it('1 profile → OK, currentCostTry = profile amount', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    const variant = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    const profile = await seedProfile(ctx.orgId, ctx.storeId, { amount: '25.50' });
    await attachProfile(ctx.orgId, profile.id, variant.id);

    const variants = await getVariants(ctx);
    expect(variants[0]?.profileCount).toBe(1);
    expect(variants[0]?.costStatus).toBe('OK');
    expect(variants[0]?.currentCostTry).toBe('25.50');
  });

  it('2 profiles → OK, currentCostTry = sum', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    const variant = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    const first = await seedProfile(ctx.orgId, ctx.storeId, { amount: '15.00', name: 'COGS A' });
    const second = await seedProfile(ctx.orgId, ctx.storeId, { amount: '5.00', name: 'COGS B' });
    await attachProfile(ctx.orgId, first.id, variant.id);
    await attachProfile(ctx.orgId, second.id, variant.id);

    const variants = await getVariants(ctx);
    expect(variants[0]?.profileCount).toBe(2);
    expect(variants[0]?.costStatus).toBe('OK');
    // 15.00 + 5.00 = 20.00
    expect(variants[0]?.currentCostTry).toBe('20.00');
  });

  it('a per-order expense is its own total and changes neither the unit total nor the status', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    const costed = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    const bagOnly = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    const cogs = await seedProfile(ctx.orgId, ctx.storeId, { amount: '25.50' });
    const bag = await createCostProfile(ctx.orgId, {
      storeId: ctx.storeId,
      type: CostProfileType.OTHER,
      chargeBasis: CostChargeBasis.PER_ORDER,
      amountGross: '4.00',
    });
    await attachProfile(ctx.orgId, cogs.id, costed.id);
    await attachProfile(ctx.orgId, bag.id, costed.id);
    await attachProfile(ctx.orgId, bag.id, bagOnly.id);

    const variants = await getVariants(ctx);
    expect(variants.find((v) => v.id === costed.id)).toMatchObject({
      profileCount: 2,
      purchaseProfileCount: 1,
      costStatus: 'OK',
      currentCostTry: '25.50',
      perOrderCostTry: '4.00',
    });
    expect(variants.find((v) => v.id === bagOnly.id)).toMatchObject({
      profileCount: 1,
      purchaseProfileCount: 0,
      costStatus: 'NO_PURCHASE_COST',
      currentCostTry: null,
      perOrderCostTry: '4.00',
    });
  });

  it('excludes an archived profile from the cost total', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    const variant = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    const active = await seedProfile(ctx.orgId, ctx.storeId, {
      amount: '100.00',
      name: 'COGS active',
    });
    const archived = await seedProfile(ctx.orgId, ctx.storeId, {
      amount: '40.00',
      name: 'COGS archived',
    });
    await attachProfile(ctx.orgId, active.id, variant.id);
    await attachProfile(ctx.orgId, archived.id, variant.id);
    // Archiving the 40.00 profile must drop it from the cost total: only the active
    // 100.00 profile counts.
    await prisma.costProfile.update({
      where: { id: archived.id },
      data: { archivedAt: new Date() },
    });

    const variants = await getVariants(ctx);
    expect(variants[0]?.costStatus).toBe('OK');
    expect(variants[0]?.currentCostTry).toBe('100.00');
  });

  it('missingCostVariantCount counts the listed variants with no active profile', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    const costed = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    await seedVariant(ctx.orgId, ctx.storeId, product.id);
    await seedVariant(ctx.orgId, ctx.storeId, product.id);
    const profile = await seedProfile(ctx.orgId, ctx.storeId, { amount: '30.00' });
    await attachProfile(ctx.orgId, profile.id, costed.id);

    const listed = await getProduct(ctx, product.id);
    expect(listed.variantCount).toBe(3);
    expect(listed.missingCostVariantCount).toBe(2);
  });

  it('missingCostVariantCount is 0 when every variant is costed and variantCount when none is', async () => {
    const ctx = await setup();
    const costedProduct = await seedProduct(ctx.orgId, ctx.storeId);
    const first = await seedVariant(ctx.orgId, ctx.storeId, costedProduct.id);
    const second = await seedVariant(ctx.orgId, ctx.storeId, costedProduct.id);
    const profile = await seedProfile(ctx.orgId, ctx.storeId, { amount: '12.00' });
    await attachProfile(ctx.orgId, profile.id, first.id);
    await attachProfile(ctx.orgId, profile.id, second.id);
    const uncostedProduct = await seedProduct(ctx.orgId, ctx.storeId);
    await seedVariant(ctx.orgId, ctx.storeId, uncostedProduct.id);
    await seedVariant(ctx.orgId, ctx.storeId, uncostedProduct.id);

    const costed = await getProduct(ctx, costedProduct.id);
    expect(costed.variantCount).toBe(2);
    expect(costed.missingCostVariantCount).toBe(0);

    const uncosted = await getProduct(ctx, uncostedProduct.id);
    expect(uncosted.variantCount).toBe(2);
    expect(uncosted.missingCostVariantCount).toBe(2);
  });

  it('a variant whose only profile is archived counts as missing', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    const archivedOnly = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    const active = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    const archivedProfile = await seedProfile(ctx.orgId, ctx.storeId, { amount: '40.00' });
    const activeProfile = await seedProfile(ctx.orgId, ctx.storeId, { amount: '20.00' });
    await attachProfile(ctx.orgId, archivedProfile.id, archivedOnly.id);
    await attachProfile(ctx.orgId, activeProfile.id, active.id);
    await prisma.costProfile.update({
      where: { id: archivedProfile.id },
      data: { archivedAt: new Date() },
    });

    const listed = await getProduct(ctx, product.id);
    expect(listed.variants.find((v) => v.id === archivedOnly.id)?.costStatus).toBe(
      'NO_PURCHASE_COST',
    );
    expect(listed.missingCostVariantCount).toBe(1);
  });

  it('an extra expense alone is NO_PURCHASE_COST on the list, the missing counts, the missing tab and the facets badge; a quick amount removes it from all of them', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    const extraOnly = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    const packaging = await createCostProfile(ctx.orgId, {
      storeId: ctx.storeId,
      type: CostProfileType.OTHER,
      amountGross: '2.50',
    });
    await attachProfile(ctx.orgId, packaging.id, extraOnly.id);

    const before = (await getVariants(ctx)).find((v) => v.id === extraOnly.id);
    expect(before).toMatchObject({
      profileCount: 1,
      purchaseProfileCount: 0,
      sharedProfileCount: 1,
      quickAmount: null,
      costStatus: 'NO_PURCHASE_COST',
      // The total still sums the extra expense; it does not make the variant costed.
      currentCostTry: '2.50',
    });
    expect((await getProduct(ctx, product.id)).missingCostVariantCount).toBe(1);
    const missingTab = await getProduct(ctx, product.id, '?overrideMissing=cost');
    expect(missingTab.variants.map((v) => v.id)).toEqual([extraOnly.id]);
    expect(await getFacetsMissingCost(ctx)).toBe(1);

    await createQuickCost(ctx.orgId, ctx.storeId, extraOnly.id, {
      amountGross: '40.00',
      vatRate: 20,
    });

    const after = (await getVariants(ctx)).find((v) => v.id === extraOnly.id);
    expect(after).toMatchObject({
      profileCount: 2,
      purchaseProfileCount: 1,
      costStatus: 'OK',
      currentCostTry: '42.50',
    });
    expect((await getProduct(ctx, product.id)).missingCostVariantCount).toBe(0);
    const missingAfter = await getProducts(ctx, '?overrideMissing=cost');
    expect(missingAfter.find((p) => p.id === product.id)).toBeUndefined();
    expect(await getFacetsMissingCost(ctx)).toBe(0);
  });

  it('a quick amount alone counts as costed', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    const quick = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    await seedVariant(ctx.orgId, ctx.storeId, product.id);
    await createQuickCost(ctx.orgId, ctx.storeId, quick.id, { amountGross: '45.00', vatRate: 20 });

    const listed = await getProduct(ctx, product.id);
    expect(listed.variants.find((v) => v.id === quick.id)?.costStatus).toBe('OK');
    expect(listed.variantCount).toBe(2);
    expect(listed.missingCostVariantCount).toBe(1);
  });

  it('follows the overrideMissing=cost scope', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    const costed = await seedVariant(ctx.orgId, ctx.storeId, product.id);
    await seedVariant(ctx.orgId, ctx.storeId, product.id);
    await seedVariant(ctx.orgId, ctx.storeId, product.id);
    const profile = await seedProfile(ctx.orgId, ctx.storeId, { amount: '18.00' });
    await attachProfile(ctx.orgId, profile.id, costed.id);

    const listed = await getProduct(ctx, product.id, '?overrideMissing=cost');
    expect(listed.variantCount).toBe(2);
    expect(listed.missingCostVariantCount).toBe(listed.variantCount);
  });

  it('follows the status scope: a missing variant hidden by status is not counted', async () => {
    const ctx = await setup();
    const product = await seedProduct(ctx.orgId, ctx.storeId);
    const costed = await seedVariant(ctx.orgId, ctx.storeId, product.id, {
      status: ProductVariantStatus.ON_SALE,
    });
    await seedVariant(ctx.orgId, ctx.storeId, product.id, {
      status: ProductVariantStatus.ON_SALE,
    });
    await seedVariant(ctx.orgId, ctx.storeId, product.id, {
      status: ProductVariantStatus.NOT_ON_SALE,
    });
    const profile = await seedProfile(ctx.orgId, ctx.storeId, { amount: '22.00' });
    await attachProfile(ctx.orgId, profile.id, costed.id);

    const unfiltered = await getProduct(ctx, product.id);
    expect(unfiltered.variantCount).toBe(3);
    expect(unfiltered.missingCostVariantCount).toBe(2);

    const onSale = await getProduct(ctx, product.id, `?status=${ProductVariantStatus.ON_SALE}`);
    expect(onSale.variantCount).toBe(2);
    expect(onSale.missingCostVariantCount).toBe(1);
  });
});
