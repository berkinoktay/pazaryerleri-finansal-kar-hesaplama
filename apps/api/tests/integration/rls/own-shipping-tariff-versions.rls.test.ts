import { randomUUID } from 'node:crypto';

import { prisma } from '@pazarsync/db';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  createMemberStoreAccess,
  createMembership,
  createOrganization,
  createStore,
} from '../../helpers/factories';
import { createRlsScopedClient } from '../../helpers/rls-client';

/**
 * own_shipping_tariff_versions + own_shipping_tariff_rows: a seller's own
 * shipping table, store-scoped via can_access_store(store_id) on both tables
 * (each row carries the version's store_id). The axes worth proving: a MEMBER
 * granted store A never sees store B's versions or rows; OWNER/ADMIN see every
 * store's in their org; a member of another org sees nothing; no client role can
 * write either table (writes are API-only).
 */
describe('RLS — own_shipping_tariff_versions (+ rows)', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  // Seeded via Prisma (postgres role bypasses RLS): one version with one row,
  // both carrying the tenant's org and store. The row's organization_id and
  // store_id are part of its composite FK to the version, so the nested create
  // fills them from the version (passing them is an unknown argument).
  async function seedOwnTariff(
    organizationId: string,
    storeId: string,
  ): Promise<{ versionId: string; rowId: string }> {
    const version = await prisma.ownShippingTariffVersion.create({
      data: {
        organizationId,
        storeId,
        version: 1,
        rows: { create: [{ desi: 1, priceNet: '24.50' }] },
      },
      include: { rows: true },
    });
    const row = version.rows[0];
    if (row === undefined) throw new Error('seeded version has no row');
    return { versionId: version.id, rowId: row.id };
  }

  it('MEMBER sees versions and rows only for granted stores, not ungranted in the same org', async () => {
    const { user, client } = await createRlsScopedClient();
    const org = await createOrganization();
    const member = await createMembership(org.id, user.id, 'MEMBER');
    const [granted, ungranted] = await Promise.all([createStore(org.id), createStore(org.id)]);
    await createMemberStoreAccess(org.id, member.id, granted.id);
    const [grantedTariff] = await Promise.all([
      seedOwnTariff(org.id, granted.id),
      seedOwnTariff(org.id, ungranted.id),
    ]);

    const versions = await client.from('own_shipping_tariff_versions').select('id');
    const rows = await client.from('own_shipping_tariff_rows').select('id,desi,price_net');

    expect(versions.error).toBeNull();
    expect(rows.error).toBeNull();
    expect((versions.data ?? []).map((r) => r.id)).toEqual([grantedTariff.versionId]);
    expect((rows.data ?? []).map((r) => r.id)).toEqual([grantedTariff.rowId]);
  });

  it('OWNER sees versions and rows of every store in the org without grant rows', async () => {
    const { user, client } = await createRlsScopedClient();
    const org = await createOrganization();
    await createMembership(org.id, user.id, 'OWNER');
    const [s1, s2] = await Promise.all([createStore(org.id), createStore(org.id)]);
    await Promise.all([seedOwnTariff(org.id, s1.id), seedOwnTariff(org.id, s2.id)]);

    const versions = await client.from('own_shipping_tariff_versions').select('id');
    const rows = await client.from('own_shipping_tariff_rows').select('id');

    expect(versions.error).toBeNull();
    expect(rows.error).toBeNull();
    expect(versions.data ?? []).toHaveLength(2);
    expect(rows.data ?? []).toHaveLength(2);
  });

  it('a member of another org sees nothing (cross-org isolation)', async () => {
    const { user, client } = await createRlsScopedClient();
    const orgA = await createOrganization();
    await createMembership(orgA.id, user.id, 'OWNER');
    const orgB = await createOrganization();
    const storeB = await createStore(orgB.id);
    await seedOwnTariff(orgB.id, storeB.id);

    const versions = await client.from('own_shipping_tariff_versions').select('id');
    const rows = await client.from('own_shipping_tariff_rows').select('id');

    // RLS filters the rows: no error, just an empty result.
    expect(versions.error).toBeNull();
    expect(rows.error).toBeNull();
    expect(versions.data ?? []).toHaveLength(0);
    expect(rows.data ?? []).toHaveLength(0);
  });

  it('an OWNER cannot write either table through the client (no write policy)', async () => {
    const { user, client } = await createRlsScopedClient();
    const org = await createOrganization();
    await createMembership(org.id, user.id, 'OWNER');
    const store = await createStore(org.id);
    const { versionId } = await seedOwnTariff(org.id, store.id);

    // No INSERT policy exists for `authenticated` on either table: every client
    // insert is default-denied, even into the caller's own store. PostgREST
    // surfaces this as a 42501 SQLSTATE or a PGRST-prefixed error code.
    const versionInsert = await client.from('own_shipping_tariff_versions').insert({
      id: randomUUID(),
      organization_id: org.id,
      store_id: store.id,
      version: 2,
    });
    const rowInsert = await client.from('own_shipping_tariff_rows').insert({
      id: randomUUID(),
      organization_id: org.id,
      store_id: store.id,
      version_id: versionId,
      desi: 2,
      price_net: '30.00',
    });

    expect(versionInsert.error?.code).toMatch(/42501|PGRST/);
    expect(rowInsert.error?.code).toMatch(/42501|PGRST/);
    expect(await prisma.ownShippingTariffVersion.count({ where: { storeId: store.id } })).toBe(1);
    expect(await prisma.ownShippingTariffRow.count({ where: { storeId: store.id } })).toBe(1);
  });
});
