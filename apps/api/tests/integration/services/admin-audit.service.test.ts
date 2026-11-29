/**
 * Admin audit log service (plan A PR-4, T4; invariant S7, review focus R9).
 *
 * recordAdminAction takes the caller's transaction client, so the audit row and
 * the admin action commit or roll back together. These tests pin the column
 * mapping, the reason guard and both rollback directions.
 */

import { randomUUID } from 'node:crypto';

import { prisma } from '@pazarsync/db';
import { AdminAuditAction } from '@pazarsync/db/enums';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ValidationError } from '@/lib/errors';
import { recordAdminAction, type AdminAuditEntry } from '@/services/admin-audit.service';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createOrganization } from '../../helpers/factories';

const ACTION_FAILED = 'admin action failed after the audit row';

function grantEntry(overrides: Partial<AdminAuditEntry> = {}): AdminAuditEntry {
  return {
    actor: { label: 'test-operator' },
    action: AdminAuditAction.PLATFORM_ADMIN_GRANTED,
    targetType: 'platform_admins',
    targetId: randomUUID(),
    reason: 'granted for the test',
    ...overrides,
  };
}

describe('recordAdminAction', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });
  beforeEach(async () => {
    await truncateAll();
  });

  it('writes one row with every field mapped', async () => {
    const org = await createOrganization();
    const actorUserId = randomUUID();
    const targetId = randomUUID();

    const { id } = await prisma.$transaction((tx) =>
      recordAdminAction(tx, {
        actor: { userId: actorUserId },
        action: AdminAuditAction.PLATFORM_ADMIN_REVOKED,
        targetType: 'platform_admins',
        targetId,
        reason: '  left the team  ',
        before: { grantedBy: 'ops' },
        after: { revoked: true, tiers: [1, 2] },
        organizationId: org.id,
        requestId: 'req-test-1',
      }),
    );

    const rows = await prisma.adminAuditLog.findMany();
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row).toMatchObject({
      id,
      actorUserId,
      actorLabel: null,
      action: AdminAuditAction.PLATFORM_ADMIN_REVOKED,
      targetType: 'platform_admins',
      targetId,
      organizationId: org.id,
      beforeState: { grantedBy: 'ops' },
      afterState: { revoked: true, tiers: [1, 2] },
      // Stored trimmed.
      reason: 'left the team',
      requestId: 'req-test-1',
    });
    expect(row?.createdAt).toBeInstanceOf(Date);
  });

  it('maps a label actor to actor_label and leaves actor_user_id null', async () => {
    const { id } = await prisma.$transaction((tx) =>
      recordAdminAction(tx, grantEntry({ actor: { label: 'ops-cli' } })),
    );

    const row = await prisma.adminAuditLog.findUnique({ where: { id } });
    expect(row).toMatchObject({
      actorUserId: null,
      actorLabel: 'ops-cli',
      // Optional fields left out are stored as NULL.
      beforeState: null,
      afterState: null,
      organizationId: null,
      requestId: null,
    });
  });

  it('rolls the audit row back when the action after it throws', async () => {
    let visibleInsideTransaction: number | undefined;

    await expect(
      prisma.$transaction(async (tx) => {
        const { id } = await recordAdminAction(tx, grantEntry());
        // The row exists inside the transaction, so the zero below is the
        // rollback's doing, not a write that never happened.
        visibleInsideTransaction = await tx.adminAuditLog.count({ where: { id } });
        throw new Error(ACTION_FAILED);
      }),
    ).rejects.toThrow(ACTION_FAILED);

    expect(visibleInsideTransaction).toBe(1);
    expect(await prisma.adminAuditLog.count()).toBe(0);
  });

  it('rolls the action back when the audit insert fails', async () => {
    const userId = randomUUID();

    await expect(
      prisma.$transaction(async (tx) => {
        await tx.platformAdmin.create({ data: { userId, grantedBy: 'test-operator' } });
        await recordAdminAction(tx, grantEntry({ targetId: userId, reason: '   ' }));
      }),
    ).rejects.toThrow(ValidationError);

    expect(await prisma.platformAdmin.count()).toBe(0);
    expect(await prisma.adminAuditLog.count()).toBe(0);
  });

  it('rejects a blank or whitespace-only reason with a validation error', async () => {
    for (const reason of ['', '   ', '\t\n ']) {
      const failure: unknown = await prisma
        .$transaction((tx) => recordAdminAction(tx, grantEntry({ reason })))
        .then(
          () => undefined,
          (error: unknown) => error,
        );

      expect(failure).toBeInstanceOf(ValidationError);
      expect(failure).toMatchObject({ issues: [{ field: 'reason', code: 'REASON_REQUIRED' }] });
    }

    expect(await prisma.adminAuditLog.count()).toBe(0);
  });
});
