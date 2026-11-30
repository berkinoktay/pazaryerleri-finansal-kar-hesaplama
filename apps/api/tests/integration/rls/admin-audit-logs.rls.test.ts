// RLS contract for admin_audit_logs (plan A PR-4, T3; invariant S6). CI-ONLY:
// this suite TRUNCATEs the database it runs on; never run it locally.
//
// The audit log is written only by the backend inside the admin action's own
// transaction (postgres connection). No client role may read it, append to it
// or touch a row: supabase/sql/rls-policies.sql enables RLS with NO policy and
// revokes every privilege from `authenticated` and `anon`.
//
// Every client call is followed by a Prisma read-back (Prisma bypasses RLS).
// For UPDATE and DELETE the read-back alone proves nothing, because the
// append-only trigger would also keep the row intact with RLS and grants wide
// open. So those calls also assert that a returned error is NOT the trigger's:
// the refusal must come from the privilege and RLS layers.

import { randomUUID } from 'node:crypto';

import { prisma } from '@pazarsync/db';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createAdminAuditLog, createMembership, createOrganization } from '../../helpers/factories';
import { createAnonClient, createRlsScopedClient } from '../../helpers/rls-client';

const SEEDED_REASON = 'seeded for the rls test';
const TRIGGER_MESSAGE = /append-only/;

interface ClientResult {
  data: unknown;
  error: { message: string } | null;
}

function expectNoRowsVisible(result: ClientResult): void {
  if (result.error === null) {
    expect(result.data).toEqual([]);
  } else {
    expect(result.error).not.toBeNull();
  }
}

/** Refused by privileges or RLS: an error that is not the trigger's, or no data at all. */
function expectWriteRefusedBeforeTrigger(result: ClientResult): void {
  if (result.error === null) {
    expect(result.data).toBeNull();
  } else {
    expect(result.error.message).not.toMatch(TRIGGER_MESSAGE);
  }
}

/** An otherwise valid row, so a refusal can only come from privileges or RLS. */
function validAuditRow(actorUserId: string): Record<string, string> {
  return {
    id: randomUUID(),
    actor_user_id: actorUserId,
    action: 'PLATFORM_ADMIN_GRANTED',
    target_type: 'platform_admins',
    target_id: actorUserId,
    reason: 'self-service',
  };
}

describe('RLS: admin_audit_logs', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('authenticated user cannot SELECT, INSERT, UPDATE or DELETE', async () => {
    const { user, client } = await createRlsScopedClient();
    const org = await createOrganization();
    await createMembership(org.id, user.id, 'OWNER');
    // A row that names the caller and their own organization: the most a
    // policy could ever be tempted to show them.
    const seeded = await createAdminAuditLog({
      actorUserId: user.id,
      actorLabel: null,
      organizationId: org.id,
      reason: SEEDED_REASON,
    });

    expectNoRowsVisible(await client.from('admin_audit_logs').select('id'));
    expect(await prisma.adminAuditLog.count({ where: { id: seeded.id } })).toBe(1);

    const inserted = validAuditRow(user.id);
    expectWriteRefusedBeforeTrigger(await client.from('admin_audit_logs').insert(inserted));
    expect(await prisma.adminAuditLog.count({ where: { id: inserted['id'] } })).toBe(0);

    expectWriteRefusedBeforeTrigger(
      await client.from('admin_audit_logs').update({ reason: 'rewritten' }).eq('id', seeded.id),
    );
    const afterUpdate = await prisma.adminAuditLog.findUnique({ where: { id: seeded.id } });
    expect(afterUpdate?.reason).toBe(SEEDED_REASON);

    expectWriteRefusedBeforeTrigger(
      await client.from('admin_audit_logs').delete().eq('id', seeded.id),
    );
    expect(await prisma.adminAuditLog.count({ where: { id: seeded.id } })).toBe(1);
  });

  it('anon cannot either', async () => {
    const client = createAnonClient();
    const seeded = await createAdminAuditLog({ reason: SEEDED_REASON });

    expectNoRowsVisible(await client.from('admin_audit_logs').select('id'));
    expect(await prisma.adminAuditLog.count({ where: { id: seeded.id } })).toBe(1);

    const inserted = validAuditRow(randomUUID());
    expectWriteRefusedBeforeTrigger(await client.from('admin_audit_logs').insert(inserted));
    expect(await prisma.adminAuditLog.count({ where: { id: inserted['id'] } })).toBe(0);

    expectWriteRefusedBeforeTrigger(
      await client.from('admin_audit_logs').update({ reason: 'rewritten' }).eq('id', seeded.id),
    );
    const afterUpdate = await prisma.adminAuditLog.findUnique({ where: { id: seeded.id } });
    expect(afterUpdate?.reason).toBe(SEEDED_REASON);

    expectWriteRefusedBeforeTrigger(
      await client.from('admin_audit_logs').delete().eq('id', seeded.id),
    );
    expect(await prisma.adminAuditLog.count({ where: { id: seeded.id } })).toBe(1);
  });
});
