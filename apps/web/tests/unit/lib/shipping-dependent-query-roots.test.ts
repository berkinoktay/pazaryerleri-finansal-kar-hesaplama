import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';

import {
  advantageTariffKeys,
  commissionTariffKeys,
  discountListKeys,
  flashProductKeys,
  marketplaceCampaignKeys,
  plusCommissionTariffKeys,
} from '@/features/campaigns/query-keys';
import { productPricingKeys } from '@/features/product-pricing/query-keys';
import { productKeys } from '@/features/products/query-keys';
import {
  invalidateShippingDependentQueries,
  SHIPPING_DEPENDENT_QUERY_ROOTS,
} from '@/lib/shipping-dependent-query-roots';

// The owning features' roots, read from their key factories, so a renamed root fails here.
const FEATURE_ROOTS = [
  productKeys.all,
  productPricingKeys.all,
  marketplaceCampaignKeys.all,
  flashProductKeys.all,
  discountListKeys.all,
  advantageTariffKeys.all,
  commissionTariffKeys.all,
  plusCommissionTariffKeys.all,
];

describe('SHIPPING_DEPENDENT_QUERY_ROOTS', () => {
  it("matches each shipping-dependent feature's key root, one entry per feature", () => {
    expect([...SHIPPING_DEPENDENT_QUERY_ROOTS]).toEqual(FEATURE_ROOTS);
  });
});

describe('invalidateShippingDependentQueries', () => {
  it('invalidates a query under every root and leaves other queries alone', () => {
    const client = new QueryClient();
    for (const root of FEATURE_ROOTS) client.setQueryData([...root, 'list'], []);
    client.setQueryData(['orders', 'list'], []);

    invalidateShippingDependentQueries(client);

    for (const root of FEATURE_ROOTS) {
      expect(client.getQueryState([...root, 'list'])?.isInvalidated).toBe(true);
    }
    expect(client.getQueryState(['orders', 'list'])?.isInvalidated).toBe(false);
  });
});
