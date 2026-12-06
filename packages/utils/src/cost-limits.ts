/**
 * Bounds of a seller cost write, shared by the API validators and the web quick-cost
 * inputs so both read one rule and cannot drift apart.
 *
 * COST_AMOUNT_GROSS_MAX is the ceiling of the Decimal(12,2) amount columns
 * (cost_profiles.amount_gross and its versions): a larger amount would overflow the
 * column on save. It is a decimal string: read it with decimal.js.
 *
 * COST_WRITE_MAX_VARIANT_IDS is the most variant ids one cost write (attach, detach,
 * replace, quick-cost set or clear) and its today-order impact preview accept.
 */
export const COST_AMOUNT_GROSS_MAX = '9999999999.99';
export const COST_WRITE_MAX_VARIANT_IDS = 500;
