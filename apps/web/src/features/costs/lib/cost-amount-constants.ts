/**
 * The most digits an amount may carry after the decimal separator: the API takes an amount
 * with at most two fraction digits, and a third digit is refused, never rounded.
 */
export const AMOUNT_MAX_FRACTION_DIGITS = 2;

/**
 * The standard VAT rates (percent) a cost may carry, in ascending order. The cost profile
 * form offers exactly these; a quick-cost VAT select adds a stored rate outside them.
 */
export const VAT_RATE_OPTIONS = [0, 1, 8, 10, 18, 20] as const;
