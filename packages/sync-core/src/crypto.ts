import { decrypt, encrypt, KEY_LENGTH_BYTES } from '@pazarsync/crypto-core';

// The AES-256-GCM envelope (encrypt/decrypt) lives in @pazarsync/crypto-core,
// a dependency-free leaf, so the wire format is shared with packages/db's seed
// script without a workspace cycle. This module adds the env-keyed wrappers
// used at runtime by the api + sync-worker.
const ENCRYPTION_KEY_ENV = 'ENCRYPTION_KEY';

/**
 * Thrown when `ENCRYPTION_KEY` is missing or malformed. Maps to 500
 * `SERVER_CONFIG_ERROR` via `problemDetailsForError` — the `code`
 * makes ops log-scanning find this fast (vs. "just another 500").
 *
 * `validateRequiredEnv()` at boot catches this case early, so in
 * practice it cannot reach a live request. The class/branch pair
 * is kept as defense-in-depth for any future caller that loads the
 * key lazily (e.g. key rotation, per-tenant keys).
 */
export class EncryptionKeyError extends Error {
  readonly status = 500 as const;
  readonly code = 'SERVER_CONFIG_ERROR' as const;

  constructor(message: string) {
    super(message);
    this.name = 'EncryptionKeyError';
  }
}

// Re-export the pure cipher primitives so existing `@pazarsync/sync-core`
// imports keep working; the implementation is the crypto-core leaf.
export { decrypt, encrypt };

/**
 * Decode an AES-256 key (hex-encoded, 64 hex chars / 32 bytes) read from the env var
 * `variable`. Throws `EncryptionKeyError` if it is missing or malformed; the message
 * names the variable, never the value.
 */
export function parseEncryptionKey(variable: string, raw: string | undefined): Buffer {
  if (raw === undefined || raw.length === 0) {
    throw new EncryptionKeyError(
      `${variable} is required. Generate one with \`pnpm gen:encryption-key\`.`,
    );
  }
  if (!/^[0-9a-fA-F]+$/.test(raw)) {
    throw new EncryptionKeyError(`${variable} must be hex-encoded.`);
  }
  const key = Buffer.from(raw, 'hex');
  if (key.length !== KEY_LENGTH_BYTES) {
    throw new EncryptionKeyError(
      `${variable} must decode to ${KEY_LENGTH_BYTES.toString()} bytes ` +
        `(${(KEY_LENGTH_BYTES * 2).toString()} hex chars). Got ${key.length.toString()} bytes.`,
    );
  }
  return key;
}

/**
 * Read the runtime key from `ENCRYPTION_KEY`. Throws `EncryptionKeyError` if it is
 * missing or malformed: failing fast is preferable to silently encrypting with a
 * weakened key.
 */
export function loadEncryptionKey(): Buffer {
  return parseEncryptionKey(ENCRYPTION_KEY_ENV, process.env[ENCRYPTION_KEY_ENV]);
}

/**
 * Encrypt a JSON-serializable credentials object with the key loaded from
 * the environment. Primary use: marketplace API keys/secrets before writing
 * to the `stores.credentials` column.
 */
export function encryptCredentials(credentials: Record<string, unknown>): string {
  return encrypt(JSON.stringify(credentials), loadEncryptionKey());
}

/**
 * Decrypt a credentials blob. Returns `unknown` — callers MUST narrow with
 * a type guard (e.g. `isTrendyolCredentials`) before using the value.
 */
export function decryptCredentials(encoded: string): unknown {
  return JSON.parse(decrypt(encoded, loadEncryptionKey()));
}
