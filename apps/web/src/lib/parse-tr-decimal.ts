import Decimal from 'decimal.js';

/**
 * Shared tr-TR decimal parsing and formatting for editable numeric fields
 * (money, percentages, desi). Locale-fixed on purpose: the input convention is
 * Turkish regardless of the UI locale, so an en-locale formatter never prints
 * "1.5" into a field whose parser reads '.' as a thousands separator.
 *
 * Lives in `@/lib` because both a shared pattern (MoneyInput / PercentageInput)
 * and the products feature (desi input) parse the same way.
 *
 * Money and percent fields read a dot followed by one or two digits as the
 * decimal separator first (`rewriteDotDecimal`), then refuse any other dot
 * outside a well-formed thousands grouping (`hasWellFormedGrouping`).
 */

export interface ParseTrDecimalOptions {
  /**
   * `true` (money): '.' is a thousands separator and is dropped, the first ','
   * is the decimal separator ("1.234,5" is 1234.5, "1.5" is 15).
   * `false` (desi): no thousands separators; a single ',' OR a single '.' is
   * the decimal separator ("1,5" and "1.5" are both 1.5, "1.234,5" is invalid).
   */
  grouping: boolean;
}

/**
 * The only shape handed to `new Decimal`: an optional leading sign, then
 * digits with at most one '.' (a leading or trailing '.' is allowed so an
 * in-progress buffer such as "1," still parses). Whitelisting here keeps the
 * forms `new Decimal` would otherwise accept (exponents "1e3", hex "0x10",
 * binary/octal, "Infinity", "NaN") out of every numeric field.
 */
const PLAIN_DECIMAL = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/;

const DECIMAL_SEPARATOR_PATTERN = /[.,]/g;

const DEFAULT_MAX_FRACTION_DIGITS = 2;

function toDotNotation(trimmed: string, grouping: boolean): string | null {
  if (grouping) {
    // Drop every thousands separator, then the first ',' becomes the decimal
    // point. A second ',' survives and fails the whitelist.
    return trimmed.replace(/\./g, '').replace(',', '.');
  }
  const separatorCount = trimmed.match(DECIMAL_SEPARATOR_PATTERN)?.length ?? 0;
  if (separatorCount > 1) return null;
  return trimmed.replace(',', '.');
}

/**
 * Parse a tr-TR numeric string into a Decimal. Returns `null` for empty or
 * unparseable input so callers can tell "user cleared the field" from "user
 * typed 0". The sign passes through and every fraction digit is kept: range
 * and scale checks belong to the caller.
 */
export function parseTrDecimal(input: string, options: ParseTrDecimalOptions): Decimal | null {
  const trimmed = input.trim();
  if (trimmed === '') return null;
  const normalized = toDotNotation(trimmed, options.grouping);
  if (normalized === null || !PLAIN_DECIMAL.test(normalized)) return null;
  return new Decimal(normalized);
}

/**
 * A dot followed by one or two digits, with only an optional sign and digits before it:
 * the dot is the decimal separator ("12.50", "12.5", ".5", "-12.5"). Three digits after a
 * dot do not match ("1.250" stays a thousands group), and neither does a text with a comma
 * or a second dot.
 */
const DOT_DECIMAL = /^([+-]?[0-9]*)\.([0-9]{1,2})$/;

/** Rewrites a dot decimal ("12.5") to the decimal comma ("12,5"); any other text is returned unchanged. */
export function rewriteDotDecimal(text: string): string {
  return text.replace(DOT_DECIMAL, '$1,$2');
}

/**
 * A well-formed Turkish thousands grouping: one to three leading digits (not starting with 0),
 * then groups of a dot and exactly three digits. It matches "1.250", "12.500" and "12.505"; it
 * does not match ".500", "0.500", "1250.000", "1.2345", "1.25.000" or "1.250.50".
 */
const GROUPED_INTEGER = /^[1-9][0-9]{0,2}(?:\.[0-9]{3})+$/;

/** One leading sign, ignored by the grouping check. */
const LEADING_SIGN = /^[+-]/;

const DECIMAL_COMMA = ',';

const GROUPING_DOT = '.';

/**
 * Whether every dot of an amount text sits in a well-formed thousands grouping of its integer
 * part (`GROUPED_INTEGER`). Pass the text after `rewriteDotDecimal`, so a dot decimal ("12.5")
 * is already a comma. One leading '+' or '-' is ignored.
 *
 * Malformed: a dot after the first decimal comma ("1,250.50"), and an integer part (the text
 * before the comma) that holds a dot outside a well-formed grouping ("0.125", "1.2345", "12.",
 * "1.25.000", ".500"). Well formed: a grouped integer part ("1.250", "-1.250", "1.234,50") and
 * any text without a dot ("12,5", "5", ""). Only the dots are checked; whether the rest is a
 * number is left to the parser.
 */
export function hasWellFormedGrouping(text: string): boolean {
  const unsigned = text.replace(LEADING_SIGN, '');
  const commaIndex = unsigned.indexOf(DECIMAL_COMMA);
  const integerPart = commaIndex === -1 ? unsigned : unsigned.slice(0, commaIndex);
  const afterComma = commaIndex === -1 ? '' : unsigned.slice(commaIndex + 1);
  if (afterComma.includes(GROUPING_DOT)) return false;
  return !integerPart.includes(GROUPING_DOT) || GROUPED_INTEGER.test(integerPart);
}

/**
 * Format a decimal (a Decimal or an API dot string such as "1.50") as a
 * tr-TR editing string: comma decimal separator, no thousands grouping, no
 * exponent, at most `maxFractionDigits` fraction digits (half-up rounding,
 * trailing zeros dropped). "1.50" -> "1,5", "3" -> "3".
 *
 * Decimal math end to end, never `toNumber()`, so large or long values do not
 * drift. Throws a DecimalError when a string is not a number; callers pass
 * backend-served decimal strings.
 */
export function formatTrDecimal(
  value: string | Decimal,
  maxFractionDigits: number = DEFAULT_MAX_FRACTION_DIGITS,
): string {
  const decimal = typeof value === 'string' ? new Decimal(value) : value;
  // toFixed() with no argument prints plain notation (never an exponent) and,
  // after toDecimalPlaces, no trailing zeros. A rounded negative zero prints "0".
  const plain = decimal.toDecimalPlaces(maxFractionDigits, Decimal.ROUND_HALF_UP).toFixed();
  return plain.replace('.', ',');
}

/**
 * Format a decimal (a Decimal or an API dot string such as "90.00") as a tr-TR editing string
 * with exactly `fractionDigits` fraction digits: comma separator, zeros kept, no grouping, no
 * exponent, half-up rounding, never "-0,00". "90" -> "90,00", "12.5" -> "12,50", "1.235" -> "1,24".
 */
export function formatTrDecimalFixed(value: string | Decimal, fractionDigits: number): string {
  const decimal = typeof value === 'string' ? new Decimal(value) : value;
  // Rounding first, then toFixed: a rounded negative zero prints "0.00", where
  // toFixed(n, rounding) alone would print "-0.00".
  return decimal
    .toDecimalPlaces(fractionDigits, Decimal.ROUND_HALF_UP)
    .toFixed(fractionDigits)
    .replace('.', ',');
}
