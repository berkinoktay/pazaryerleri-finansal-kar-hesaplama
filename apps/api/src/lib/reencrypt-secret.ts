import { decrypt, encrypt } from '@pazarsync/sync-core';

/** The key the stored secrets use today and the one that replaces it. */
export interface EncryptionKeyPair {
  readonly current: Buffer;
  readonly next: Buffer;
}

export type ReencryptResult =
  | { readonly outcome: 'rotated'; readonly encoded: string }
  | { readonly outcome: 'already-rotated' };

/**
 * A stored secret that neither key opens. It carries no `cause` and does not repeat the
 * value, so an operator's terminal never shows a piece of a secret.
 */
export class UndecryptableSecretError extends Error {
  constructor() {
    super('neither the current nor the next key opens the stored value');
    this.name = 'UndecryptableSecretError';
  }
}

/** The plaintext, or null when `key` does not open the value (AES-GCM authenticates it). */
function decryptOrNull(encoded: string, key: Buffer): string | null {
  try {
    return decrypt(encoded, key);
  } catch {
    return null;
  }
}

/**
 * Moves one stored secret from the current key to the next one. A value the next key
 * already opens is left alone, so a rotation can run again after a partial or repeated run.
 */
export function reencryptSecret(encoded: string, keys: EncryptionKeyPair): ReencryptResult {
  if (decryptOrNull(encoded, keys.next) !== null) return { outcome: 'already-rotated' };
  const plaintext = decryptOrNull(encoded, keys.current);
  if (plaintext === null) throw new UndecryptableSecretError();
  return { outcome: 'rotated', encoded: encrypt(plaintext, keys.next) };
}
