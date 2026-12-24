import { randomBytes } from 'node:crypto';

import { decrypt, encrypt } from '@pazarsync/sync-core';
import { describe, expect, it } from 'vitest';

import { reencryptSecret, UndecryptableSecretError } from '@/lib/reencrypt-secret';

const PLAINTEXT = JSON.stringify({ apiKey: 'key', apiSecret: 'şifre-ğüı' });

function keys(): { current: Buffer; next: Buffer } {
  return { current: randomBytes(32), next: randomBytes(32) };
}

describe('reencryptSecret', () => {
  it('moves a value from the current key to the next one, text unchanged', () => {
    const pair = keys();

    const result = reencryptSecret(encrypt(PLAINTEXT, pair.current), pair);

    if (result.outcome !== 'rotated') throw new Error('expected a rotated value');
    expect(decrypt(result.encoded, pair.next)).toBe(PLAINTEXT);
    expect(() => decrypt(result.encoded, pair.current)).toThrow();
  });

  it('leaves a value the next key already opens alone', () => {
    const pair = keys();
    expect(reencryptSecret(encrypt(PLAINTEXT, pair.next), pair)).toEqual({
      outcome: 'already-rotated',
    });
  });

  it.each([
    ['a value of a third key', () => encrypt(PLAINTEXT, randomBytes(32))],
    ['a value that is not an envelope', () => 'test-encrypted-blob'],
    ['an empty value', () => ''],
  ])('refuses %s without repeating it', (_case, encoded) => {
    const value = encoded();
    let caught: unknown;
    try {
      reencryptSecret(value, keys());
    } catch (err) {
      caught = err;
    }
    if (!(caught instanceof UndecryptableSecretError)) throw new Error('expected a refusal');
    if (value !== '') expect(caught.message).not.toContain(value);
    expect(caught.cause).toBeUndefined();
  });
});
