/**
 * Integration test — GET /v1/organizations/:orgId/stores/:storeId/own-shipping-tariff
 *
 * The seller's own shipping tariff (A project PR-6a) is versioned; the route answers the
 * store's current version, its VAT rate and its rows. A store that never had a tariff
 * answers no version, no VAT rate and no rows. The writes and the VAT-included prices
 * are covered by own-tariff.test.ts.
 */

import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { createApp } from '@/app';

import { bearer, createAuthenticatedTestUser } from '../../../helpers/auth';
import { ensureDbReachable, truncateAll } from '../../../helpers/db';
import {
  createMembership,
  createOrganization,
  createOwnShippingTariffVersion,
  createStore,
} from '../../../helpers/factories';

describe('GET /v1/organizations/:orgId/stores/:storeId/own-shipping-tariff', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('answers no version and no rows for a store without a tariff', async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);

    const res = await app.request(
      `/v1/organizations/${org.id}/stores/${store.id}/own-shipping-tariff`,
      { headers: { Authorization: bearer(user.accessToken) } },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      version: null,
      vatRate: null,
      rows: [],
    });
  });

  it("answers the store's highest version with its rows and ISO 8601 dates", async () => {
    const user = await createAuthenticatedTestUser();
    const org = await createOrganization();
    await createMembership(org.id, user.id);
    const store = await createStore(org.id);
    await createOwnShippingTariffVersion(org.id, store.id, {
      version: 1,
      rows: [{ desi: 5, priceNet: '50.00' }],
    });
    const current = await createOwnShippingTariffVersion(org.id, store.id, {
      version: 2,
      title: 'Current',
      rows: [{ desi: 2, priceNet: '20.50' }],
    });

    const res = await app.request(
      `/v1/organizations/${org.id}/stores/${store.id}/own-shipping-tariff`,
      { headers: { Authorization: bearer(user.accessToken) } },
    );

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      version: {
        id: current.id,
        version: 2,
        title: 'Current',
        effectiveFrom: current.effectiveFrom.toISOString(),
        createdAt: current.createdAt.toISOString(),
      },
      vatRate: null,
      rows: [{ desi: 2, priceNet: '20.5', priceGross: null }],
    });
  });
});
