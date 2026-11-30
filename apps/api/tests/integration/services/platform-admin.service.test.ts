/**
 * Platform admin service (plan A PR-4, T5; invariants S2, S7, S11, review focus
 * R6, R13, R14, R17).
 *
 * Auth users and MFA factors are rows in the worker clone's stub `auth.users
 * (id, email)` and `auth.mfa_factors (id, user_id, factor_type, status)` tables
 * (packages/db/scripts/setup-test-db.ts), never GoTrue users. The clone carries
 * `on_auth_user_created`, so every stub auth user also gets a `user_profiles`
 * row with the same id and email. truncateAll leaves the auth stubs and
 * user_profiles alone, so afterEach deletes this file's rows from all three.
 */

import { randomUUID } from 'node:crypto';

import { prisma } from '@pazarsync/db';
import { AdminAuditAction } from '@pazarsync/db/enums';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ConflictError, NotFoundError, ValidationError } from '@/lib/errors';
import {
  grantPlatformAdmin,
  isPlatformAdmin,
  listPlatformAdmins,
  revokePlatformAdmin,
  type PlatformAdminChangeInput,
} from '@/services/platform-admin.service';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createPlatformAdmin, createUserProfile } from '../../helpers/factories';

const REASON = 'grant for the service test';
const OPERATOR = 'test-operator';
const APPLY = { apply: true } as const;
const DRY_RUN = { apply: false } as const;

/** Ids of the auth users and profiles this file created, deleted after each test. */
const createdIds: string[] = [];

function uniqueEmail(prefix = 'platform-admin'): string {
  return `${prefix}-${randomUUID()}@test.local`;
}

async function insertAuthUser(email: string): Promise<string> {
  const id = randomUUID();
  createdIds.push(id);
  await prisma.$executeRaw`INSERT INTO auth.users (id, email) VALUES (${id}::uuid, ${email})`;
  return id;
}

async function insertFactor(userId: string, factorType: string, status: string): Promise<void> {
  await prisma.$executeRaw`
    INSERT INTO auth.mfa_factors (id, user_id, factor_type, status)
    VALUES (${randomUUID()}::uuid, ${userId}::uuid, ${factorType}, ${status})
  `;
}

/** An auth user with a verified TOTP factor: the precondition of every grant. */
async function authUserWithVerifiedTotp(
  email = uniqueEmail(),
): Promise<{ id: string; email: string }> {
  const id = await insertAuthUser(email);
  await insertFactor(id, 'totp', 'verified');
  return { id, email };
}

function byEmail(email: string, overrides: Partial<PlatformAdminChangeInput> = {}) {
  return { target: { email }, reason: REASON, operator: OPERATOR, ...overrides };
}

function byUserId(userId: string, overrides: Partial<PlatformAdminChangeInput> = {}) {
  return { target: { userId }, reason: REASON, operator: OPERATOR, ...overrides };
}

async function adminRowCount(): Promise<number> {
  return prisma.platformAdmin.count();
}

async function auditRowCount(): Promise<number> {
  return prisma.adminAuditLog.count();
}

describe('platform admin service', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });
  beforeEach(async () => {
    await truncateAll();
  });
  afterEach(async () => {
    const ids = createdIds.splice(0);
    if (ids.length === 0) return;
    await prisma.$executeRaw`DELETE FROM auth.mfa_factors WHERE user_id::text = ANY(${ids}::text[])`;
    await prisma.$executeRaw`DELETE FROM auth.users WHERE id::text = ANY(${ids}::text[])`;
    await prisma.$executeRaw`DELETE FROM user_profiles WHERE id::text = ANY(${ids}::text[])`;
  });

  describe('grant: the verified TOTP precondition', () => {
    it('grant refuses a user with no verified TOTP factor', async () => {
      const email = uniqueEmail();
      const id = await insertAuthUser(email);

      const change = await grantPlatformAdmin(byEmail(email), APPLY);

      expect(change).toEqual({
        kind: 'grant',
        outcome: 'refused-no-verified-totp',
        user: { source: 'auth.users', id, email },
        applied: false,
      });
      expect(await adminRowCount()).toBe(0);
      expect(await auditRowCount()).toBe(0);
    });

    it('dry run reports the missing factor', async () => {
      const email = uniqueEmail();
      await insertAuthUser(email);

      const change = await grantPlatformAdmin(byEmail(email), DRY_RUN);

      expect(change).toMatchObject({ outcome: 'refused-no-verified-totp', applied: false });
      expect(await adminRowCount()).toBe(0);
      expect(await auditRowCount()).toBe(0);
    });

    it('an unverified or non-TOTP factor does not count', async () => {
      const unverifiedEmail = uniqueEmail('unverified');
      const unverifiedId = await insertAuthUser(unverifiedEmail);
      await insertFactor(unverifiedId, 'totp', 'unverified');
      const phoneEmail = uniqueEmail('phone');
      const phoneId = await insertAuthUser(phoneEmail);
      await insertFactor(phoneId, 'phone', 'verified');

      for (const email of [unverifiedEmail, phoneEmail]) {
        const change = await grantPlatformAdmin(byEmail(email), APPLY);
        expect(change).toMatchObject({ outcome: 'refused-no-verified-totp', applied: false });
      }
      expect(await adminRowCount()).toBe(0);
      expect(await auditRowCount()).toBe(0);
    });

    it("another user's verified factor does not count", async () => {
      await authUserWithVerifiedTotp(uniqueEmail('factor-owner'));
      const email = uniqueEmail('no-factor');
      await insertAuthUser(email);

      const change = await grantPlatformAdmin(byEmail(email), APPLY);

      expect(change).toMatchObject({ outcome: 'refused-no-verified-totp', applied: false });
      expect(await adminRowCount()).toBe(0);
    });
  });

  describe('grant and revoke', () => {
    it('dry run reports the change and writes nothing', async () => {
      const user = await authUserWithVerifiedTotp();

      const grant = await grantPlatformAdmin(byEmail(user.email), DRY_RUN);
      expect(grant).toEqual({
        kind: 'grant',
        outcome: 'created',
        user: { source: 'auth.users', id: user.id, email: user.email },
        applied: false,
      });
      expect(await adminRowCount()).toBe(0);
      expect(await auditRowCount()).toBe(0);

      await createPlatformAdmin(user.id);
      const revoke = await revokePlatformAdmin(byUserId(user.id), DRY_RUN);
      expect(revoke).toEqual({
        kind: 'revoke',
        outcome: 'removed',
        user: { source: 'platform_admins', id: user.id },
        applied: false,
      });
      expect(await adminRowCount()).toBe(1);
      expect(await auditRowCount()).toBe(0);
    });

    it('apply grants by email, case-insensitively, and writes one audit row', async () => {
      const user = await authUserWithVerifiedTotp(uniqueEmail('mixed-case'));

      const change = await grantPlatformAdmin(byEmail(user.email.toUpperCase()), APPLY);

      expect(change).toEqual({
        kind: 'grant',
        outcome: 'created',
        user: { source: 'auth.users', id: user.id, email: user.email },
        applied: true,
      });
      const admin = await prisma.platformAdmin.findUniqueOrThrow({ where: { userId: user.id } });
      expect(admin.grantedBy).toBe(OPERATOR);
      const audits = await prisma.adminAuditLog.findMany();
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: AdminAuditAction.PLATFORM_ADMIN_GRANTED,
        targetType: 'platform_admins',
        targetId: user.id,
        actorLabel: OPERATOR,
        actorUserId: null,
        reason: REASON,
        organizationId: null,
      });
    });

    it('apply grants by user id', async () => {
      const user = await authUserWithVerifiedTotp();

      const change = await grantPlatformAdmin(byUserId(user.id), APPLY);

      expect(change).toEqual({
        kind: 'grant',
        outcome: 'created',
        user: { source: 'auth.users', id: user.id, email: user.email },
        applied: true,
      });
      expect(await isPlatformAdmin(user.id)).toBe(true);
      expect(await auditRowCount()).toBe(1);
    });

    it('a second grant is a no-op without a second audit row', async () => {
      const user = await authUserWithVerifiedTotp();

      expect(await grantPlatformAdmin(byEmail(user.email), APPLY)).toMatchObject({
        outcome: 'created',
        applied: true,
      });
      expect(await grantPlatformAdmin(byEmail(user.email), APPLY)).toMatchObject({
        outcome: 'already-admin',
        applied: false,
      });

      expect(await adminRowCount()).toBe(1);
      expect(await auditRowCount()).toBe(1);
    });

    it('revoke removes the row and writes PLATFORM_ADMIN_REVOKED', async () => {
      const user = await authUserWithVerifiedTotp();
      await createPlatformAdmin(user.id, { grantedBy: 'earlier-operator' });

      const change = await revokePlatformAdmin(byEmail(user.email), APPLY);

      expect(change).toEqual({
        kind: 'revoke',
        outcome: 'removed',
        user: { source: 'auth.users', id: user.id, email: user.email },
        applied: true,
      });
      expect(await isPlatformAdmin(user.id)).toBe(false);
      const audits = await prisma.adminAuditLog.findMany();
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: AdminAuditAction.PLATFORM_ADMIN_REVOKED,
        targetType: 'platform_admins',
        targetId: user.id,
        actorLabel: OPERATOR,
        actorUserId: null,
        reason: REASON,
      });
    });

    it('revoking a non-admin is a no-op', async () => {
      const user = await authUserWithVerifiedTotp();

      const change = await revokePlatformAdmin(byEmail(user.email), APPLY);

      expect(change).toMatchObject({ kind: 'revoke', outcome: 'not-admin', applied: false });
      expect(await auditRowCount()).toBe(0);
    });

    it('revokes by user id when no auth user exists', async () => {
      // An admin row whose auth user is gone (or, as for a GoTrue user in these
      // clones, never existed here) must stay revocable.
      const orphanId = randomUUID();
      await createPlatformAdmin(orphanId);

      const change = await revokePlatformAdmin(byUserId(orphanId), APPLY);

      expect(change).toEqual({
        kind: 'revoke',
        outcome: 'removed',
        user: { source: 'platform_admins', id: orphanId },
        applied: true,
      });
      expect(await adminRowCount()).toBe(0);
      const audits = await prisma.adminAuditLog.findMany();
      expect(audits).toHaveLength(1);
      expect(audits[0]).toMatchObject({
        action: AdminAuditAction.PLATFORM_ADMIN_REVOKED,
        targetId: orphanId,
      });
    });

    it('revoke by email still resolves through auth.users', async () => {
      // A profile row claims the email for an admin id, but no auth user has it.
      const email = uniqueEmail('profile-only');
      const adminId = randomUUID();
      createdIds.push(adminId);
      await createUserProfile({ id: adminId, email });
      await createPlatformAdmin(adminId);

      await expect(revokePlatformAdmin(byEmail(email), APPLY)).rejects.toBeInstanceOf(
        NotFoundError,
      );
      expect(await isPlatformAdmin(adminId)).toBe(true);
      expect(await auditRowCount()).toBe(0);
    });

    it('fails for an email no auth user has', async () => {
      await expect(
        grantPlatformAdmin(byEmail(uniqueEmail('nobody')), APPLY),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(await adminRowCount()).toBe(0);
      expect(await auditRowCount()).toBe(0);
    });

    it('fails when two auth users match', async () => {
      const email = uniqueEmail('duplicate');
      const lowerId = await insertAuthUser(email);
      const upperId = await insertAuthUser(email.toUpperCase());
      await insertFactor(lowerId, 'totp', 'verified');
      await insertFactor(upperId, 'totp', 'verified');

      await expect(grantPlatformAdmin(byEmail(email), APPLY)).rejects.toBeInstanceOf(ConflictError);
      expect(await adminRowCount()).toBe(0);
      expect(await auditRowCount()).toBe(0);
    });
  });

  describe('identity comes from auth.users only', () => {
    it('a user_profiles row alone is not an identity', async () => {
      const email = uniqueEmail('profile-only');
      const profile = await createUserProfile({ email });
      createdIds.push(profile.id);

      await expect(grantPlatformAdmin(byEmail(email), APPLY)).rejects.toBeInstanceOf(NotFoundError);
      expect(await adminRowCount()).toBe(0);
    });

    it("a profile that claims the owner's email does not receive the grant", async () => {
      const owner = await authUserWithVerifiedTotp(uniqueEmail('owner'));
      const attacker = await authUserWithVerifiedTotp(uniqueEmail('attacker'));
      // What user_profiles_self_update lets a user do to their own row; the
      // unique index on user_profiles.email is case-sensitive, so this is allowed.
      await prisma.userProfile.update({
        where: { id: attacker.id },
        data: { email: owner.email.toUpperCase() },
      });

      // The exact string the attacker's profile now carries.
      const change = await grantPlatformAdmin(byEmail(owner.email.toUpperCase()), APPLY);

      expect(change).toMatchObject({
        outcome: 'created',
        applied: true,
        user: { source: 'auth.users', id: owner.id },
      });
      expect(await isPlatformAdmin(owner.id)).toBe(true);
      expect(await isPlatformAdmin(attacker.id)).toBe(false);
      expect(await adminRowCount()).toBe(1);
    });
  });

  describe('input and transaction guards', () => {
    it('trims the operator label and refuses a blank one before any database call', async () => {
      // The target does not exist: a lookup would answer NotFoundError, so a
      // ValidationError proves the check runs before the database is asked.
      const missing = uniqueEmail('nobody');
      for (const operator of ['', '   ', '\t \n']) {
        const failure = await grantPlatformAdmin(byEmail(missing, { operator }), APPLY).catch(
          (err: unknown) => err,
        );
        expect(failure).toBeInstanceOf(ValidationError);
        if (!(failure instanceof ValidationError)) throw new Error('expected a ValidationError');
        expect(failure.issues).toEqual([{ field: 'operator', code: 'OPERATOR_REQUIRED' }]);
      }
      const revokeFailure = await revokePlatformAdmin(
        byUserId(randomUUID(), { operator: '  ' }),
        APPLY,
      ).catch((err: unknown) => err);
      expect(revokeFailure).toBeInstanceOf(ValidationError);
      const blankReason = await grantPlatformAdmin(byEmail(missing, { reason: ' ' }), APPLY).catch(
        (err: unknown) => err,
      );
      expect(blankReason).toBeInstanceOf(ValidationError);
      expect(await adminRowCount()).toBe(0);
      expect(await auditRowCount()).toBe(0);

      const user = await authUserWithVerifiedTotp();
      await grantPlatformAdmin(byEmail(user.email, { operator: `  ${OPERATOR}  ` }), APPLY);
      const admin = await prisma.platformAdmin.findUniqueOrThrow({ where: { userId: user.id } });
      expect(admin.grantedBy).toBe(OPERATOR);
      const audit = await prisma.adminAuditLog.findFirstOrThrow();
      expect(audit.actorLabel).toBe(OPERATOR);
    });

    it('grant and its audit row roll back together when the audit insert fails', async () => {
      const user = await authUserWithVerifiedTotp();
      // Postgres text cannot hold U+0000, so the audit insert fails in the
      // database, after the platform_admins insert of the same transaction.
      const reason = 'reason with a \u0000 byte';

      const failure = await grantPlatformAdmin(byEmail(user.email, { reason }), APPLY).catch(
        (err: unknown) => err,
      );

      expect(failure).toBeInstanceOf(Error);
      // The database refused it, not the service's own input check.
      expect(failure).not.toBeInstanceOf(ValidationError);
      expect(await adminRowCount()).toBe(0);
      expect(await auditRowCount()).toBe(0);
    });
  });

  describe('reads', () => {
    it('isPlatformAdmin reads the admin row', async () => {
      const adminId = randomUUID();
      await createPlatformAdmin(adminId);

      expect(await isPlatformAdmin(adminId)).toBe(true);
      expect(await isPlatformAdmin(randomUUID())).toBe(false);
    });

    it('list reads platform_admins only, including rows whose auth user is gone', async () => {
      const user = await authUserWithVerifiedTotp();
      await createPlatformAdmin(user.id, { grantedBy: 'first-operator' });
      const orphanId = randomUUID();
      await createPlatformAdmin(orphanId, { grantedBy: 'second-operator' });

      const admins = await listPlatformAdmins();

      // Two inserts can share a timestamp, so the order is not asserted.
      expect(admins.map((admin) => [admin.userId, admin.grantedBy])).toHaveLength(2);
      expect(admins.map((admin) => [admin.userId, admin.grantedBy])).toEqual(
        expect.arrayContaining([
          [user.id, 'first-operator'],
          [orphanId, 'second-operator'],
        ]),
      );
      for (const admin of admins) expect(admin.createdAt).toBeInstanceOf(Date);
    });
  });
});
