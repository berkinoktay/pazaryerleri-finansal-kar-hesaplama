import Decimal from 'decimal.js';

import { COST_AMOUNT_GROSS_MAX, COST_WRITE_MAX_VARIANT_IDS } from '@pazarsync/utils';

import { parseTrMoney } from '@/components/patterns/money-input';

import type { QuickAmount } from '../types/cost-profile.types';

import { AMOUNT_MAX_FRACTION_DIGITS, VAT_RATE_OPTIONS } from './cost-amount-constants';

/**
 * Why an amount text is refused:
 * - `empty`: nothing but spaces.
 * - `invalid`: not an amount (letters, a misplaced dot or sign, too many fraction digits).
 * - `negative`: a minus sign before an otherwise valid amount ("-0" included).
 * - `tooLarge`: above `COST_AMOUNT_GROSS_MAX`, the ceiling of the amount columns.
 */
export type AmountRefusal = 'empty' | 'invalid' | 'negative' | 'tooLarge';

/** What a quick amount field holds: the amount to send, or why it is refused. */
export type AmountDraft = { ok: true; amountGross: string } | { ok: false; reason: AmountRefusal };

/** The inline message of each refusal in a quick amount field: only a too-large amount has its own. */
const QUICK_AMOUNT_REFUSAL_MESSAGE = {
  empty: 'invalid',
  invalid: 'invalid',
  negative: 'invalid',
  tooLarge: 'tooLarge',
} as const satisfies Record<AmountRefusal, 'invalid' | 'tooLarge'>;

/**
 * A too-large amount (a pasted barcode, say) shows `costs.quickCost.errors.AMOUNT_TOO_LARGE`, the
 * text of the server's refusal and of the profile form; every other refusal shows
 * `products.costCell.popover.amountInvalid`.
 */
export function quickAmountRefusalMessage(
  reason: AmountRefusal,
  tPopover: (key: 'amountInvalid') => string,
  tQuickCostErrors: (key: 'AMOUNT_TOO_LARGE') => string,
): string {
  return QUICK_AMOUNT_REFUSAL_MESSAGE[reason] === 'tooLarge'
    ? tQuickCostErrors('AMOUNT_TOO_LARGE')
    : tPopover('amountInvalid');
}

function refused(reason: AmountRefusal): AmountDraft {
  return { ok: false, reason };
}

/**
 * The only characters an amount text may hold once a dot decimal is rewritten: digits and
 * dots, then at most one decimal comma followed by digits only. It refuses any sign ('+' or
 * '-'), letters, inner spaces, a second comma and a dot after the comma.
 */
const AMOUNT_TEXT = /^[0-9.]*(?:,[0-9]*)?$/;

/**
 * A dot followed by one or two digits, and nothing else but leading digits: the dot is the
 * decimal separator ("12.50", "12.5", ".5"). Three digits after a dot do not match: "1.250"
 * stays a thousands group.
 */
const DOT_DECIMAL = /^[0-9]*\.[0-9]{1,2}$/;

/**
 * A well-formed Turkish thousands grouping: one to three leading digits (not starting with 0),
 * then groups of a dot and exactly three digits. It matches "1.250", "12.500" and "12.505"; it
 * does not match ".500", "0.500", "1250.000", "1.2345", "1.25.000" or "1.250.50".
 */
const GROUPED_INTEGER = /^[1-9][0-9]{0,2}(?:\.[0-9]{3})+$/;

const DECIMAL_COMMA = ',';

const GROUPING_DOT = '.';

const MINUS_SIGN = '-';

/**
 * Reads an amount text that carries no sign. A dot followed by one or two digits is rewritten
 * to the decimal comma first; every other dot must sit in a well-formed thousands grouping of
 * the integer part.
 */
function readUnsignedAmount(text: string): AmountDraft {
  const normalized = DOT_DECIMAL.test(text) ? text.replace(GROUPING_DOT, DECIMAL_COMMA) : text;
  if (!AMOUNT_TEXT.test(normalized)) return refused('invalid');
  const commaIndex = normalized.indexOf(DECIMAL_COMMA);
  const integerPart = commaIndex === -1 ? normalized : normalized.slice(0, commaIndex);
  const fractionPart = commaIndex === -1 ? '' : normalized.slice(commaIndex + 1);
  if (integerPart.includes(GROUPING_DOT) && !GROUPED_INTEGER.test(integerPart)) {
    return refused('invalid');
  }
  if (fractionPart.length > AMOUNT_MAX_FRACTION_DIGITS) return refused('invalid');
  const amount = parseTrMoney(normalized);
  if (amount === null) return refused('invalid');
  if (amount.gt(COST_AMOUNT_GROSS_MAX)) return refused('tooLarge');
  return { ok: true, amountGross: amount.toFixed(AMOUNT_MAX_FRACTION_DIGITS) };
}

/**
 * Reads the text of an amount input into the amount to send. It parses the text itself rather
 * than trusting the value `MoneyInput` reported: `nonNegative` flips a negative before
 * reporting it, and a seeded input that was never typed into reports nothing.
 *
 * Accepted: the Turkish notation ("12,50", "1.250", "1.250,50") and a dot followed by one or
 * two digits as the decimal separator ("12.50", "12.5", ".5"). Three digits after a dot stay a
 * thousands group, so "1.250" is 1250 and "12.505" is 12505. "0" is a valid amount. An accepted
 * amount comes back as a two-decimal string with a dot ("12,5" and "12.5" are "12.50"), and
 * reading that output again gives the same string.
 *
 * Refused, never rounded or corrected, with the reason:
 * - `empty`: empty text or only spaces.
 * - `invalid`: any character other than digits, dots and one decimal comma (so '+'), a dot
 *   anywhere but in the decimal or a well-formed thousands grouping ("1.250.50", "1.25.0",
 *   "12."), a dot after a comma ("1,250.50"), more than `AMOUNT_MAX_FRACTION_DIGITS` digits
 *   after the decimal separator ("12,505", "1.2345"), and text that does not parse. A minus
 *   sign before text that is not an amount ("--5", "-", "-abc") is `invalid` too.
 * - `negative`: a minus sign before an amount that would otherwise be accepted.
 * - `tooLarge`: an amount above `COST_AMOUNT_GROSS_MAX` (a pasted barcode, say).
 */
export function readAmountDraft(raw: string): AmountDraft {
  const text = raw.trim();
  if (text === '') return refused('empty');
  if (!text.startsWith(MINUS_SIGN)) return readUnsignedAmount(text);
  const magnitude = readUnsignedAmount(text.slice(MINUS_SIGN.length));
  return refused(magnitude.ok ? 'negative' : 'invalid');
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
 * Whether a quick-cost write of `amountGross` (and `vatRate`, when sent) leaves `saved` as it
 * is. False without a saved quick amount. An omitted rate keeps the saved one: the server's
 * default for a variant with an own profile is that profile's rate.
 *
 * Only the quick amount is compared, never the other attached profiles. A variant with a quick
 * amount has no shared purchase (COGS) profile: attaching one deletes the quick amount, and the
 * database refuses the pair (guard_cost_link_purchase_source). So a skipped write never hides
 * the purchase-profile conflict, and extra expenses next to the quick amount do not matter.
 */
export function quickAmountUnchanged(
  saved: Pick<QuickAmount, 'amountGross' | 'vatRate'> | null,
  amountGross: string,
  vatRate?: number,
): boolean {
  if (saved === null) return false;
  if (vatRate !== undefined && vatRate !== saved.vatRate) return false;
  return sameAmount(amountGross, saved.amountGross);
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
