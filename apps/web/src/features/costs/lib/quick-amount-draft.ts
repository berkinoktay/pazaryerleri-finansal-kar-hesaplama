import Decimal from 'decimal.js';

import { COST_AMOUNT_GROSS_MAX, COST_WRITE_MAX_VARIANT_IDS } from '@pazarsync/utils';

import { parseTrMoney } from '@/components/patterns/money-input';

import { AMOUNT_MAX_FRACTION_DIGITS, VAT_RATE_OPTIONS } from '../validation/cost-profile.schema';

/** What a quick amount field holds: the amount to send, or a refusal. */
export type AmountDraft = { ok: true; amountGross: string } | { ok: false };

const REFUSED: AmountDraft = { ok: false };

/**
 * The only characters an amount text may hold: digits and dots, then at most one decimal
 * comma followed by digits only. It refuses any sign ('+' or '-'), letters, inner spaces, a
 * second comma and a dot after the comma.
 */
const AMOUNT_TEXT = /^[0-9.]*(?:,[0-9]*)?$/;

/**
 * A well-formed Turkish thousands grouping: one to three leading digits (not starting with 0),
 * then groups of a dot and exactly three digits. It matches "1.250" and "12.500"; it does not
 * match "12.50" (a decimal point typed the English way, which the tr-TR parser would read as
 * 1250), "1.2", ".500", "0.500", "1250.000", "1.2345" or "1.25.000".
 */
const GROUPED_INTEGER = /^[1-9][0-9]{0,2}(?:\.[0-9]{3})+$/;

const DECIMAL_COMMA = ',';

const GROUPING_DOT = '.';

/**
 * Reads the text of a quick amount input into the amount to send. It parses the text itself
 * rather than trusting the value `MoneyInput` reported: `nonNegative` flips a negative before
 * reporting it, and a seeded input that was never typed into reports nothing.
 *
 * Refused (never rounded or corrected): empty text, any character other than digits, dots and
 * one decimal comma (so any '-' or '+'), a dot anywhere but in a well-formed thousands
 * grouping of the integer part, more than `AMOUNT_MAX_FRACTION_DIGITS` digits after the comma,
 * text that does not parse, and an amount above `COST_AMOUNT_GROSS_MAX`. "0" is a valid
 * amount. An accepted amount comes back as a two-decimal string ("12,5" is "12.50").
 */
export function readAmountDraft(raw: string): AmountDraft {
  const text = raw.trim();
  if (text === '') return REFUSED;
  if (!AMOUNT_TEXT.test(text)) return REFUSED;
  const commaIndex = text.indexOf(DECIMAL_COMMA);
  const integerPart = commaIndex === -1 ? text : text.slice(0, commaIndex);
  const fractionPart = commaIndex === -1 ? '' : text.slice(commaIndex + 1);
  if (integerPart.includes(GROUPING_DOT) && !GROUPED_INTEGER.test(integerPart)) return REFUSED;
  if (fractionPart.length > AMOUNT_MAX_FRACTION_DIGITS) return REFUSED;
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

type StandardVatRate = (typeof VAT_RATE_OPTIONS)[number];

/** The `costs.vatRates` label key of each standard rate. */
const VAT_RATE_LABEL_KEY = {
  0: '0',
  1: '1',
  8: '8',
  10: '10',
  18: '18',
  20: '20',
} as const satisfies Record<StandardVatRate, string>;

/** A key under `costs.vatRates`. */
export type VatRateLabelKey = (typeof VAT_RATE_LABEL_KEY)[StandardVatRate];

/**
 * The label of a VAT option in a quick-cost VAT select: a standard rate uses its own
 * `costs.vatRates` label, and a stored rate outside that list uses
 * `products.costCell.popover.vatOption`. Takes the two translators of those namespaces.
 */
export function quickVatRateLabel(
  rate: number,
  tVatRates: (key: VatRateLabelKey) => string,
  tPopover: (key: 'vatOption', values: { rate: number }) => string,
): string {
  const standard = VAT_RATE_OPTIONS.find((option) => option === rate);
  return standard === undefined
    ? tPopover('vatOption', { rate })
    : tVatRates(VAT_RATE_LABEL_KEY[standard]);
}

/**
 * The VAT select value of a many-target quick-cost form (parent row, bulk) that sends no
 * rate: every target keeps its own default.
 */
export const EACH_OWN_VAT = 'each-own';

/** What a quick-cost VAT select holds: the rate to send (none for each one's own), or a refusal. */
export type VatChoice = { ok: true; vatRate: number | undefined } | { ok: false };

/**
 * Maps a VAT select value back to a rate by looking it up in the offered options:
 * `EACH_OWN_VAT` sends no rate, an offered rate is that rate, anything else is refused.
 */
export function readVatChoice(value: string, options: readonly number[]): VatChoice {
  if (value === EACH_OWN_VAT) return { ok: true, vatRate: undefined };
  const vatRate = options.find((rate) => String(rate) === value);
  return vatRate === undefined ? { ok: false } : { ok: true, vatRate };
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
