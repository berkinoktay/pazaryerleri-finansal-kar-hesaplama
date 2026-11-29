/**
 * admin_audit_logs is append-only for every role on every connection (plan A
 * PR-4, T3; invariant S6, review focus R8 and R10).
 *
 * Prisma connects as `postgres`, which bypasses RLS and grants, so only the
 * row-level trigger trg_reject_admin_audit_log_change (supabase/sql/triggers.sql)
 * stops an application bug from rewriting history. The two CHECKs
 * (supabase/sql/check-constraints.sql) keep every row attributable: a non-blank
 * reason and an actor (a user id or an operator label).
 *
 * Assert style follows profit-exclusion-guards.test.ts: match OUR message (the
 * trigger text, the constraint name), never a generic error.
 */

import { prisma } from '@pazarsync/db';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createAdminAuditLog, createOrganization } from '../../helpers/factories';

const APPEND_ONLY = /admin audit log is append-only/;
const DEFAULT_REASON = 'test reason';

describe('admin audit log guards', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });
  beforeEach(async () => {
    // TRUNCATE does not fire the row-level trigger, so this stays possible.
    await truncateAll();
  });

  it('rejects updating an audit row through Prisma', async () => {
    const row = await createAdminAuditLog();

    await expect(
      prisma.adminAuditLog.update({ where: { id: row.id }, data: { reason: 'rewritten' } }),
    ).rejects.toThrow(APPEND_ONLY);

    const after = await prisma.adminAuditLog.findUniqueOrThrow({ where: { id: row.id } });
    expect(after.reason).toBe(DEFAULT_REASON);
  });

  it('rejects deleting an audit row through Prisma', async () => {
    const row = await createAdminAuditLog();

    await expect(prisma.adminAuditLog.delete({ where: { id: row.id } })).rejects.toThrow(
      APPEND_ONLY,
    );

    expect(await prisma.adminAuditLog.count({ where: { id: row.id } })).toBe(1);
  });

  it('rejects updateMany and deleteMany too', async () => {
    await createAdminAuditLog();
    await createAdminAuditLog();

    await expect(
      prisma.adminAuditLog.updateMany({ data: { reason: 'rewritten' } }),
    ).rejects.toThrow(APPEND_ONLY);
    await expect(prisma.adminAuditLog.deleteMany({})).rejects.toThrow(APPEND_ONLY);

    const reasons = await prisma.adminAuditLog.findMany({ select: { reason: true } });
    expect(reasons).toEqual([{ reason: DEFAULT_REASON }, { reason: DEFAULT_REASON }]);
  });

  it('allows inserting', async () => {
    const row = await createAdminAuditLog({ reason: 'granted for the test' });

    const stored = await prisma.adminAuditLog.findUnique({ where: { id: row.id } });
    expect(stored?.reason).toBe('granted for the test');
    expect(stored?.createdAt).toBeInstanceOf(Date);
  });

  it('rejects a blank reason', async () => {
    await expect(createAdminAuditLog({ reason: '' })).rejects.toThrow(
      /admin_audit_logs_reason_not_blank/,
    );
    // Whitespace of any kind is blank too (the service trims the same way).
    await expect(createAdminAuditLog({ reason: ' \t\n ' })).rejects.toThrow(
      /admin_audit_logs_reason_not_blank/,
    );

    expect(await prisma.adminAuditLog.count()).toBe(0);
  });

  it('rejects a row with neither actor_user_id nor actor_label', async () => {
    await expect(createAdminAuditLog({ actorUserId: null, actorLabel: null })).rejects.toThrow(
      /admin_audit_logs_actor_present/,
    );
    // A blank label names nobody, so it does not count as an actor.
    await expect(createAdminAuditLog({ actorUserId: null, actorLabel: '  ' })).rejects.toThrow(
      /admin_audit_logs_actor_present/,
    );

    expect(await prisma.adminAuditLog.count()).toBe(0);
  });

  it('an audit row with organization_id survives deleting that organization', async () => {
    const org = await createOrganization();
    const row = await createAdminAuditLog({ organizationId: org.id });

    await prisma.organization.delete({ where: { id: org.id } });

    const stored = await prisma.adminAuditLog.findUnique({ where: { id: row.id } });
    expect(stored?.organizationId).toBe(org.id);
  });
});
