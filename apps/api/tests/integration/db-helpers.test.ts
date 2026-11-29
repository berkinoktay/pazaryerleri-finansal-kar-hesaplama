import { randomUUID } from 'node:crypto';

import { describe, it, expect, beforeAll, beforeEach } from 'vitest';
import { ensureDbReachable, truncateAll, prisma } from '../helpers/db';
import { createOrganization, createPlatformAdmin } from '../helpers/factories';

// One user id shared by the two platform admin tests below: the first grants
// it, the second (run next, same file) must find it gone. Pooled auth users
// survive truncateAll, so a grant that leaked would make a later test's
// "non-admin" an admin.
const GRANTED_IN_PREVIOUS_TEST_USER_ID = randomUUID();

describe('DB test helpers', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('truncateAll produces an empty organizations table', async () => {
    const count = await prisma.organization.count();
    expect(count).toBe(0);
  });

  it('createOrganization factory produces a queryable record', async () => {
    const org = await createOrganization({ name: 'Acme', slug: 'acme' });
    expect(org.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(org.name).toBe('Acme');
    expect(org.slug).toBe('acme');

    const fromDb = await prisma.organization.findUnique({ where: { id: org.id } });
    expect(fromDb?.name).toBe('Acme');
  });

  it('each test starts with an empty DB (isolation)', async () => {
    const count = await prisma.organization.count();
    expect(count).toBe(0); // proves the previous test's data was truncated
  });

  it('truncateAll clears platform_admins and admin_audit_logs', async () => {
    const userId = randomUUID();
    await createPlatformAdmin(userId);
    await prisma.adminAuditLog.create({
      data: {
        actorLabel: 'test-operator',
        action: 'PLATFORM_ADMIN_GRANTED',
        targetType: 'platform_admins',
        targetId: userId,
        reason: 'db helper test',
      },
    });

    await truncateAll();

    expect(await prisma.platformAdmin.count()).toBe(0);
    expect(await prisma.adminAuditLog.count()).toBe(0);
  });

  it('grants a platform admin for the next test', async () => {
    await createPlatformAdmin(GRANTED_IN_PREVIOUS_TEST_USER_ID);
    const admin = await prisma.platformAdmin.findUnique({
      where: { userId: GRANTED_IN_PREVIOUS_TEST_USER_ID },
    });
    expect(admin).not.toBeNull();
  });

  it('a user granted in the previous test is not admin after truncateAll', async () => {
    const admin = await prisma.platformAdmin.findUnique({
      where: { userId: GRANTED_IN_PREVIOUS_TEST_USER_ID },
    });
    expect(admin).toBeNull();
  });
});
