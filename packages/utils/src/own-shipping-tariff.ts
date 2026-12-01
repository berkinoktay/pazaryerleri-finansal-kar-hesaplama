/**
 * How many row issues an own shipping tariff upload reports at most, in row order.
 *
 * One number for both sides: the API stops collecting issues at this count, and the web
 * upload dialog tells the seller that more may follow when it receives this many.
 */
export const OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS = 20;
