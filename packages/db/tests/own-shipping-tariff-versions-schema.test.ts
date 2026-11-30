// The seller's own shipping tariff is versioned (A project PR-6a). Every change
// writes a new own_shipping_tariff_versions row with its own_shipping_tariff_rows
// (one desi -> VAT-excluded price per row); nothing is updated in place, so both
// tables carry created_at only. The unversioned own_shipping_tariffs table is gone.
//
// This file pins what the database itself enforces: the two CHECKs from
// supabase/sql/check-constraints.sql (desi >= 1, price_net >= 0), the two unique
// keys ((store_id, version) and (version_id, desi)), the effective_from default
// (the writing transaction's start instant as a UTC wall clock) and the cascade
// from the store. Inserts go through a raw pg client so the assertions read the
// SQLSTATE and the constraint name. Runs against the isolated test DB:
// vitest.config.ts remaps DATABASE_URL before this file loads. The test creates
// its own org and store rows and deletes them afterwards.

import { randomUUID } from 'node:crypto';

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../src/index';

const VERSIONS_TABLE = 'own_shipping_tariff_versions';
const ROWS_TABLE = 'own_shipping_tariff_rows';

const DESI_CHECK = 'own_shipping_tariff_rows_desi_positive_check';
const PRICE_CHECK = 'own_shipping_tariff_rows_price_net_nonneg_check';
const VERSION_UNIQUE = 'own_shipping_tariff_versions_store_id_version_key';
const ROW_UNIQUE = 'own_shipping_tariff_rows_version_id_desi_key';
const ROW_TENANT_FK = 'own_shipping_tariff_rows_version_id_organization_id_store__fkey';

const CHECK_VIOLATION = '23514';
const UNIQUE_VIOLATION = '23505';
const FOREIGN_KEY_VIOLATION = '23503';

const client = new pg.Client({ connectionString: process.env['DATABASE_URL'] });

interface SeededStore {
  readonly organizationId: string;
  readonly storeId: string;
}

/** What a database call ended with: its value, or the Postgres error it raised. */
type Outcome<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly code: string | undefined;
      readonly constraint: string | undefined;
    };

async function attempt<T>(work: () => Promise<T>): Promise<Outcome<T>> {
  try {
    return { ok: true, value: await work() };
  } catch (err) {
    if (err instanceof pg.DatabaseError) {
      return { ok: false, code: err.code, constraint: err.constraint };
    }
    throw err;
  }
}

/** The SQLSTATE and constraint of a refused call; null when the call succeeded. */
function refusal<T>(
  outcome: Outcome<T>,
): { code: string | undefined; constraint: string | undefined } | null {
  return outcome.ok ? null : { code: outcome.code, constraint: outcome.constraint };
}

async function insertVersion(store: SeededStore, version: number): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    `INSERT INTO own_shipping_tariff_versions (id, organization_id, store_id, version)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3) RETURNING id`,
    [store.organizationId, store.storeId, version],
  );
  const row = rows[0];
  if (row === undefined) throw new Error('INSERT ... RETURNING returned no row');
  return row.id;
}

async function insertRow(
  store: SeededStore,
  versionId: string,
  desi: number,
  priceNet: string,
): Promise<void> {
  await client.query(
    `INSERT INTO own_shipping_tariff_rows (id, organization_id, store_id, version_id, desi, price_net)
     VALUES (gen_random_uuid(), $1::uuid, $2::uuid, $3::uuid, $4, $5::numeric)`,
    [store.organizationId, store.storeId, versionId, desi, priceNet],
  );
}

async function columnsOf(
  table: string,
): Promise<Array<{ column_name: string; data_type: string }>> {
  const { rows } = await client.query<{ column_name: string; data_type: string }>(
    `SELECT column_name,
            CASE WHEN data_type = 'numeric'
                 THEN format('numeric(%s,%s)', numeric_precision, numeric_scale)
                 ELSE data_type END AS data_type
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1
      ORDER BY column_name`,
    [table],
  );
  return rows;
}

const createdOrgIds: string[] = [];

async function seedStore(): Promise<SeededStore> {
  const suffix = randomUUID().slice(0, 8);
  const org = await prisma.organization.create({
    data: { name: `Own Tariff Org ${suffix}`, slug: `own-tariff-${suffix}` },
  });
  createdOrgIds.push(org.id);
  const store = await prisma.store.create({
    data: {
      organizationId: org.id,
      name: 'Own Tariff Store',
      platform: 'TRENDYOL',
      environment: 'PRODUCTION',
      externalAccountId: randomUUID(),
      credentials: 'test-blob',
    },
  });
  return { organizationId: org.id, storeId: store.id };
}

beforeAll(async () => {
  await client.connect();
});

afterAll(async () => {
  // Org delete cascades to its stores, and from a store to its tariff versions and rows.
  for (const orgId of createdOrgIds) {
    await prisma.organization.deleteMany({ where: { id: orgId } });
  }
  await client.end();
});

describe('own shipping tariff tables', () => {
  it('the unversioned own_shipping_tariffs table is gone', async () => {
    const { rows } = await client.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name = ANY($1::text[])
        ORDER BY table_name`,
      [['own_shipping_tariffs', ROWS_TABLE, VERSIONS_TABLE]],
    );

    expect(rows.map((row) => row.table_name)).toEqual([ROWS_TABLE, VERSIONS_TABLE]);
  });

  it('a version carries created_at only (append-only)', async () => {
    expect(await columnsOf(VERSIONS_TABLE)).toEqual([
      { column_name: 'created_at', data_type: 'timestamp without time zone' },
      { column_name: 'created_by', data_type: 'uuid' },
      { column_name: 'effective_from', data_type: 'timestamp without time zone' },
      { column_name: 'id', data_type: 'uuid' },
      { column_name: 'organization_id', data_type: 'uuid' },
      { column_name: 'store_id', data_type: 'uuid' },
      { column_name: 'title', data_type: 'text' },
      { column_name: 'version', data_type: 'integer' },
    ]);
  });

  it('a row carries created_at only (append-only) and a decimal(10,2) net price', async () => {
    expect(await columnsOf(ROWS_TABLE)).toEqual([
      { column_name: 'created_at', data_type: 'timestamp without time zone' },
      { column_name: 'desi', data_type: 'integer' },
      { column_name: 'id', data_type: 'uuid' },
      { column_name: 'organization_id', data_type: 'uuid' },
      { column_name: 'price_net', data_type: 'numeric(10,2)' },
      { column_name: 'store_id', data_type: 'uuid' },
      { column_name: 'version_id', data_type: 'uuid' },
    ]);
  });

  it('both tables have RLS on and only a SELECT policy gated on store access', async () => {
    // The scoped-client proof lives in apps/api/tests/integration/rls (CI only);
    // this pins that supabase/sql/rls-policies.sql applies the expected shape.
    const { rows } = await client.query<{
      relname: string;
      relrowsecurity: boolean;
      cmds: string[] | null;
      quals: string[] | null;
    }>(
      `SELECT c.relname, c.relrowsecurity,
              array_agg(p.cmd ORDER BY p.policyname) FILTER (WHERE p.policyname IS NOT NULL) AS cmds,
              array_agg(p.qual ORDER BY p.policyname) FILTER (WHERE p.policyname IS NOT NULL) AS quals
         FROM pg_class c
         LEFT JOIN pg_policies p ON p.schemaname = 'public' AND p.tablename = c.relname
        WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
          AND c.relname = ANY($1::text[])
        GROUP BY c.relname, c.relrowsecurity
        ORDER BY c.relname`,
      [[ROWS_TABLE, VERSIONS_TABLE]],
    );

    const storeGate = {
      relrowsecurity: true,
      cmds: ['SELECT'],
      quals: ['can_access_store(store_id)'],
    };
    expect(rows).toEqual([
      { relname: ROWS_TABLE, ...storeGate },
      { relname: VERSIONS_TABLE, ...storeGate },
    ]);
  });

  it('effective_from defaults to the writing transaction start as a UTC wall clock', async () => {
    const store = await seedStore();

    // Under an Istanbul session time zone a plain now() / CURRENT_TIMESTAMP default
    // would store the local wall clock (three hours ahead), so the comparison below
    // tells the UTC wall clock apart from it. now() is the transaction start instant.
    const outcome = await attempt(async () => {
      await client.query('BEGIN');
      try {
        await client.query(`SET LOCAL TIME ZONE 'Europe/Istanbul'`);
        const { rows } = await client.query<{ utc: boolean; local: boolean }>(
          `INSERT INTO own_shipping_tariff_versions (id, organization_id, store_id, version)
           VALUES (gen_random_uuid(), $1::uuid, $2::uuid, 1)
           RETURNING effective_from = timezone('utc'::text, now())::timestamp(3) AS utc,
                     effective_from = now()::timestamp(3) AS local`,
          [store.organizationId, store.storeId],
        );
        await client.query('COMMIT');
        return rows[0];
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      }
    });

    expect(outcome).toEqual({ ok: true, value: { utc: true, local: false } });
  });

  it("refuses a row whose store or organization is not its version's", async () => {
    const store = await seedStore();
    const otherStore = await seedStore();

    const outcome = await attempt(async () => {
      const versionId = await insertVersion(store, 1);
      await insertRow(otherStore, versionId, 3, '10.00');
    });

    expect(refusal(outcome)).toEqual({ code: FOREIGN_KEY_VIOLATION, constraint: ROW_TENANT_FK });
  });

  it('accepts desi 1 and a zero price (the CHECK bounds are inclusive)', async () => {
    const store = await seedStore();

    const outcome = await attempt(async () => {
      const versionId = await insertVersion(store, 1);
      await insertRow(store, versionId, 1, '0.00');
    });

    expect(refusal(outcome)).toBeNull();
  });

  it('refuses desi 0', async () => {
    const store = await seedStore();

    const outcome = await attempt(async () => {
      const versionId = await insertVersion(store, 1);
      await insertRow(store, versionId, 0, '10.00');
    });

    expect(refusal(outcome)).toEqual({ code: CHECK_VIOLATION, constraint: DESI_CHECK });
  });

  it('refuses a negative net price', async () => {
    const store = await seedStore();

    const outcome = await attempt(async () => {
      const versionId = await insertVersion(store, 1);
      await insertRow(store, versionId, 3, '-0.01');
    });

    expect(refusal(outcome)).toEqual({ code: CHECK_VIOLATION, constraint: PRICE_CHECK });
  });

  it('refuses a second version with the same number on one store, not on another store', async () => {
    const [storeA, storeB] = [await seedStore(), await seedStore()];

    const sameStore = await attempt(async () => {
      await insertVersion(storeA, 1);
      await insertVersion(storeA, 1);
    });
    const otherStore = await attempt(async () => {
      await insertVersion(storeB, 1);
    });

    expect(refusal(sameStore)).toEqual({ code: UNIQUE_VIOLATION, constraint: VERSION_UNIQUE });
    expect(refusal(otherStore)).toBeNull();
  });

  it('refuses a duplicate desi inside one version, not across versions', async () => {
    const store = await seedStore();

    let firstVersionId = '';
    const acrossVersions = await attempt(async () => {
      firstVersionId = await insertVersion(store, 1);
      const secondVersionId = await insertVersion(store, 2);
      await insertRow(store, firstVersionId, 5, '40.00');
      // The same desi in a later version is the normal case: each version is a full table.
      await insertRow(store, secondVersionId, 5, '45.00');
    });
    const duplicate = await attempt(() => insertRow(store, firstVersionId, 5, '41.00'));

    expect(refusal(acrossVersions)).toBeNull();
    expect(refusal(duplicate)).toEqual({ code: UNIQUE_VIOLATION, constraint: ROW_UNIQUE });
  });

  it('deleting the store deletes its versions and their rows', async () => {
    const store = await seedStore();

    const seeded = await attempt(async () => {
      const versionId = await insertVersion(store, 1);
      await insertRow(store, versionId, 2, '30.00');
    });
    expect(refusal(seeded)).toBeNull();

    await prisma.store.delete({ where: { id: store.storeId } });

    const { rows } = await client.query<{ versions: string; tariff_rows: string }>(
      `SELECT (SELECT count(*) FROM own_shipping_tariff_versions WHERE store_id = $1::uuid) AS versions,
              (SELECT count(*) FROM own_shipping_tariff_rows WHERE store_id = $1::uuid) AS tariff_rows`,
      [store.storeId],
    );
    expect(rows[0]).toEqual({ versions: '0', tariff_rows: '0' });
  });
});
