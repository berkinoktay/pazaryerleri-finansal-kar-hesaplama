import type { ProductWithVariants } from '../api/list-products.api';
import type { MissingShippingCounts } from '../components/missing-shipping-banner';

/**
 * Sum the visible page's non-OK shipping estimate statuses into the
 * buckets the banner renders.
 *
 * Bucket policy:
 *   - NO_DESI            → noDesi
 *   - NO_CARRIER         → noCarrier (a store setting: no default carrier)
 *   - OWN_CONTRACT_EMPTY → ownTariffMissing (per variant: the store's current
 *                          own tariff has no row for this variant's desi tier;
 *                          the table may be partly filled, so other variants
 *                          of the same store can be OK)
 *   - DESI_OVERFLOW      → overflow
 *
 * Counts variants directly (not parent rows) — a multi-variant product
 * with mixed statuses contributes to multiple buckets, mirroring the
 * per-variant cell rendering.
 */
export function aggregateMissingShipping(products: ProductWithVariants[]): MissingShippingCounts {
  const counts: MissingShippingCounts = {
    total: 0,
    noDesi: 0,
    noCarrier: 0,
    ownTariffMissing: 0,
    overflow: 0,
  };
  for (const product of products) {
    for (const variant of product.variants) {
      const status = variant.shippingEstimateStatus;
      if (status === 'OK') continue;
      counts.total += 1;
      if (status === 'NO_DESI') {
        counts.noDesi += 1;
      } else if (status === 'NO_CARRIER') {
        counts.noCarrier += 1;
      } else if (status === 'OWN_CONTRACT_EMPTY') {
        counts.ownTariffMissing += 1;
      } else if (status === 'DESI_OVERFLOW') {
        counts.overflow += 1;
      }
    }
  }
  return counts;
}
