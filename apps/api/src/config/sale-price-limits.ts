/**
 * The ceiling of the numeric(12,2) sale price columns (`product_variants.sale_price` and
 * `list_price`, `price_change_logs`): a higher price would overflow them on save (a 500).
 * The price write refuses a higher price (SALE_PRICE_TOO_LARGE) and the pricing quote
 * never offers one. A decimal string: read it with decimal.js.
 */
export const SALE_PRICE_GROSS_MAX = '9999999999.99';
