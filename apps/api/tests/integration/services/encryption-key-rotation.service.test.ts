import { randomBytes } from 'node:crypto';

import { prisma } from '@pazarsync/db';
import { decrypt, encrypt } from '@pazarsync/sync-core';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { rotateStoredSecrets } from '@/services/encryption-key-rotation.service';

import { ensureDbReachable, truncateAll } from '../../helpers/db';
import { createOrganization, createStore } from '../../helpers/factories';

const KEYS = { current: randomBytes(32), next: randomBytes(32) };
const CREDENTIALS = JSON.stringify({ supplierId: '1', apiKey: 'key', apiSecret: 'secret' });
const WEBHOOK_SECRET = JSON.stringify({ username: 'user', password: 'password' });

/** A store whose secrets are encrypted with `key`; the webhook secret is optional. */
async function storeWithSecrets(key: Buffer, options: { webhook: boolean }): Promise<string> {
  const organization = await createOrganization();
  const store = await createStore(organization.id);
  await prisma.store.update({
    where: { id: store.id },
    data: {
      credentials: encrypt(CREDENTIALS, key),
      webhookSecret: options.webhook ? encrypt(WEBHOOK_SECRET, key) : null,
    },
  });
  return store.id;
}

async function secretsOf(
  storeId: string,
): Promise<{ credentials: string; webhookSecret: string | null }> {
  const { credentials, webhookSecret } = await prisma.store.findUniqueOrThrow({
    where: { id: storeId },
    select: { credentials: true, webhookSecret: true },
  });
  if (typeof credentials !== 'string') throw new Error('credentials are not a string');
  return { credentials, webhookSecret };
}

describe('rotateStoredSecrets', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });
  beforeEach(async () => {
    await truncateAll();
  });

  it('moves the secrets of every store to the next key', async () => {
    const withWebhook = await storeWithSecrets(KEYS.current, { webhook: true });
    const withoutWebhook = await storeWithSecrets(KEYS.current, { webhook: false });

    const report = await rotateStoredSecrets(KEYS, { apply: true });

    expect(report).toEqual({ stores: 2, rotated: 3, alreadyRotated: 0, applied: true });
    const first = await secretsOf(withWebhook);
    expect(decrypt(first.credentials, KEYS.next)).toBe(CREDENTIALS);
    expect(decrypt(first.webhookSecret ?? '', KEYS.next)).toBe(WEBHOOK_SECRET);
    const second = await secretsOf(withoutWebhook);
    expect(decrypt(second.credentials, KEYS.next)).toBe(CREDENTIALS);
    expect(second.webhookSecret).toBeNull();
  });

  it('a dry run counts the same values and writes nothing', async () => {
    const id = await storeWithSecrets(KEYS.current, { webhook: true });
    const before = await secretsOf(id);

    const report = await rotateStoredSecrets(KEYS, { apply: false });

    expect(report).toEqual({ stores: 1, rotated: 2, alreadyRotated: 0, applied: false });
    expect(await secretsOf(id)).toEqual(before);
  });

  it('a second run finds everything rotated and rewrites nothing', async () => {
    const id = await storeWithSecrets(KEYS.current, { webhook: true });
    await rotateStoredSecrets(KEYS, { apply: true });
    const before = await secretsOf(id);

    const report = await rotateStoredSecrets(KEYS, { apply: true });

    expect(report).toEqual({ stores: 1, rotated: 0, alreadyRotated: 2, applied: true });
    expect(await secretsOf(id)).toEqual(before);
  });

  it('one value neither key opens refuses the whole run and names its store and column', async () => {
    const good = await storeWithSecrets(KEYS.current, { webhook: true });
    const bad = await storeWithSecrets(KEYS.current, { webhook: false });
    const foreign = encrypt(WEBHOOK_SECRET, randomBytes(32));
    await prisma.store.update({ where: { id: bad }, data: { webhookSecret: foreign } });
    const before = await secretsOf(good);

    await expect(rotateStoredSecrets(KEYS, { apply: true })).rejects.toThrow(
      new RegExp(`${bad}.*webhook_secret`),
    );

    expect(await secretsOf(good)).toEqual(before);
    expect((await secretsOf(bad)).webhookSecret).toBe(foreign);
  });

  it('refuses two equal keys', async () => {
    await expect(
      rotateStoredSecrets({ current: KEYS.current, next: KEYS.current }, { apply: false }),
    ).rejects.toThrow(/same/);
  });
});
