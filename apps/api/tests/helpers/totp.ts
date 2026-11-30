import { createHmac } from 'node:crypto';

/**
 * RFC 6238 TOTP code generator for tests (SHA-1, 30 s step, 6 digits: the
 * parameters GoTrue uses for its TOTP factors). Hand-written on `node:crypto`
 * so the suite needs no OTP dependency.
 *
 * Test-only: it lets `createMfaVerifiedTestUser` answer a real GoTrue TOTP
 * challenge. Never log the secret or a code.
 */

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const BASE32_BITS_PER_CHAR = 5;
const BITS_PER_BYTE = 8;
const BYTE_MASK = 0xff;

const TOTP_STEP_MS = 30_000;
const TOTP_DIGITS = 6;
const TOTP_MODULUS = 10 ** TOTP_DIGITS;
const COUNTER_BYTES = 8;
/** Low nibble of the last HMAC byte picks the 4-byte window (RFC 4226 5.3). */
const TRUNCATION_OFFSET_MASK = 0x0f;
/** Drops the sign bit of the 31-bit dynamic binary code (RFC 4226 5.3). */
const SIGN_BIT_MASK = 0x7fffffff;

/** Decodes an RFC 4648 base32 string (case-insensitive, optional trailing `=`). */
function decodeBase32(input: string): Buffer {
  const normalized = input.toUpperCase().replace(/=+$/, '');
  if (normalized.length === 0) {
    throw new Error('TOTP secret must be a non-empty base32 string');
  }

  const bytes: number[] = [];
  let buffer = 0;
  let bitCount = 0;
  for (const char of normalized) {
    const value = BASE32_ALPHABET.indexOf(char);
    if (value === -1) {
      throw new Error('TOTP secret is not valid base32');
    }
    buffer = (buffer << BASE32_BITS_PER_CHAR) | value;
    bitCount += BASE32_BITS_PER_CHAR;
    if (bitCount >= BITS_PER_BYTE) {
      bitCount -= BITS_PER_BYTE;
      bytes.push((buffer >> bitCount) & BYTE_MASK);
    }
  }
  return Buffer.from(bytes);
}

/**
 * The TOTP code for `base32Secret` at `atMs` (milliseconds since the epoch,
 * default now), zero-padded to six digits.
 */
export function generateTotpCode(base32Secret: string, atMs: number = Date.now()): string {
  const key = decodeBase32(base32Secret);

  const counter = Buffer.alloc(COUNTER_BYTES);
  counter.writeBigUInt64BE(BigInt(Math.floor(atMs / TOTP_STEP_MS)));

  const hmac = createHmac('sha1', key).update(counter).digest();
  const lastByte = hmac[hmac.length - 1];
  if (lastByte === undefined) {
    throw new Error('HMAC-SHA1 returned an empty digest');
  }
  const offset = lastByte & TRUNCATION_OFFSET_MASK;
  const binary = hmac.readUInt32BE(offset) & SIGN_BIT_MASK;

  return String(binary % TOTP_MODULUS).padStart(TOTP_DIGITS, '0');
}
