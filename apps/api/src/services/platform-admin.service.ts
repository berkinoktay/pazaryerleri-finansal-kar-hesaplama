/**
 * Platform admin capability: grant, revoke and list the `platform_admins` rows, and
 * the lookup the `/v1/admin` gate uses.
 *
 * Not tenant-scoped: `platform_admins` is a platform table (no organization), closed
 * to every client role (supabase/sql/rls-policies.sql) and written only here, through
 * the postgres connection. Grant and revoke are operator actions, run by the CLI
 * (scripts/platform-admin.ts), which loads this module only after it has pointed
 * DATABASE_URL at the database the operator named.
 *
 * Rules pinned by tests/integration/services/platform-admin.service.test.ts:
 *   - Identity comes from `auth.users` only, never `user_profiles` (a profile email is a
 *     copy that can be out of date). Email matches are case-insensitive, exactly one row.
 *   - Grant requires a verified TOTP factor in `auth.mfa_factors`: with zero verified
 *     factors a password-only session may enroll its own authenticator and reach
 *     AAL2, so the admin gate would be single-factor for that account.
 *   - Revoke by user id reads `platform_admins` only, so a row stays revocable after
 *     its auth user is gone.
 *   - Without `apply` nothing is written. With it, the change and its audit row
 *     (`recordAdminAction`) commit or roll back in one transaction. A repeated grant
 *     or revoke changes nothing and writes no audit row.
 */

import { prisma, type Prisma } from '@pazarsync/db';
import { AdminAuditAction } from '@pazarsync/db/enums';
import { mapPrismaError } from '@pazarsync/sync-core';

import { ConflictError, NotFoundError, ValidationError, type ValidationIssue } from '../lib/errors';
import type { PlatformAdminUserRef } from '../lib/platform-admin-args';
import { recordAdminAction } from './admin-audit.service';

/** The `@@map` name of the table grant and revoke change; the audit row's target type. */
export const PLATFORM_ADMIN_TARGET_TYPE = 'platform_admins';
/** GoTrue's `auth.factor_status` and `auth.factor_type` labels, compared as text. */
const VERIFIED_FACTOR_STATUS = 'verified';
const TOTP_FACTOR_TYPE = 'totp';
/** Two rows are enough to tell "exactly one" from "ambiguous". */
const AUTH_USER_MATCH_LIMIT = 2;

export interface AuthUser {
  readonly id: string;
  readonly email: string | null;
}

/** Who a change is about: resolved through auth.users, or (revoke by id) read from platform_admins. */
export type PlatformAdminUser =
  | { readonly source: 'auth.users'; readonly id: string; readonly email: string | null }
  | { readonly source: 'platform_admins'; readonly id: string };

export type GrantOutcome = 'created' | 'already-admin' | 'refused-no-verified-totp';
export type RevokeOutcome = 'removed' | 'not-admin';

/**
 * The change a grant or revoke made, or would make in a dry run. `applied` is true only
 * when a row was written; a dry run reports the planned outcome with `applied: false`.
 */
export type PlatformAdminChange =
  | {
      readonly kind: 'grant';
      readonly outcome: GrantOutcome;
      readonly user: PlatformAdminUser;
      readonly applied: boolean;
    }
  | {
      readonly kind: 'revoke';
      readonly outcome: RevokeOutcome;
      readonly user: PlatformAdminUser;
      readonly applied: boolean;
    };

export interface PlatformAdminChangeInput {
  readonly target: PlatformAdminUserRef;
  readonly reason: string;
  /** The operator label: stored as `granted_by` and as the audit row's actor. */
  readonly operator: string;
}

export interface PlatformAdminChangeOptions {
  /** False is a dry run: every check runs, nothing is written. */
  readonly apply: boolean;
}

export interface PlatformAdminListEntry {
  readonly userId: string;
  readonly grantedBy: string;
  readonly createdAt: Date;
}

/** One admin's own grant, as `GET /v1/admin/me` reports it (no operator label). */
export interface PlatformAdminGrant {
  readonly userId: string;
  readonly createdAt: Date;
}

interface ChangeFields {
  readonly reason: string;
  readonly operator: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function isAuthUserRow(value: unknown): value is AuthUser {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    (value['email'] === null || typeof value['email'] === 'string')
  );
}

/** The trimmed reason and operator label; a blank one is refused before any database call. */
function changeFields(input: PlatformAdminChangeInput): ChangeFields {
  const reason = input.reason.trim();
  const operator = input.operator.trim();
  const issues: ValidationIssue[] = [];
  if (reason.length === 0) issues.push({ field: 'reason', code: 'REASON_REQUIRED' });
  if (operator.length === 0) issues.push({ field: 'operator', code: 'OPERATOR_REQUIRED' });
  if (issues.length > 0) throw new ValidationError(issues);
  return { reason, operator };
}

/**
 * The one `auth.users` row the target names: a case-insensitive email match, or the
 * id (checked for existence). Never reads `user_profiles`. Throws `NotFoundError`
 * when no row matches and `ConflictError` when more than one does.
 */
export async function resolveAuthUser(
  db: Prisma.TransactionClient,
  target: PlatformAdminUserRef,
): Promise<AuthUser> {
  const rows: unknown[] =
    'email' in target
      ? await db.$queryRaw<unknown[]>`
          SELECT id::text AS id, email::text AS email
            FROM auth.users
           WHERE lower(email) = lower(${target.email})
           LIMIT ${AUTH_USER_MATCH_LIMIT}
        `
      : await db.$queryRaw<unknown[]>`
          SELECT id::text AS id, email::text AS email
            FROM auth.users
           WHERE id = ${target.userId}::uuid
           LIMIT ${AUTH_USER_MATCH_LIMIT}
        `;
  const users = rows.filter(isAuthUserRow);
  if (users.length !== rows.length) {
    throw new Error('auth.users returned a row of an unexpected shape');
  }
  const [user, other] = users;
  if (user === undefined) throw new NotFoundError('Auth user');
  if (other !== undefined) throw new ConflictError('More than one auth user matches the email');
  return { id: user.id, email: user.email };
}

/**
 * Whether `userId` has a verified TOTP factor in `auth.mfa_factors`. The columns are
 * enums in GoTrue and text in the test stub, so both are compared as text.
 */
export async function hasVerifiedTotpFactor(
  db: Prisma.TransactionClient,
  userId: string,
): Promise<boolean> {
  const rows = await db.$queryRaw<unknown[]>`
    SELECT EXISTS (
      SELECT 1
        FROM auth.mfa_factors
       WHERE user_id = ${userId}::uuid
         AND status::text = ${VERIFIED_FACTOR_STATUS}
         AND factor_type::text = ${TOTP_FACTOR_TYPE}
    ) AS verified
  `;
  const [first] = rows;
  if (!isRecord(first) || typeof first['verified'] !== 'boolean') {
    throw new Error('The factor check returned an unexpected shape');
  }
  return first['verified'];
}

/** Whether `userId` holds the platform admin capability (a `platform_admins` row). */
export async function isPlatformAdmin(userId: string): Promise<boolean> {
  const row = await prisma.platformAdmin.findUnique({
    where: { userId },
    select: { userId: true },
  });
  return row !== null;
}

/** The `platform_admins` row of `userId` (when it was granted), or null for a non-admin. */
export async function findPlatformAdminGrant(userId: string): Promise<PlatformAdminGrant | null> {
  return prisma.platformAdmin.findUnique({
    where: { userId },
    select: { userId: true, createdAt: true },
  });
}

/**
 * Grants the platform admin capability. Resolves the auth user, reports an existing
 * row as `already-admin`, and refuses a user without a verified TOTP factor
 * (`refused-no-verified-totp`, nothing written even with `apply`). With `apply` it
 * creates the row and its PLATFORM_ADMIN_GRANTED audit row in one transaction.
 */
export async function grantPlatformAdmin(
  input: PlatformAdminChangeInput,
  options: PlatformAdminChangeOptions,
): Promise<PlatformAdminChange> {
  const { reason, operator } = changeFields(input);
  try {
    return await prisma.$transaction(async (tx): Promise<PlatformAdminChange> => {
      const authUser = await resolveAuthUser(tx, input.target);
      const user: PlatformAdminUser = { source: 'auth.users', ...authUser };
      const existing = await tx.platformAdmin.findUnique({
        where: { userId: authUser.id },
        select: { userId: true },
      });
      if (existing !== null) {
        return { kind: 'grant', outcome: 'already-admin', user, applied: false };
      }
      if (!(await hasVerifiedTotpFactor(tx, authUser.id))) {
        return { kind: 'grant', outcome: 'refused-no-verified-totp', user, applied: false };
      }
      if (!options.apply) {
        return { kind: 'grant', outcome: 'created', user, applied: false };
      }

      const created = await tx.platformAdmin.create({
        data: { userId: authUser.id, grantedBy: operator },
        select: { userId: true, grantedBy: true },
      });
      await recordAdminAction(tx, {
        actor: { label: operator },
        action: AdminAuditAction.PLATFORM_ADMIN_GRANTED,
        targetType: PLATFORM_ADMIN_TARGET_TYPE,
        targetId: authUser.id,
        reason,
        after: { userId: created.userId, grantedBy: created.grantedBy },
      });
      return { kind: 'grant', outcome: 'created', user, applied: true };
    });
  } catch (err) {
    mapPrismaError(err);
  }
}

/** The revoke target: by id straight from platform_admins' key, by email through auth.users. */
async function revokeTargetUser(
  tx: Prisma.TransactionClient,
  target: PlatformAdminUserRef,
): Promise<PlatformAdminUser> {
  if ('userId' in target) return { source: 'platform_admins', id: target.userId };
  return { source: 'auth.users', ...(await resolveAuthUser(tx, target)) };
}

/**
 * Revokes the platform admin capability. A `userId` target is looked up in
 * `platform_admins` only (never `auth.users`); an email target resolves through
 * `auth.users`. No row is `not-admin`. With `apply` it deletes the row and writes its
 * PLATFORM_ADMIN_REVOKED audit row in one transaction. No factor precondition.
 */
export async function revokePlatformAdmin(
  input: PlatformAdminChangeInput,
  options: PlatformAdminChangeOptions,
): Promise<PlatformAdminChange> {
  const { reason, operator } = changeFields(input);
  try {
    return await prisma.$transaction(async (tx): Promise<PlatformAdminChange> => {
      const user = await revokeTargetUser(tx, input.target);
      const existing = await tx.platformAdmin.findUnique({
        where: { userId: user.id },
        select: { userId: true, grantedBy: true, createdAt: true },
      });
      if (existing === null) {
        return { kind: 'revoke', outcome: 'not-admin', user, applied: false };
      }
      if (!options.apply) {
        return { kind: 'revoke', outcome: 'removed', user, applied: false };
      }

      await tx.platformAdmin.delete({ where: { userId: user.id } });
      await recordAdminAction(tx, {
        actor: { label: operator },
        action: AdminAuditAction.PLATFORM_ADMIN_REVOKED,
        targetType: PLATFORM_ADMIN_TARGET_TYPE,
        targetId: user.id,
        reason,
        before: {
          userId: existing.userId,
          grantedBy: existing.grantedBy,
          createdAt: existing.createdAt.toISOString(),
        },
      });
      return { kind: 'revoke', outcome: 'removed', user, applied: true };
    });
  } catch (err) {
    mapPrismaError(err);
  }
}

/** Every `platform_admins` row, oldest first; also rows whose auth user no longer exists. */
export async function listPlatformAdmins(): Promise<PlatformAdminListEntry[]> {
  return prisma.platformAdmin.findMany({
    select: { userId: true, grantedBy: true, createdAt: true },
    orderBy: [{ createdAt: 'asc' }, { userId: 'asc' }],
  });
}
