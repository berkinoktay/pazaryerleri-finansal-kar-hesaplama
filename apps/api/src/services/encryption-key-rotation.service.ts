/**
 * Re-encrypts every secret stored under `ENCRYPTION_KEY` with a new key
 * (docs/SECURITY.md, "Rotation"). Only `scripts/rotate-encryption-key.ts` calls it.
 *
 * It reads the stores of ALL organizations on purpose: the key is platform-wide, so a
 * store left out would lose its marketplace connection. ESLint refuses an import of this
 * file from the rest of `src/`.
 */

import { prisma } from '@pazarsync/db';

import {
  reencryptSecret,
  UndecryptableSecretError,
  type EncryptionKeyPair,
  type ReencryptResult,
} from '../lib/reencrypt-secret';

/** One transaction covers every store, so it may outlast Prisma's 5 second default. */
const ROTATION_TX_OPTIONS = { maxWait: 10_000, timeout: 120_000 } as const;

/** Counts only: a report never carries a secret, encrypted or not. */
export interface KeyRotationReport {
  readonly stores: number;
  /** Values moved to the next key, or that a dry run would move. */
  readonly rotated: number;
  readonly alreadyRotated: number;
  readonly applied: boolean;
}

/** A run that wrote nothing because of the listed values. */
export class KeyRotationRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KeyRotationRefusedError';
  }
}

interface StoredSecrets {
  readonly id: string;
  readonly credentials: unknown;
  readonly webhookSecret: string | null;
}

/** The result for one column, or null after adding the column to `unreadable`. */
function rotateColumn(
  value: unknown,
  column: string,
  storeId: string,
  keys: EncryptionKeyPair,
  unreadable: string[],
): ReencryptResult | null {
  try {
    if (typeof value !== 'string') throw new UndecryptableSecretError();
    return reencryptSecret(value, keys);
  } catch (err) {
    if (!(err instanceof UndecryptableSecretError)) throw err;
    unreadable.push(`store ${storeId} ${column}`);
    return null;
  }
}

/**
 * Moves `stores.credentials` and `stores.webhook_secret` to `keys.next`, all of them or
 * none: one value that neither key opens refuses the run. The rows stay locked until the
 * commit, but a process still running with the old key would write old-key values right
 * after it, so the API and the worker are stopped first.
 */
export async function rotateStoredSecrets(
  keys: EncryptionKeyPair,
  options: { readonly apply: boolean },
): Promise<KeyRotationReport> {
  if (keys.current.equals(keys.next)) {
    throw new KeyRotationRefusedError('the current and the next key are the same');
  }

  return prisma.$transaction(async (tx) => {
    const stores = await tx.$queryRaw<StoredSecrets[]>`
      SELECT id, credentials, webhook_secret AS "webhookSecret"
      FROM stores
      ORDER BY id
      FOR UPDATE
    `;

    const unreadable: string[] = [];
    const results = stores.map((store) => ({
      id: store.id,
      credentials: rotateColumn(store.credentials, 'credentials', store.id, keys, unreadable),
      webhookSecret:
        store.webhookSecret === null
          ? null
          : rotateColumn(store.webhookSecret, 'webhook_secret', store.id, keys, unreadable),
    }));
    if (unreadable.length > 0) {
      throw new KeyRotationRefusedError(
        `neither the current nor the next key opens: ${unreadable.join(', ')}`,
      );
    }

    let rotated = 0;
    let alreadyRotated = 0;
    for (const { id, credentials, webhookSecret } of results) {
      const data: { credentials?: string; webhookSecret?: string } = {};
      if (credentials?.outcome === 'rotated') data.credentials = credentials.encoded;
      if (webhookSecret?.outcome === 'rotated') data.webhookSecret = webhookSecret.encoded;

      const changed = Object.keys(data).length;
      rotated += changed;
      alreadyRotated += (webhookSecret === null ? 1 : 2) - changed;
      if (options.apply && changed > 0) await tx.store.update({ where: { id }, data });
    }

    return { stores: stores.length, rotated, alreadyRotated, applied: options.apply };
  }, ROTATION_TX_OPTIONS);
}
