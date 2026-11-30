// Owner decision Q1 (option B, A project PR-4): the admin who enters a tariff
// version is recorded only in admin_audit_logs, never on the version row, so the
// created_by column is gone from both tariff version tables. Every signed-in
// seller can read these global reference tables, so an admin's user id must not
// sit in one of their columns. Runs against the isolated test DB: vitest.config.ts
// remaps DATABASE_URL before this file loads.

import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const TARIFF_VERSION_TABLES = [
  'micro_export_return_fee_tier_versions',
  'shipping_tariff_versions',
] as const;

// effective_from is the dating column both tables keep. Asking for it next to
// created_by keeps the check from passing vacuously on a misspelled or missing table.
const CHECKED_COLUMNS = ['created_by', 'effective_from'] as const;

const client = new pg.Client({ connectionString: process.env['DATABASE_URL'] });

beforeAll(async () => {
  await client.connect();
});

afterAll(async () => {
  await client.end();
});

describe('tariff version tables after dropping created_by', () => {
  it('the tariff version tables have no created_by column', async () => {
    const { rows } = await client.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])
         AND column_name = ANY($2::text[])
       ORDER BY table_name, column_name`,
      [TARIFF_VERSION_TABLES, CHECKED_COLUMNS],
    );

    expect(rows).toEqual(
      TARIFF_VERSION_TABLES.map((table) => ({
        table_name: table,
        column_name: 'effective_from',
      })),
    );
  });
});
