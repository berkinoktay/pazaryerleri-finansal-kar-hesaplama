/**
 * Closed set of translation keys under `dashboard.quickAccess.*` (next-intl checks message
 * keys at compile time, so this must be a literal union).
 */
export type QuickAccessKey = 'pendingOrders' | 'noCostProducts' | 'returnReviews';

export interface QuickAccessItem {
  /** Localization key suffix under `dashboard.quickAccess.*`. */
  key: QuickAccessKey;
  /** Internal link target; `Link` adds the locale prefix. */
  href: string;
}

/**
 * The home page's quick-access cards: plain links, no counts. Real counts arrive with a
 * dashboard data source. Each href names the target page's own URL filter. They are written
 * as strings because `features/dashboard` may not import another feature's parsers; a unit
 * test checks each value against the target page's parser.
 */
export const QUICK_ACCESS_ITEMS: readonly QuickAccessItem[] = [
  { key: 'pendingOrders', href: '/orders?status=PENDING' },
  { key: 'noCostProducts', href: '/products?overrideMissing=cost' },
  { key: 'returnReviews', href: '/returns?status=open' },
];
