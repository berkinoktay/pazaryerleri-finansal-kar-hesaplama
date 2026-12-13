import { describe, expect, it } from 'vitest';

import {
  QUICK_ACCESS_ITEMS,
  type QuickAccessKey,
} from '@/features/dashboard/lib/quick-access-items';
import { ordersFiltersParsers } from '@/features/orders/lib/orders-filter-parsers';
import { productsFiltersParsers } from '@/features/products/lib/products-filter-parsers';
import { returnsFiltersParsers } from '@/features/returns/lib/returns-filter-parsers';

// A quick-access card is only useful if the page it opens applies the filter. Each target
// page reads its URL filters through its own nuqs parser, and a value the parser rejects
// parses to null, so the page silently shows the unfiltered list.

interface CardTarget {
  pathname: string;
  param: string;
  parse: (value: string) => string | null;
  expected: string;
}

const CARD_TARGETS: Record<QuickAccessKey, CardTarget> = {
  pendingOrders: {
    pathname: '/orders',
    param: 'status',
    parse: (value) => ordersFiltersParsers.status.parse(value),
    expected: 'PENDING',
  },
  noCostProducts: {
    pathname: '/products',
    param: 'overrideMissing',
    parse: (value) => productsFiltersParsers.overrideMissing.parse(value),
    expected: 'cost',
  },
  returnReviews: {
    pathname: '/returns',
    param: 'status',
    parse: (value) => returnsFiltersParsers.status.parse(value),
    expected: 'open',
  },
};

describe('QUICK_ACCESS_ITEMS', () => {
  it('every card links to a page whose own parser accepts the filter value', () => {
    for (const item of QUICK_ACCESS_ITEMS) {
      const target = CARD_TARGETS[item.key];
      const url = new URL(item.href, 'http://x');
      expect(url.pathname, item.key).toBe(target.pathname);
      expect([...url.searchParams.keys()], item.key).toEqual([target.param]);
      expect(target.parse(url.searchParams.get(target.param) ?? ''), item.key).toBe(
        target.expected,
      );
    }
  });

  it('the cards cover every quick-access key once', () => {
    expect(QUICK_ACCESS_ITEMS.map((item) => item.key)).toEqual([
      'pendingOrders',
      'noCostProducts',
      'returnReviews',
    ]);
  });
});
