import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '@pazarsync/db';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createUserProfile } from '../../helpers/factories';
import { createAnonClient, createRlsScopedClient } from '../../helpers/rls-client';

describe('RLS — user_profiles', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('user CAN read own profile', async () => {
    const { user, client } = await createRlsScopedClient({ fullName: 'Self' });

    const { data, error } = await client.from('user_profiles').select('*').eq('id', user.id);

    expect(error).toBeNull();
    expect(data).toHaveLength(1);
    expect(data?.[0]?.full_name).toBe('Self');
  });

  it("user CANNOT read another user's profile", async () => {
    const { client } = await createRlsScopedClient({ fullName: 'Self' });
    const other = await createUserProfile({ fullName: 'Other' });

    const { data, error } = await client.from('user_profiles').select('*').eq('id', other.id);

    // RLS filters the row — no error, just an empty result.
    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it('anon cannot read any profile', async () => {
    await createUserProfile();
    const client = createAnonClient();

    const { data, error } = await client.from('user_profiles').select('*');

    // Either an empty result or an RLS/permission error — both are denials.
    if (error === null) {
      expect(data).toEqual([]);
    }
  });

  it('user CANNOT update own profile, identity columns included', async () => {
    const { user, client } = await createRlsScopedClient({ fullName: 'Self' });
    const before = await prisma.userProfile.findUniqueOrThrow({ where: { id: user.id } });

    for (const patch of [
      { email: 'someone-else@test.local' },
      { full_name: 'Someone Else' },
      { timezone: 'Europe/Berlin' },
    ]) {
      const { data, error } = await client
        .from('user_profiles')
        .update(patch)
        .eq('id', user.id)
        .select();
      // Without an UPDATE policy RLS filters the statement to zero rows, no error.
      expect(error).toBeNull();
      expect(data).toEqual([]);
    }

    const after = await prisma.userProfile.findUniqueOrThrow({ where: { id: user.id } });
    expect(after).toEqual(before);
  });

  it("user CANNOT update another user's profile", async () => {
    const { client } = await createRlsScopedClient();
    const other = await createUserProfile();

    const { data, error } = await client
      .from('user_profiles')
      .update({ timezone: 'Europe/Berlin' })
      .eq('id', other.id)
      .select();

    expect(error).toBeNull();
    expect(data).toEqual([]);
  });

  it('user CANNOT insert a profile, not even their own', async () => {
    const { user, client } = await createRlsScopedClient();
    await prisma.userProfile.delete({ where: { id: user.id } });
    const foreignId = '00000000-0000-0000-0000-000000000001';

    for (const id of [user.id, foreignId]) {
      const { error } = await client.from('user_profiles').insert({
        id,
        email: 'attacker@test.local',
        updated_at: new Date().toISOString(),
      });
      // insufficient_privilege: refused by RLS, not by a column constraint.
      expect(error?.code).toBe('42501');
    }
  });
});
