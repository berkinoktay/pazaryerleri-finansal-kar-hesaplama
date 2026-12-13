/**
 * The most digits an amount may carry after the decimal separator: the API takes an amount
 * with at most two fraction digits, and a third digit is refused, never rounded.
 */
export const AMOUNT_MAX_FRACTION_DIGITS = 2;

/**
 * The current Turkish VAT rates (percent), in ascending order: since 10 July 2023 the
 * former 8 became 10 and the former 18 became 20. A new profile offers exactly these; a
 * select that edits a stored rate outside them (an older 8 or 18) also offers that rate.
 */
export const VAT_RATE_OPTIONS = [0, 1, 10, 20] as const;
