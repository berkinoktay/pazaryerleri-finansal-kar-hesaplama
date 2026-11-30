// Shape of the two platform tables: `platform_admins` (who is a platform admin)
// and `admin_audit_logs` (the append-only record of admin actions). Neither
// table has a foreign key: a user id references auth.users, which Prisma cannot
// model, and an audit row must outlive the user and the organization it names
// (an organization FK would either cascade-delete history or block deleting
// the organization). Runs against the isolated test DB: vitest.config.ts
// remaps DATABASE_URL before this file loads.

import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { afterAll, describe, expect, it } from 'vitest';

import { PrismaClient } from '../generated/prisma/client.js';

const { Pool } = pg;

const pool = new Pool({ connectionString: process.env['DATABASE_URL'] });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });

afterAll(async () => {
  await prisma.$disconnect();
  await pool.end();
});

interface ColumnRow {
  column_name: string;
  udt_name: string;
  is_nullable: string;
}

/** Every column of a public table, sorted by name; empty when the table is missing. */
async function columnsOf(table: string): Promise<ColumnRow[]> {
  return prisma.$queryRaw<ColumnRow[]>`
    SELECT column_name, udt_name, is_nullable
      FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = ${table}
     ORDER BY column_name`;
}

async function tableExists(table: string): Promise<boolean> {
  const rows = await prisma.$queryRaw<{ table_name: string }[]>`
    SELECT table_name FROM information_schema.tables
     WHERE table_schema = 'public' AND table_name = ${table}`;
  return rows.length === 1;
}

/** Foreign keys declared ON the table (pg_constraint, so a target outside public counts too). */
async function foreignKeysOf(table: string): Promise<string[]> {
  const rows = await prisma.$queryRaw<{ conname: string }[]>`
    SELECT c.conname
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
     WHERE n.nspname = 'public' AND t.relname = ${table} AND c.contype = 'f'`;
  return rows.map((row) => row.conname);
}

describe('platform_admins', () => {
  it('platform_admins has user_id as its primary key and no foreign key', async () => {
    expect(await tableExists('platform_admins')).toBe(true);

    const primaryKey = await prisma.$queryRaw<{ column_name: string }[]>`
      SELECT kcu.column_name
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu
          ON kcu.constraint_schema = tc.constraint_schema
         AND kcu.constraint_name = tc.constraint_name
       WHERE tc.table_schema = 'public'
         AND tc.table_name = 'platform_admins'
         AND tc.constraint_type = 'PRIMARY KEY'`;
    expect(primaryKey.map((row) => row.column_name)).toEqual(['user_id']);

    expect(await foreignKeysOf('platform_admins')).toEqual([]);

    expect(await columnsOf('platform_admins')).toEqual([
      { column_name: 'created_at', udt_name: 'timestamp', is_nullable: 'NO' },
      { column_name: 'granted_by', udt_name: 'text', is_nullable: 'NO' },
      { column_name: 'updated_at', udt_name: 'timestamp', is_nullable: 'NO' },
      { column_name: 'user_id', udt_name: 'uuid', is_nullable: 'NO' },
    ]);
  });
});

describe('admin_audit_logs', () => {
  it('admin_audit_logs has no foreign key and no updated_at column', async () => {
    expect(await tableExists('admin_audit_logs')).toBe(true);
    expect(await foreignKeysOf('admin_audit_logs')).toEqual([]);

    const columnNames = (await columnsOf('admin_audit_logs')).map((row) => row.column_name);
    expect(columnNames).toContain('created_at');
    expect(columnNames).not.toContain('updated_at');
  });

  it('admin_audit_logs carries actor, action, target, reason, before/after and created_at', async () => {
    expect(await columnsOf('admin_audit_logs')).toEqual([
      { column_name: 'action', udt_name: 'AdminAuditAction', is_nullable: 'NO' },
      { column_name: 'actor_label', udt_name: 'text', is_nullable: 'YES' },
      { column_name: 'actor_user_id', udt_name: 'uuid', is_nullable: 'YES' },
      { column_name: 'after_state', udt_name: 'jsonb', is_nullable: 'YES' },
      { column_name: 'before_state', udt_name: 'jsonb', is_nullable: 'YES' },
      { column_name: 'created_at', udt_name: 'timestamp', is_nullable: 'NO' },
      { column_name: 'id', udt_name: 'uuid', is_nullable: 'NO' },
      { column_name: 'organization_id', udt_name: 'uuid', is_nullable: 'YES' },
      { column_name: 'reason', udt_name: 'text', is_nullable: 'NO' },
      { column_name: 'request_id', udt_name: 'text', is_nullable: 'YES' },
      { column_name: 'target_id', udt_name: 'uuid', is_nullable: 'NO' },
      { column_name: 'target_type', udt_name: 'text', is_nullable: 'NO' },
    ]);

    const actions = await prisma.$queryRaw<{ enumlabel: string }[]>`
      SELECT e.enumlabel
        FROM pg_enum e
        JOIN pg_type t ON t.oid = e.enumtypid
       WHERE t.typname = 'AdminAuditAction'
       ORDER BY e.enumsortorder`;
    expect(actions.map((row) => row.enumlabel)).toEqual([
      'PLATFORM_ADMIN_GRANTED',
      'PLATFORM_ADMIN_REVOKED',
    ]);
  });
});
