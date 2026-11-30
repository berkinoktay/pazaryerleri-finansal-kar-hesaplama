// The platform tables are closed to client roles by the migration itself, not
// only by `pnpm db:apply-policies` afterwards. In production `prisma migrate
// deploy` and apply-policies are two steps; in between, the default privileges
// the real database carries (rls-policies.sql and the hosted project hand
// `authenticated` DML on every new public table) would leave both tables open,
// and TRUNCATE is a privilege RLS does not cover. The integration clones cannot
// show this window: their template is built with `prisma db push` and
// apply-policies, so migration SQL never runs there. This file therefore
// replays prisma/migrations on a scratch database.
//
// Default privileges are stored per database and a scratch database starts
// with none, so without a seed every "no privilege" assertion below would pass
// with or without the migration's REVOKE. The replay first seeds them (ALL, so
// TRUNCATE and `anon` are exercised), and an ordinary table from the same
// replay is the control that proves the seed took effect.

import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

import pg from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';

import {
  MIGRATIONS_DIR,
  deployMigrations,
  requireLocalDatabaseUrl,
  withScratchDatabase,
} from '../scripts/lib/scratch-database';

const ADMIN_TABLES = ['platform_admins', 'admin_audit_logs'] as const;
const CLIENT_ROLES = ['authenticated', 'anon'] as const;
const TABLE_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE'] as const;
// An ordinary table the same replay creates; the seeded default privileges must reach it.
const CONTROL_TABLE = 'organizations';
const MIGRATION_FOLDER_SUFFIX = '_platform_admin_and_audit_log';
// A full replay of prisma/migrations runs the Prisma CLI once per migration.
const REPLAY_TIMEOUT_MS = 300_000;

interface ReplaySnapshot {
  /** relrowsecurity of each admin table the replay created. */
  rowSecurity: Record<string, boolean>;
  /** "<role> <table> <privilege>" for every privilege a client role holds on an admin table. */
  clientPrivileges: string[];
  /** Whether `authenticated` can SELECT the control table. */
  controlReadable: boolean;
}

async function withClient<T>(url: string, work: (client: pg.Client) => Promise<T>): Promise<T> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}

/** Reproduce the default privileges of the real database (slightly widened to ALL). */
async function seedClientDefaultPrivileges(scratchUrl: string): Promise<void> {
  await withClient(scratchUrl, async (client) => {
    await client.query(
      'ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON TABLES TO authenticated, anon',
    );
  });
}

async function readSnapshot(scratchUrl: string): Promise<ReplaySnapshot> {
  return withClient(scratchUrl, async (client) => {
    const security = await client.query<{ relname: string; relrowsecurity: boolean }>(
      `SELECT relname, relrowsecurity
         FROM pg_class
        WHERE relnamespace = 'public'::regnamespace
          AND relkind = 'r'
          AND relname = ANY($1::text[])`,
      [ADMIN_TABLES],
    );
    const rowSecurity = Object.fromEntries(
      security.rows.map((row) => [row.relname, row.relrowsecurity]),
    );
    // has_table_privilege raises on a missing table, so only ask about created ones.
    const createdTables = security.rows.map((row) => row.relname);

    const privileges = await client.query<{ role: string; tbl: string; priv: string }>(
      `SELECT r.role, t.tbl, p.priv
         FROM unnest($1::text[]) AS r(role)
        CROSS JOIN unnest($2::text[]) AS t(tbl)
        CROSS JOIN unnest($3::text[]) AS p(priv)
        WHERE has_table_privilege(r.role::name, format('public.%I', t.tbl), p.priv)
        ORDER BY r.role, t.tbl, p.priv`,
      [CLIENT_ROLES, createdTables, TABLE_PRIVILEGES],
    );

    const control = await client.query<{ readable: boolean }>(
      `SELECT has_table_privilege('authenticated', format('public.%I', $1::text), 'SELECT')
                AS readable`,
      [CONTROL_TABLE],
    );

    return {
      rowSecurity,
      clientPrivileges: privileges.rows.map((row) => `${row.role} ${row.tbl} ${row.priv}`),
      controlReadable: control.rows[0]?.readable === true,
    };
  });
}

let snapshot: ReplaySnapshot | undefined;

function replayed(): ReplaySnapshot {
  if (snapshot === undefined) {
    throw new Error('The migration replay did not run (see the beforeAll error).');
  }
  return snapshot;
}

beforeAll(async () => {
  // DATABASE_URL is this worker's clone (vitest.config.ts); the scratch
  // database is created next to it on the same local server and dropped after.
  snapshot = await withScratchDatabase(requireLocalDatabaseUrl(), async (scratchUrl) => {
    await seedClientDefaultPrivileges(scratchUrl);
    await deployMigrations(scratchUrl);
    return readSnapshot(scratchUrl);
  });
}, REPLAY_TIMEOUT_MS);

describe('platform admin migration closes the tables before apply-policies', () => {
  it('replaying the migrations leaves RLS enabled on both admin tables', () => {
    expect(replayed().rowSecurity).toEqual({ platform_admins: true, admin_audit_logs: true });
  });

  it('replaying the migrations leaves authenticated and anon without any privilege on both admin tables', () => {
    const { rowSecurity, clientPrivileges, controlReadable } = replayed();
    expect(Object.keys(rowSecurity).sort()).toEqual(['admin_audit_logs', 'platform_admins']);
    expect(clientPrivileges).toEqual([]);
    // Control: the seeded default privileges took effect, so the empty list
    // above comes from the migration's REVOKE, not from a privilege-free database.
    expect(controlReadable).toBe(true);
  });

  it('the client-role revoke runs only where the Supabase roles exist (pg_roles guard)', () => {
    const folders = readdirSync(MIGRATIONS_DIR).filter((name) =>
      name.endsWith(MIGRATION_FOLDER_SUFFIX),
    );
    expect(folders).toHaveLength(1);
    const [folder] = folders;
    if (folder === undefined) return;
    const sql = readFileSync(path.join(MIGRATIONS_DIR, folder, 'migration.sql'), 'utf8');
    expect(sql).toMatch(/pg_roles/);
    expect(sql).toMatch(/REVOKE ALL ON TABLE "platform_admins", "admin_audit_logs" FROM/);
  });
});
