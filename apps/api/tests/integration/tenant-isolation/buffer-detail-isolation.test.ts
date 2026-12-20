import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '@/app';
import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { ensureDbReachable, prisma, truncateAll } from '../../helpers/db';
import {
  createBufferEntry,
  createMembership,
  createOrganization,
  createStore,
} from '../../helpers/factories';

describe('Tenant isolation: buffer-detail', () => {
  const app = createApp();
  beforeAll(async () => {
    await ensureDbReachable();
  });
  beforeEach(async () => {
    await truncateAll();
  });

  it("a member of org A cannot read org B's buffer entry", async () => {
    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id, 'OWNER');

    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);
    const entryB = await createBufferEntry(orgB.id, storeB.id);

    const res = await app.request(
      `/v1/organizations/${orgB.id}/stores/${storeB.id}/live-performance/buffer/${entryB.id}`,
      { headers: { Authorization: bearer(userA.accessToken) } },
    );
    expect([403, 404]).toContain(res.status);
  });

  it('vendorMissing does not leak: org B reads false for the barcode only org A confirmed missing', async () => {
    // Both orgs hold a buffer entry with the SAME unresolved barcode, but only org A's
    // store has a CatalogBarcodeMiss{vendorMissing:true} row. The derivation is
    // org+store scoped, so org B must read false.
    const barcode = 'SHARED-GAP-BC';
    const mappedOrder = {
      orderDate: new Date().toISOString(),
      status: 'PENDING',
      saleGross: '100.00',
      lines: [{ barcode, quantity: 1, lineSaleGross: '100.00' }],
    };

    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id, 'OWNER');
    const storeA = await createStore(orgA.id);
    const entryA = await createBufferEntry(orgA.id, storeA.id, { mappedOrder });
    await prisma.catalogBarcodeMiss.create({
      data: { organizationId: orgA.id, storeId: storeA.id, barcode, vendorMissing: true },
    });

    const userB = await createAuthenticatedTestUser();
    const orgB = await createOrganization();
    await createMembership(orgB.id, userB.id, 'OWNER');
    const storeB = await createStore(orgB.id);
    const entryB = await createBufferEntry(orgB.id, storeB.id, { mappedOrder });

    // Org A sees its own confirmed gap as true.
    const resA = await app.request(
      `/v1/organizations/${orgA.id}/stores/${storeA.id}/live-performance/buffer/${entryA.id}`,
      { headers: { Authorization: bearer(userA.accessToken) } },
    );
    expect(resA.status).toBe(200);
    const bodyA = await resA.json();
    expect(bodyA.lines[0]).toMatchObject({ barcode, variantId: null, vendorMissing: true });

    // Org B has the identical barcode but no miss row of its own.
    const resB = await app.request(
      `/v1/organizations/${orgB.id}/stores/${storeB.id}/live-performance/buffer/${entryB.id}`,
      { headers: { Authorization: bearer(userB.accessToken) } },
    );
    expect(resB.status).toBe(200);
    const bodyB = await resB.json();
    expect(bodyB.lines[0]).toMatchObject({ barcode, variantId: null, vendorMissing: false });
  });

  it("vendorMissing ignores a miss row in the caller's store stamped with another organization", async () => {
    // The miss table is unique on (storeId, barcode), not by organization, so only the
    // organizationId filter keeps a row stamped with another org from reaching this
    // store's lines: without it the store + barcode match would read true.
    const barcode = 'CROSS-STAMPED-BC';

    const userA = await createAuthenticatedTestUser();
    const orgA = await createOrganization();
    await createMembership(orgA.id, userA.id, 'OWNER');
    const storeA = await createStore(orgA.id);
    const entryA = await createBufferEntry(orgA.id, storeA.id, {
      mappedOrder: {
        orderDate: new Date().toISOString(),
        status: 'PENDING',
        saleGross: '100.00',
        lines: [{ barcode, quantity: 1, lineSaleGross: '100.00' }],
      },
    });

    const orgB = await createOrganization();
    await prisma.catalogBarcodeMiss.create({
      data: { organizationId: orgB.id, storeId: storeA.id, barcode, vendorMissing: true },
    });

    const res = await app.request(
      `/v1/organizations/${orgA.id}/stores/${storeA.id}/live-performance/buffer/${entryA.id}`,
      { headers: { Authorization: bearer(userA.accessToken) } },
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.lines[0]).toMatchObject({ barcode, variantId: null, vendorMissing: false });
  });
});
