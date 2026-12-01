// Bounds of the seller's own shipping tariff file (A project PR-6a). The table maps
// a desi tier (CEIL of the parcel desi) to a VAT-excluded price; these limits shape
// the downloaded template and what an upload may contain. They are independent of the
// Trendyol tariff tables, so they hold for any marketplace and for a database without
// reference data.

/** The smallest desi tier a row may carry (a seller desi is at least 1). */
export const OWN_SHIPPING_TARIFF_MIN_DESI = 1;

/**
 * The template lists every desi tier from the minimum up to this one, so the seller
 * fills prices in place. 500 covers Trendyol's desi tariff range (spec §9: the
 * template covers the Trendyol tariff's desi range).
 */
export const OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI = 500;

/**
 * The largest desi tier an upload may carry. Above the template range on purpose:
 * alternative delivery (Trendyol's ADEL) is mostly used for bulky goods, which a
 * seller's own carrier may price past 500 desi.
 */
export const OWN_SHIPPING_TARIFF_MAX_DESI = 1000;

/**
 * An upload with more invalid rows reports only this many, in row order. Defined in
 * `@pazarsync/utils` (the web upload dialog reads the same number); re-exported here so the
 * tariff's bounds stay importable from one config module.
 */
export { OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS } from '@pazarsync/utils';
