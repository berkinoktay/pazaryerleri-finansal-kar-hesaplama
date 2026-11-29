/**
 * Admin audit log: one append-only admin_audit_logs row per admin action.
 *
 * The row and the action it records commit or roll back together, so the only
 * entry point takes the caller's transaction client and this module never
 * touches the global `prisma` client: call it from inside the admin action's
 * own `$transaction`. The table itself refuses UPDATE and DELETE for every role
 * (trigger in supabase/sql/triggers.sql) and is closed to the client roles
 * (supabase/sql/rls-policies.sql).
 *
 * Not tenant-scoped: admin actions concern platform values. `organizationId`
 * is an optional pointer for actions about one organization, never a filter.
 * `before` and `after` must never hold credentials, tokens or customer PII, and
 * this module never logs them.
 */

import type { Prisma } from '@pazarsync/db';
import type { AdminAuditAction } from '@pazarsync/db/enums';

import { ValidationError } from '../lib/errors';

export interface AdminAuditEntry {
  /** An admin acting through the API (auth.users id), or the operator CLI (its label). */
  actor: { userId: string } | { label: string };
  action: AdminAuditAction;
  /** The `@@map` table name of the target, e.g. `platform_admins`. */
  targetType: string;
  targetId: string;
  /** Why the action was taken. Trimmed; a blank reason is refused. */
  reason: string;
  before?: Prisma.InputJsonValue;
  after?: Prisma.InputJsonValue;
  organizationId?: string;
  /** The request's X-Request-Id, for correlation with the server logs. */
  requestId?: string;
}

interface ActorColumns {
  actorUserId: string | null;
  actorLabel: string | null;
}

function actorColumns(actor: AdminAuditEntry['actor']): ActorColumns {
  if ('userId' in actor) {
    return { actorUserId: actor.userId, actorLabel: null };
  }
  return { actorUserId: null, actorLabel: actor.label };
}

/**
 * Writes the audit row for one admin action inside the caller's transaction.
 * Throws `ValidationError` (field `reason`) for a blank reason before any
 * insert; the table's CHECK constraints are the backstop.
 */
export async function recordAdminAction(
  tx: Prisma.TransactionClient,
  entry: AdminAuditEntry,
): Promise<{ id: string }> {
  const reason = entry.reason.trim();
  if (reason.length === 0) {
    throw new ValidationError([{ field: 'reason', code: 'REASON_REQUIRED' }]);
  }

  return tx.adminAuditLog.create({
    data: {
      ...actorColumns(entry.actor),
      action: entry.action,
      targetType: entry.targetType,
      targetId: entry.targetId,
      organizationId: entry.organizationId ?? null,
      // An omitted value is stored as SQL NULL.
      beforeState: entry.before,
      afterState: entry.after,
      reason,
      requestId: entry.requestId ?? null,
    },
    select: { id: true },
  });
}
