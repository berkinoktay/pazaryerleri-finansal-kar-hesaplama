import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import {
  advantageTariffKeys,
  commissionTariffKeys,
  discountListKeys,
  flashProductKeys,
  marketplaceCampaignKeys,
  plusCommissionTariffKeys,
} from '@/features/campaigns/query-keys';
import { liveKeys } from '@/features/live-performance/query-keys';
import { LIVE_RECOMPUTE_SETTLE_MS } from '@/lib/live-performance-refresh';
import { orderKeys } from '@/features/orders/query-keys';
import { productPricingKeys } from '@/features/product-pricing/query-keys';
import { productKeys } from '@/features/products/query-keys';
import {
  invalidateOrderProfitQueries,
  invalidateShippingDependentQueries,
  ORDER_PROFIT_QUERY_ROOTS,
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

const ORDER_PROFIT_FEATURE_ROOTS = [orderKeys.all, liveKeys.all];

describe('SHIPPING_DEPENDENT_QUERY_ROOTS', () => {
  it("matches each shipping-dependent feature's key root, one entry per feature", () => {
    expect([...SHIPPING_DEPENDENT_QUERY_ROOTS]).toEqual(FEATURE_ROOTS);
  });
});

describe('ORDER_PROFIT_QUERY_ROOTS', () => {
  it('matches the orders and live performance key roots, one entry per feature', () => {
    expect(ORDER_PROFIT_QUERY_ROOTS).toEqual(ORDER_PROFIT_FEATURE_ROOTS);
  });
});

describe('invalidateShippingDependentQueries', () => {
  it('invalidates a query under every root and leaves other queries alone', () => {
    const client = new QueryClient();
    for (const root of FEATURE_ROOTS) client.setQueryData([...root, 'list'], []);
    for (const root of ORDER_PROFIT_FEATURE_ROOTS) client.setQueryData([...root, 'list'], []);

    invalidateShippingDependentQueries(client);

    for (const root of FEATURE_ROOTS) {
      expect(client.getQueryState([...root, 'list'])?.isInvalidated).toBe(true);
    }
    // The store's shipping config decides only the screens without an order.
    for (const root of ORDER_PROFIT_FEATURE_ROOTS) {
      expect(client.getQueryState([...root, 'list'])?.isInvalidated, root[0]).toBe(false);
    }
  });
});

describe('invalidateOrderProfitQueries', () => {
  it('invalidates a query under every order profit root and leaves the price roots alone', () => {
    const client = new QueryClient();
    for (const root of FEATURE_ROOTS) client.setQueryData([...root, 'list'], []);
    for (const root of ORDER_PROFIT_FEATURE_ROOTS) client.setQueryData([...root, 'list'], []);

    invalidateOrderProfitQueries(client);

    for (const root of ORDER_PROFIT_FEATURE_ROOTS) {
      expect(client.getQueryState([...root, 'list'])?.isInvalidated, root[0]).toBe(true);
    }
    for (const root of FEATURE_ROOTS) {
      expect(client.getQueryState([...root, 'list'])?.isInvalidated, root[0]).toBe(false);
    }
  });

  it('invalidates the order profit roots again once the worker has recomputed', () => {
    vi.useFakeTimers();
    try {
      const client = new QueryClient();
      for (const root of ORDER_PROFIT_FEATURE_ROOTS) client.setQueryData([...root, 'list'], []);

      invalidateOrderProfitQueries(client);
      // Fresh data arrives before the worker tick: the queries are valid again.
      for (const root of ORDER_PROFIT_FEATURE_ROOTS) client.setQueryData([...root, 'list'], []);
      vi.advanceTimersByTime(LIVE_RECOMPUTE_SETTLE_MS - 1);
      for (const root of ORDER_PROFIT_FEATURE_ROOTS) {
        expect(client.getQueryState([...root, 'list'])?.isInvalidated, root[0]).toBe(false);
      }

      vi.advanceTimersByTime(1);
      for (const root of ORDER_PROFIT_FEATURE_ROOTS) {
        expect(client.getQueryState([...root, 'list'])?.isInvalidated, root[0]).toBe(true);
      }
    } finally {
      vi.useRealTimers();
    }
  });
});
