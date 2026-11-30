import { describe, expect, it } from 'vitest';

import { generateTotpCode } from '../../helpers/totp';

// RFC 6238 appendix B: the SHA-1 seed is the ASCII string "12345678901234567890",
// "1234567890" twice. Ten bytes are exactly sixteen base32 characters, so the seed's
// base32 form is the base32 of "1234567890" twice. A public test vector, not a secret.
const RFC_SEED_HALF_BASE32 = 'GEZDGNBVGY3TQOJQ';
const RFC_SEED_BASE32 = RFC_SEED_HALF_BASE32.repeat(2);

const SECOND_MS = 1000;

// The appendix lists 8-digit codes; a 6-digit code is the same value modulo 10^6,
// i.e. the last six digits.
const RFC_SHA1_VECTORS: ReadonlyArray<{ seconds: number; rfcCode: string; code: string }> = [
  { seconds: 59, rfcCode: '94287082', code: '287082' },
  { seconds: 1111111109, rfcCode: '07081804', code: '081804' },
  { seconds: 1111111111, rfcCode: '14050471', code: '050471' },
  { seconds: 1234567890, rfcCode: '89005924', code: '005924' },
  { seconds: 2000000000, rfcCode: '69279037', code: '279037' },
];

describe('generateTotpCode', () => {
  for (const vector of RFC_SHA1_VECTORS) {
    it(`matches the RFC 6238 SHA-1 vector at ${vector.seconds}s (${vector.rfcCode})`, () => {
      expect(generateTotpCode(RFC_SEED_BASE32, vector.seconds * SECOND_MS)).toBe(vector.code);
    });
  }

  it('pads a code with leading zeros', () => {
    const code = generateTotpCode(RFC_SEED_BASE32, 1234567890 * SECOND_MS);
    expect(code).toHaveLength(6);
    expect(code).toBe('005924');
  });

  it('gives the same code anywhere inside one 30 s step', () => {
    const stepStartMs = 1111111110 * SECOND_MS;
    expect(generateTotpCode(RFC_SEED_BASE32, stepStartMs)).toBe(
      generateTotpCode(RFC_SEED_BASE32, stepStartMs + 29 * SECOND_MS),
    );
  });

  it('accepts a lower-case secret', () => {
    expect(generateTotpCode(RFC_SEED_BASE32.toLowerCase(), 59 * SECOND_MS)).toBe('287082');
  });

  it('rejects a secret that is not base32', () => {
    expect(() => generateTotpCode('NOT-BASE32!', 0)).toThrow(/base32/);
    expect(() => generateTotpCode('GEZDGNBV1890', 0)).toThrow(/base32/);
    expect(() => generateTotpCode('', 0)).toThrow(/base32/);
  });
});
