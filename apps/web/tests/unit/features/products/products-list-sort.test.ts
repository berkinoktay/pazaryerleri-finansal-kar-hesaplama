import { describe, expect, it } from 'vitest';

import {
  DEFAULT_PRODUCT_LIST_SORT,
  isProductListSortExtended,
  PRODUCT_LIST_SORTS_EXTENDED,
} from '@/features/products/lib/products-filter-parsers';

// The products table turns a header click into a list sort through this guard: a value the
// list does not accept must fall back to the default instead of reaching the URL.

describe('isProductListSortExtended', () => {
  it.each(PRODUCT_LIST_SORTS_EXTENDED)('accepts %s', (sort) => {
    expect(isProductListSortExtended(sort)).toBe(true);
  });

  it.each(['cost', '-desi', '', '--title', 'Title', 'platformCreatedAt '])('rejects %j', (sort) => {
    expect(isProductListSortExtended(sort)).toBe(false);
  });

  it('accepts the default sort', () => {
    expect(isProductListSortExtended(DEFAULT_PRODUCT_LIST_SORT)).toBe(true);
  });
});
