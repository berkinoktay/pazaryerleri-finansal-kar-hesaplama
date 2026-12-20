import { describe, expect, it } from 'vitest';

import { ProductVariantStatus } from '@pazarsync/db/enums';

import { isOnSaleVariant, ON_SALE_VARIANT_WHERE } from '../listing-scope';

const DELISTED_AT_VALUES: readonly (Date | null)[] = [null, new Date()];

const VARIANT_STATES = Object.values(ProductVariantStatus).flatMap((status) =>
  DELISTED_AT_VALUES.map((delistedAt) => ({ status, delistedAt })),
);

/**
 * Evaluates a where object made only of scalar equalities against a loaded row, the way
 * Postgres would for `field = value` / `field IS NULL`. A filter object (`{ not: ... }`,
 * `{ in: [...] }`) is refused so the comparison below can never pass by accident.
 */
function matchesEqualityWhere(
  where: Readonly<Record<string, unknown>>,
  row: Readonly<Record<string, unknown>>,
): boolean {
  return Object.entries(where).every(([field, expected]) => {
    if (expected !== null && typeof expected === 'object') {
      throw new Error(`matchesEqualityWhere supports scalar equalities only (field ${field})`);
    }
    return row[field] === expected;
  });
}

describe('isOnSaleVariant', () => {
  it.each(VARIANT_STATES)(
    'is true only for an ON_SALE variant still in the feed (status $status, delistedAt $delistedAt)',
    (state) => {
      const expected = state.status === ProductVariantStatus.ON_SALE && state.delistedAt === null;
      expect(isOnSaleVariant(state)).toBe(expected);
    },
  );

  it.each(VARIANT_STATES)(
    'agrees with a match of ON_SALE_VARIANT_WHERE (status $status, delistedAt $delistedAt)',
    (state) => {
      expect(isOnSaleVariant(state)).toBe(matchesEqualityWhere(ON_SALE_VARIANT_WHERE, state));
    },
  );
});
