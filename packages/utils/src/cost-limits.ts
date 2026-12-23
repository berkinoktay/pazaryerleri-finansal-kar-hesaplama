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
 *
 * COST_PROFILE_NOTE_MAX_LENGTH is the most characters a cost profile's note holds: the
 * API refuses a longer note (NOTE_TOO_LONG) and the profile form refuses it before it
 * sends anything.
 *
 * COST_PROFILE_NAME_MAX_LENGTH is the most characters a cost profile's name holds,
 * measured trimmed: the API refuses a longer name (NAME_TOO_LONG) and the profile form
 * refuses it before it sends anything.
 *
 * COST_VAT_RATE_MAX is the highest VAT rate (percent) a cost may carry; the API refuses
 * more (VAT_RATE_TOO_LARGE).
 *
 * MAX_COST_LINK_QUANTITY is the highest quantity a product variant links a purchase cost
 * profile with (the lowest is 1): the API refuses more (INVALID_QUANTITY).
 */
export const COST_AMOUNT_GROSS_MAX = '9999999999.99';
export const COST_WRITE_MAX_VARIANT_IDS = 500;
export const COST_PROFILE_NOTE_MAX_LENGTH = 500;
export const COST_PROFILE_NAME_MAX_LENGTH = 120;
export const COST_VAT_RATE_MAX = 100;
export const MAX_COST_LINK_QUANTITY = 9999;
