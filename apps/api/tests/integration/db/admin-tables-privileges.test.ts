/**
 * Privilege contract of the two platform tables (plan A PR-4, T3; invariants S1
 * and S6, review focus R7).
 *
 * platform_admins and admin_audit_logs are platform tables, not tenant tables:
 * no client role may read or write them. supabase/sql/rls-policies.sql enables
 * RLS on both with NO policy (default deny for every client command) and revokes
 * every privilege from `authenticated` and `anon`, because the grant baseline at
 * the top of that file re-grants DML on every public table on each apply and RLS
 * does not cover TRUNCATE. Least privilege for `service_role` (owner answer Q4):
 * nothing on platform_admins, exactly SELECT and INSERT on admin_audit_logs.
 *
 * This file reads the catalog through Prisma on the worker clone (the Supabase
 * roles are cluster-wide, so they exist there). The clone's template is built
 * with `prisma db push` + apply-policies, so the migration's own ENABLE/REVOKE
 * never ran here: everything asserted below comes from the supabase/sql files.
 * The PostgREST-level proof lives in the CI-only files under tests/integration/rls.
 */

import { prisma } from '@pazarsync/db';
import { beforeAll, describe, expect, it } from 'vitest';

import { ensureDbReachable } from '../../helpers/db';

const ADMIN_TABLES = ['platform_admins', 'admin_audit_logs'] as const;
const CLIENT_ROLES = ['authenticated', 'anon'] as const;
// Every table privilege Postgres 15 knows (MAINTAIN only exists from 17 on).
const TABLE_PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
] as const;
// Privileges that can also be granted per column.
const COLUMN_PRIVILEGES = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'] as const;
// Everything service_role must not hold on admin_audit_logs: it may only read and
// append. REFERENCES would let it build a foreign key that blocks the log's own
// TRUNCATE, TRIGGER would let it attach a trigger to the history table.
const SERVICE_ROLE_AUDIT_LOG_DENIED = [
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
] as const;
const SERVICE_ROLE_AUDIT_LOG_DENIED_COLUMNS = ['UPDATE', 'REFERENCES'] as const;
// An ordinary table the grant baseline opens to `authenticated`: the positive
// control that the roles exist and the baseline ran on this database, so an
// empty privilege list below is the revoke's doing.
const CONTROL_TABLE = 'organizations';

/** "<role> <privilege>" for every table-level privilege the roles hold on the table. */
async function heldTablePrivileges(
  roles: readonly string[],
  table: string,
  privileges: readonly string[],
): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ held: string }>>`
    SELECT r.role || ' ' || p.priv AS held
      FROM unnest(${[...roles]}::text[]) AS r(role)
     CROSS JOIN unnest(${[...privileges]}::text[]) AS p(priv)
     WHERE has_table_privilege(r.role::name, format('public.%I', ${table}::text), p.priv)
     ORDER BY 1
  `;
  return rows.map((row) => row.held);
}

/** "<role> <privilege>" for every privilege the roles hold on at least one column. */
async function heldColumnPrivileges(
  roles: readonly string[],
  table: string,
  privileges: readonly string[],
): Promise<string[]> {
  const rows = await prisma.$queryRaw<Array<{ held: string }>>`
    SELECT r.role || ' ' || p.priv AS held
      FROM unnest(${[...roles]}::text[]) AS r(role)
     CROSS JOIN unnest(${[...privileges]}::text[]) AS p(priv)
     WHERE has_any_column_privilege(r.role::name, format('public.%I', ${table}::text), p.priv)
     ORDER BY 1
  `;
  return rows.map((row) => row.held);
}

describe('platform admin tables: RLS and privileges', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  it('RLS is enabled on both tables and neither has a policy', async () => {
    const security = await prisma.$queryRaw<Array<{ relname: string; relrowsecurity: boolean }>>`
      SELECT relname::text AS relname, relrowsecurity
        FROM pg_class
       WHERE relnamespace = 'public'::regnamespace
         AND relkind = 'r'
         AND relname = ANY(${[...ADMIN_TABLES]}::text[])
       ORDER BY relname
    `;
    expect(security).toEqual([
      { relname: 'admin_audit_logs', relrowsecurity: true },
      { relname: 'platform_admins', relrowsecurity: true },
    ]);

    // No policy at all: RLS with zero policies denies every row to every
    // client command. A policy here would open a door the revoke then hides.
    const policies = await prisma.$queryRaw<Array<{ tablename: string; policyname: string }>>`
      SELECT tablename::text AS tablename, policyname::text AS policyname
        FROM pg_policies
       WHERE schemaname = 'public'
         AND tablename = ANY(${[...ADMIN_TABLES]}::text[])
    `;
    expect(policies).toEqual([]);
  });

  it('authenticated and anon hold no privilege on platform_admins', async () => {
    expect(await heldTablePrivileges(CLIENT_ROLES, 'platform_admins', TABLE_PRIVILEGES)).toEqual(
      [],
    );
    expect(await heldColumnPrivileges(CLIENT_ROLES, 'platform_admins', COLUMN_PRIVILEGES)).toEqual(
      [],
    );
    expect(await heldTablePrivileges(['authenticated'], CONTROL_TABLE, ['SELECT'])).toEqual([
      'authenticated SELECT',
    ]);
  });

  it('authenticated and anon hold no privilege on admin_audit_logs', async () => {
    expect(await heldTablePrivileges(CLIENT_ROLES, 'admin_audit_logs', TABLE_PRIVILEGES)).toEqual(
      [],
    );
    expect(await heldColumnPrivileges(CLIENT_ROLES, 'admin_audit_logs', COLUMN_PRIVILEGES)).toEqual(
      [],
    );
    expect(await heldTablePrivileges(['authenticated'], CONTROL_TABLE, ['SELECT'])).toEqual([
      'authenticated SELECT',
    ]);
  });

  it('service_role holds nothing on platform_admins and only SELECT and INSERT on admin_audit_logs', async () => {
    // platform_admins: REVOKE ALL, so service_role cannot read it either.
    expect(
      await heldTablePrivileges(['service_role'], 'platform_admins', TABLE_PRIVILEGES),
    ).toEqual([]);
    expect(
      await heldColumnPrivileges(['service_role'], 'platform_admins', COLUMN_PRIVILEGES),
    ).toEqual([]);
    // admin_audit_logs: REVOKE ALL, then GRANT SELECT, INSERT only.
    expect(
      await heldTablePrivileges(
        ['service_role'],
        'admin_audit_logs',
        SERVICE_ROLE_AUDIT_LOG_DENIED,
      ),
    ).toEqual([]);
    expect(
      await heldColumnPrivileges(
        ['service_role'],
        'admin_audit_logs',
        SERVICE_ROLE_AUDIT_LOG_DENIED_COLUMNS,
      ),
    ).toEqual([]);
    // Control: reading and appending stay, and nothing else is held.
    expect(
      await heldTablePrivileges(['service_role'], 'admin_audit_logs', TABLE_PRIVILEGES),
    ).toEqual(['service_role INSERT', 'service_role SELECT']);
  });
});
