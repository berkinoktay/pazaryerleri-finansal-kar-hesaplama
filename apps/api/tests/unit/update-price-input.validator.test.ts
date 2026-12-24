import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { UpdatePriceInputSchema } from '@/validators/product-pricing.validator';

/** The issue messages (wire codes) of one sale price; empty when it is accepted. */
function issuesOf(salePrice: string): string[] {
  const result = UpdatePriceInputSchema.safeParse({ variantId: randomUUID(), salePrice });
  return result.success ? [] : result.error.issues.map((issue) => issue.message);
}

describe('UpdatePriceInputSchema salePrice', () => {
  it.each(['0.01', '1499.90', '9999999999.99'])('accepts %s', (salePrice) => {
    expect(issuesOf(salePrice)).toEqual([]);
  });

  it.each(['10000000000', '10000000000.00', '86990000000000'])(
    'refuses %s: the numeric(12,2) price columns cannot hold it',
    (salePrice) => {
      expect(issuesOf(salePrice)).toEqual(['SALE_PRICE_TOO_LARGE']);
    },
  );

  it.each(['0', '0.00'])('refuses the zero price %s', (salePrice) => {
    expect(issuesOf(salePrice)).toEqual(['INVALID_SALE_PRICE']);
  });

  it.each(['', 'abc', '-5', '1.999', '1e12'])('reports only the format of %j', (salePrice) => {
    expect(issuesOf(salePrice)).toEqual(['INVALID_MONEY_FORMAT']);
  });
});
