import type { components } from '@pazarsync/api-client';

import { SHIPPING_SETTINGS_HREF } from '@/lib/shipping-settings-links';

/** One reason the order's profit is not computable, as the API reports it. */
export type ProfitBlocker = components['schemas']['ProfitBlocker'];

// SHIPPING_ESTIMATE_UNAVAILABLE details that carry their own sentence. Any other
// detail (and a missing one) reads the generic shipping sentence.
const SHIPPING_DETAIL_KEYS = {
  NO_TARIFF_VERSION: 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.NO_TARIFF_VERSION',
  DESI_OVERFLOW: 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.DESI_OVERFLOW',
  UNKNOWN_DESI: 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.UNKNOWN_DESI',
  NO_CARRIER: 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.NO_CARRIER',
  OWN_CONTRACT_EMPTY: 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.OWN_CONTRACT_EMPTY',
} as const;

type ShippingDetail = keyof typeof SHIPPING_DETAIL_KEYS;

/** The engine prefixes a return-leg shipping detail with this (`RETURN_UNKNOWN_DESI`, ...). */
const RETURN_DETAIL_PREFIX = 'RETURN_';

// Return-leg details that carry their own sentence, so they are matched before the
// generic return prefix: the carrier, or the missing own tariff price, is why the
// return shipping could not be estimated.
const RETURN_DETAIL_KEYS = {
  RETURN_CARRIER_NOT_RECOGNIZED:
    'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.RETURN_CARRIER_NOT_RECOGNIZED',
  RETURN_OWN_CONTRACT_EMPTY: 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.RETURN_OWN_CONTRACT_EMPTY',
} as const;

type ReturnDetail = keyof typeof RETURN_DETAIL_KEYS;

/** The REFERENCE_DATA_MISSING detail for a missing micro-export return tier. */
const EXPORT_RETURN_TIER_DETAIL = 'EXPORT_RETURN_TIER';

/** A key under the `profitBlockers` message namespace. */
export type ProfitBlockerReasonKey =
  | 'reasons.CARRIER_NOT_RECOGNIZED'
  | (typeof SHIPPING_DETAIL_KEYS)[ShippingDetail]
  | (typeof RETURN_DETAIL_KEYS)[ReturnDetail]
  | 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.RETURN'
  | 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.other'
  | 'reasons.REFERENCE_DATA_MISSING.EXPORT_RETURN_TIER'
  | 'reasons.REFERENCE_DATA_MISSING.other'
  | 'reasons.MISSING_COMMISSION_RATE'
  | 'reasons.MISSING_COST';

/** A link to the screen where the seller removes the blocker; the label is a key under `profitBlockers`. */
export interface ProfitBlockerAction {
  href: string;
  labelKey: 'ownTariffCta';
}

/** The shipping settings, where the seller enters the own shipping tariff. */
const OWN_TARIFF_ACTION: ProfitBlockerAction = {
  href: SHIPPING_SETTINGS_HREF,
  labelKey: 'ownTariffCta',
};

// The shipping details the seller fixes by entering the own shipping tariff (a
// seller-agreement order is priced from it): the outbound and the return leg.
const OWN_TARIFF_DETAILS: ReadonlySet<string> = new Set<ShippingDetail | ReturnDetail>([
  'OWN_CONTRACT_EMPTY',
  'RETURN_OWN_CONTRACT_EMPTY',
]);

/**
 * The next-intl key (under `profitBlockers`) and its values for one blocker, and the
 * link that fixes it when the seller can fix it on another screen.
 */
export interface ProfitBlockerMessage {
  key: ProfitBlockerReasonKey;
  values?: { providerName: string };
  action?: ProfitBlockerAction;
}

function isShippingDetail(detail: string): detail is ShippingDetail {
  return Object.keys(SHIPPING_DETAIL_KEYS).includes(detail);
}

function isReturnDetail(detail: string): detail is ReturnDetail {
  return Object.keys(RETURN_DETAIL_KEYS).includes(detail);
}

function shippingReasonKey(detail: string | null): ProfitBlockerReasonKey {
  if (detail === null) return 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.other';
  if (isReturnDetail(detail)) return RETURN_DETAIL_KEYS[detail];
  if (detail.startsWith(RETURN_DETAIL_PREFIX))
    return 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.RETURN';
  if (isShippingDetail(detail)) return SHIPPING_DETAIL_KEYS[detail];
  return 'reasons.SHIPPING_ESTIMATE_UNAVAILABLE.other';
}

function shippingMessage(detail: string | null): ProfitBlockerMessage {
  const key = shippingReasonKey(detail);
  if (detail !== null && OWN_TARIFF_DETAILS.has(detail)) return { key, action: OWN_TARIFF_ACTION };
  return { key };
}

/**
 * Picks the sentence for one profit blocker. The API decides which issues block;
 * this only maps the blocker's code and detail to a message key. The carrier name
 * comes from the detail, or `unknownCarrierLabel` when the marketplace sent none.
 * The two own tariff details also carry a link to the shipping settings.
 *
 * Returns null for a code that has no reason sentence: the non-blocking codes (the
 * API never lists them as blockers) and, at runtime, a code newer than this build.
 * A new code is a compile error here until it is handled.
 */
export function profitBlockerMessage(
  blocker: ProfitBlocker,
  unknownCarrierLabel: string,
): ProfitBlockerMessage | null {
  const { code, detail } = blocker;
  switch (code) {
    case 'CARRIER_NOT_RECOGNIZED': {
      const providerName = detail === null || detail.trim() === '' ? unknownCarrierLabel : detail;
      return { key: 'reasons.CARRIER_NOT_RECOGNIZED', values: { providerName } };
    }
    case 'SHIPPING_ESTIMATE_UNAVAILABLE':
      return shippingMessage(detail);
    case 'REFERENCE_DATA_MISSING':
      return {
        key:
          detail === EXPORT_RETURN_TIER_DETAIL
            ? 'reasons.REFERENCE_DATA_MISSING.EXPORT_RETURN_TIER'
            : 'reasons.REFERENCE_DATA_MISSING.other',
      };
    case 'MISSING_COMMISSION_RATE':
      return { key: 'reasons.MISSING_COMMISSION_RATE' };
    case 'MISSING_COST':
      return { key: 'reasons.MISSING_COST' };
    case 'UNMAPPED_MARKETPLACE_RECORD':
    case 'AMBIGUOUS_RECORD_MATCH':
      return null;
    default: {
      // A code newer than this build must not crash the page: no sentence, no throw.
      const _exhaustive: never = code;
      void _exhaustive;
      return null;
    }
  }
}
