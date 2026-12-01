/**
 * Tenant isolation of the seller's own shipping tariff readers (A project PR-6a, T3):
 * the shared current-version reader (`loadCurrentOwnShippingTariff`, behind the API's
 * `getCurrentOwnTariff`), the products list's SQL estimate (`SHIPPING_ESTIMATE_CTE_SQL`)
 * and its TypeScript twin (`estimateShippingCostForVariant`).
 *
 * A store id is unique, so a real second organization can never own the same store.
 * The attack modelled here is a row filed under org A's store id with org B's
 * organization id (a writer bug or a forged insert): it carries a HIGHER version number
 * than A's real version, so a reader that filtered by store alone would pick it.
 *
 * Requires: `supabase start` + `pnpm db:test-setup` before running.
 */

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';

import { getCurrentOwnTariff } from '@/services/own-shipping-tariff.service';
import { estimateShippingCostForVariant } from '@/services/shipping-estimator.service';
import {
  SHIPPING_ESTIMATE_CTE_SQL,
  type ShippingEstimateRow,
} from '@/services/shipping-estimator.sql';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  createOrganization,
  createOwnShippingTariffVersion,
  createProduct,
  createProductVariant,
  createStore,
} from '../../helpers/factories';

interface OwnContractFixture {
  readonly organizationId: string;
  readonly storeId: string;
  readonly variantId: string;
  readonly otherOrganizationId: string;
}

/** Org A's OWN_CONTRACT store with one variant of desi 2, and an unrelated org B. */
async function createOwnContractFixture(): Promise<OwnContractFixture> {
  const orgA = await createOrganization();
  const orgB = await createOrganization();
  const store = await createStore(orgA.id);
  await prisma.store.update({
    where: { id: store.id },
    data: { shippingTariffSource: 'OWN_CONTRACT' },
  });
  const product = await createProduct(orgA.id, store.id);
  const variant = await createProductVariant(orgA.id, store.id, product.id);
  await prisma.productVariant.update({
    where: { id: variant.id },
    data: { dimensionalWeightOverride: '2' },
  });
  return {
    organizationId: orgA.id,
    storeId: store.id,
    variantId: variant.id,
    otherOrganizationId: orgB.id,
  };
}

/** Files a version under org A's store id with org B's organization id. */
async function forgeOtherOrgVersion(fixture: OwnContractFixture, version: number): Promise<void> {
  await createOwnShippingTariffVersion(fixture.otherOrganizationId, fixture.storeId, {
    version,
    title: 'Forged',
    rows: [{ desi: 2, priceNet: '99.00' }],
  });
}

async function sqlEstimate(fixture: OwnContractFixture): Promise<ShippingEstimateRow | undefined> {
  const rows = await prisma.$queryRawUnsafe<ShippingEstimateRow[]>(
    SHIPPING_ESTIMATE_CTE_SQL,
    fixture.organizationId,
    fixture.storeId,
    new Date().toISOString(),
  );
  return rows.find((row) => row.id === fixture.variantId);
}

describe('own shipping tariff readers: tenant isolation', () => {
  beforeAll(ensureDbReachable);
  beforeEach(truncateAll);

  it("the current-version reader never reads another organization's version filed under the store id", async () => {
    const fixture = await createOwnContractFixture();
    await createOwnShippingTariffVersion(fixture.organizationId, fixture.storeId, {
      version: 1,
      title: 'Real',
      rows: [{ desi: 2, priceNet: '40.00' }],
    });
    await forgeOtherOrgVersion(fixture, 2);

    const current = await getCurrentOwnTariff(prisma, {
      organizationId: fixture.organizationId,
      storeId: fixture.storeId,
    });

    expect(current.version?.version).toBe(1);
    expect(current.version?.title).toBe('Real');
    expect(current.rows.map((row) => `${row.desi}:${row.priceNet.toString()}`)).toEqual(['2:40']);
    expect([...current.rowsNet].map(([key, net]) => `${key}:${net.toString()}`)).toEqual(['2:40']);
  });

  it("a store whose only version is another organization's reads as having no version", async () => {
    const fixture = await createOwnContractFixture();
    await forgeOtherOrgVersion(fixture, 1);

    const current = await getCurrentOwnTariff(prisma, {
      organizationId: fixture.organizationId,
      storeId: fixture.storeId,
    });

    expect(current.version).toBeNull();
    expect(current.rows).toEqual([]);
    expect(current.rowsNet.size).toBe(0);
  });

  it("the SQL estimate and its TypeScript twin never price from another organization's version", async () => {
    const fixture = await createOwnContractFixture();
    await createOwnShippingTariffVersion(fixture.organizationId, fixture.storeId, {
      version: 1,
      rows: [{ desi: 2, priceNet: '40.00' }],
    });
    await forgeOtherOrgVersion(fixture, 2);

    const row = await sqlEstimate(fixture);
    expect(row?.shipping_estimate_status).toBe('OK');
    expect(row?.estimated_shipping_net).toBe('40.00');

    const outcome = await prisma.$transaction((tx) =>
      estimateShippingCostForVariant(fixture.variantId, tx),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) throw new Error('unreachable: outcome.ok asserted true above');
    expect(outcome.estimate.amount.toString()).toBe('40');
  });

  it("with only another organization's version both estimates are OWN_CONTRACT_EMPTY", async () => {
    const fixture = await createOwnContractFixture();
    await forgeOtherOrgVersion(fixture, 1);

    const row = await sqlEstimate(fixture);
    expect(row?.shipping_estimate_status).toBe('OWN_CONTRACT_EMPTY');
    expect(row?.estimated_shipping_net).toBeNull();

    const outcome = await prisma.$transaction((tx) =>
      estimateShippingCostForVariant(fixture.variantId, tx),
    );
    expect(outcome).toEqual({ ok: false, reason: 'OWN_CONTRACT_EMPTY' });
  });
});
