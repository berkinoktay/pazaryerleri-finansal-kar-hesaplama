// RLS contract for platform_admins (plan A PR-4, T3; invariant S1). CI-ONLY:
// this suite TRUNCATEs the database it runs on; never run it locally.
//
// platform_admins says who holds the platform admin capability. No client role
// may read it (a user must not be able to list admins) or write it (a user must
// not be able to make themselves admin). supabase/sql/rls-policies.sql enables
// RLS with NO policy and revokes every privilege from `authenticated` and
// `anon`; the operator CLI and the backend use the postgres connection.
//
// Rows are seeded and read back through Prisma, which bypasses RLS: a client
// write that "succeeded" silently would show up in the read-back.

import { randomUUID } from 'node:crypto';

import { prisma } from '@pazarsync/db';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createPlatformAdmin } from '../../helpers/factories';
import { createAnonClient, createRlsScopedClient } from '../../helpers/rls-client';

const SEEDED_GRANTED_BY = 'test-operator';

interface ClientResult {
  data: unknown;
  error: { message: string } | null;
}

/** A refused read surfaces as an error, or as an empty result. Never as rows. */
function expectNoRowsVisible(result: ClientResult): void {
  if (result.error === null) {
    expect(result.data).toEqual([]);
  } else {
    expect(result.error).not.toBeNull();
  }
}

/** A refused write surfaces as an error, or as a silently filtered write with no data. */
function expectWriteRefused(result: ClientResult): void {
  if (result.error === null) {
    expect(result.data).toBeNull();
  } else {
    expect(result.error).not.toBeNull();
  }
}

describe('RLS: platform_admins', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    // platform_admins is in the truncate list, so a pooled user granted here is
    // never a later test's admin.
    await truncateAll();
  });

  it('authenticated user cannot SELECT platform_admins, including their own row', async () => {
    const { user, client } = await createRlsScopedClient();
    await createPlatformAdmin(user.id);

    expectNoRowsVisible(await client.from('platform_admins').select('user_id'));
    expectNoRowsVisible(
      await client.from('platform_admins').select('user_id').eq('user_id', user.id),
    );

    // The row exists; the client just cannot see it.
    expect(await prisma.platformAdmin.count({ where: { userId: user.id } })).toBe(1);
  });

  it('authenticated user cannot INSERT their own user_id', async () => {
    const { user, client } = await createRlsScopedClient();

    // An otherwise valid row (updated_at has no DB default), so a refusal can
    // only come from the privilege and RLS layers, not from a NOT NULL error.
    const result = await client.from('platform_admins').insert({
      user_id: user.id,
      granted_by: 'self-service',
      updated_at: new Date().toISOString(),
    });

    expectWriteRefused(result);
    expect(await prisma.platformAdmin.count({ where: { userId: user.id } })).toBe(0);
  });

  it('authenticated user cannot UPDATE or DELETE a row', async () => {
    const { user, client } = await createRlsScopedClient();
    await createPlatformAdmin(user.id, { grantedBy: SEEDED_GRANTED_BY });

    expectWriteRefused(
      await client
        .from('platform_admins')
        .update({ granted_by: 'tampered' })
        .eq('user_id', user.id),
    );
    expectWriteRefused(await client.from('platform_admins').delete().eq('user_id', user.id));

    const stored = await prisma.platformAdmin.findUnique({ where: { userId: user.id } });
    expect(stored?.grantedBy).toBe(SEEDED_GRANTED_BY);
  });

  it('anon cannot SELECT or INSERT', async () => {
    const client = createAnonClient();
    const seededUserId = randomUUID();
    await createPlatformAdmin(seededUserId);

    expectNoRowsVisible(await client.from('platform_admins').select('user_id'));

    const intruderId = randomUUID();
    expectWriteRefused(
      await client.from('platform_admins').insert({
        user_id: intruderId,
        granted_by: 'anonymous',
        updated_at: new Date().toISOString(),
      }),
    );

    expect(await prisma.platformAdmin.count({ where: { userId: intruderId } })).toBe(0);
    expect(await prisma.platformAdmin.count({ where: { userId: seededUserId } })).toBe(1);
  });
});
