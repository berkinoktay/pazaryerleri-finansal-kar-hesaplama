import Decimal from 'decimal.js';

import { COST_AMOUNT_GROSS_MAX, COST_WRITE_MAX_VARIANT_IDS } from '@pazarsync/utils';

import { parseTrMoney } from '@/components/patterns/money-input';

import { AMOUNT_MAX_FRACTION_DIGITS, VAT_RATE_OPTIONS } from '../validation/cost-profile.schema';

/** What a quick amount field holds: the amount to send, or a refusal. */
export type AmountDraft = { ok: true; amountGross: string } | { ok: false };

const REFUSED: AmountDraft = { ok: false };

/**
 * A '.' that is not a thousands separator: one not followed by exactly three digits and then
 * the next separator or the end. It matches "12.50" (a decimal point typed the English way,
 * which the tr-TR parser would read as 1250) and "1.2"; it does not match the '.' of "1.250"
 * or "1.250,5".
 */
const NON_GROUPING_DOT = /\.(?!\d{3}(?:[.,]|$))/;

const DECIMAL_COMMA = ',';

const NON_DIGIT = /\D/g;

/** The digits typed after the decimal comma, counted in the text (0 without a comma). */
function fractionDigitCount(text: string): number {
  const commaIndex = text.indexOf(DECIMAL_COMMA);
  if (commaIndex === -1) return 0;
  return text.slice(commaIndex + 1).replace(NON_DIGIT, '').length;
}

/**
 * Reads the text of a quick amount input into the amount to send. It parses the text itself
 * rather than trusting the value `MoneyInput` reported: `nonNegative` flips a negative before
 * reporting it, and a seeded input that was never typed into reports nothing.
 *
 * Refused (never rounded or corrected): empty text, any '-', a '.' that is not a thousands
 * separator, more than `AMOUNT_MAX_FRACTION_DIGITS` digits after the comma, text that does
 * not parse, and an amount above `COST_AMOUNT_GROSS_MAX`. "0" is a valid amount. An accepted
 * amount comes back as a two-decimal string ("12,5" is "12.50").
 */
export function readAmountDraft(raw: string): AmountDraft {
  const text = raw.trim();
  if (text === '') return REFUSED;
  if (text.includes('-')) return REFUSED;
  if (NON_GROUPING_DOT.test(text)) return REFUSED;
  if (fractionDigitCount(text) > AMOUNT_MAX_FRACTION_DIGITS) return REFUSED;
  const amount = parseTrMoney(text);
  if (amount === null) return REFUSED;
  if (amount.gt(COST_AMOUNT_GROSS_MAX)) return REFUSED;
  return { ok: true, amountGross: amount.toFixed(AMOUNT_MAX_FRACTION_DIGITS) };
}

/**
 * Whether two amount strings name the same amount ("150" and "150.00" do). Amounts from
 * different sources differ in format, so they are never compared as strings. Both must be
 * decimal strings (an API amount or a `readAmountDraft` result); anything else throws.
 */
export function sameAmount(a: string, b: string): boolean {
  return new Decimal(a).eq(b);
}

/**
 * The VAT rates a quick-cost VAT select offers: the standard rates, plus `current` when it is
 * a stored rate outside them (so a select never renders empty), in ascending order.
 */
export function quickVatRateOptions(current: number | null): number[] {
  const options: number[] = [...VAT_RATE_OPTIONS];
  if (current === null || options.includes(current)) return options;
  return [...options, current].sort((left, right) => left - right);
}

/**
 * The variant ids a quick-cost write targets: lower-cased and deduped, and whether they are
 * more than one write accepts. The server applies its maximum before it dedupes, so the web
 * dedupes first and counts what it sends.
 */
export function quickCostTargetIds(variantIds: readonly string[]): {
  ids: string[];
  overLimit: boolean;
} {
  const ids = [...new Set(variantIds.map((id) => id.toLowerCase()))];
  return { ids, overLimit: ids.length > COST_WRITE_MAX_VARIANT_IDS };
}
