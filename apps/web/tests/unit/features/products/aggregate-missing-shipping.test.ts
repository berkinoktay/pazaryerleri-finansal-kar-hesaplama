import { describe, expect, it } from 'vitest';

import type {
  ProductWithVariants,
  VariantSummary,
} from '@/features/products/api/list-products.api';
import { aggregateMissingShipping } from '@/features/products/lib/aggregate-missing-shipping';

import {
  makeProductWithVariants,
  makeVariantSummary as makeVariant,
} from '../../../helpers/product-fixtures';

// ─── Fixtures ────────────────────────────────────────────────────────────────

// Products are built from explicit variant lists on top of the shared builder.
// Every test passes shippingEstimateStatus explicitly, so the builder default
// (NO_DESI) never decides an expectation here.
function makeProduct(variants: VariantSummary[]): ProductWithVariants {
  return makeProductWithVariants({ variants });
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('aggregateMissingShipping', () => {
  it('returns all zeros when every variant is OK', () => {
    const products = [
      makeProduct([makeVariant({ shippingEstimateStatus: 'OK' })]),
      makeProduct([makeVariant({ shippingEstimateStatus: 'OK' })]),
    ];
    expect(aggregateMissingShipping(products)).toEqual({
      total: 0,
      noDesi: 0,
      noCarrier: 0,
      ownTariffMissing: 0,
      overflow: 0,
    });
  });

  it('returns all zeros for an empty product array', () => {
    expect(aggregateMissingShipping([])).toEqual({
      total: 0,
      noDesi: 0,
      noCarrier: 0,
      ownTariffMissing: 0,
      overflow: 0,
    });
  });

  it('counts NO_DESI into the noDesi bucket', () => {
    const products = [
      makeProduct([
        makeVariant({ shippingEstimateStatus: 'NO_DESI' }),
        makeVariant({ shippingEstimateStatus: 'NO_DESI' }),
      ]),
    ];
    expect(aggregateMissingShipping(products)).toEqual({
      total: 2,
      noDesi: 2,
      noCarrier: 0,
      ownTariffMissing: 0,
      overflow: 0,
    });
  });

  it('counts NO_CARRIER into the store-level noCarrier bucket', () => {
    const products = [
      makeProduct([
        makeVariant({ shippingEstimateStatus: 'NO_CARRIER' }),
        makeVariant({ shippingEstimateStatus: 'NO_CARRIER' }),
      ]),
    ];
    expect(aggregateMissingShipping(products)).toEqual({
      total: 2,
      noDesi: 0,
      noCarrier: 2,
      ownTariffMissing: 0,
      overflow: 0,
    });
  });

  it('counts OWN_CONTRACT_EMPTY per variant into ownTariffMissing, never into noCarrier', () => {
    // A partly filled own tariff: one variant's desi tier has no row, the others are priced.
    const products = [
      makeProduct([
        makeVariant({ shippingEstimateStatus: 'OK' }),
        makeVariant({ shippingEstimateStatus: 'OWN_CONTRACT_EMPTY' }),
      ]),
      makeProduct([makeVariant({ shippingEstimateStatus: 'OK' })]),
    ];
    expect(aggregateMissingShipping(products)).toEqual({
      total: 1,
      noDesi: 0,
      noCarrier: 0,
      ownTariffMissing: 1,
      overflow: 0,
    });
  });

  it('counts DESI_OVERFLOW into the overflow bucket', () => {
    const products = [makeProduct([makeVariant({ shippingEstimateStatus: 'DESI_OVERFLOW' })])];
    expect(aggregateMissingShipping(products)).toEqual({
      total: 1,
      noDesi: 0,
      noCarrier: 0,
      ownTariffMissing: 0,
      overflow: 1,
    });
  });

  it('mixes buckets correctly across products and variants', () => {
    const products = [
      makeProduct([
        makeVariant({ shippingEstimateStatus: 'OK' }),
        makeVariant({ shippingEstimateStatus: 'NO_DESI' }),
      ]),
      makeProduct([
        makeVariant({ shippingEstimateStatus: 'NO_CARRIER' }),
        makeVariant({ shippingEstimateStatus: 'DESI_OVERFLOW' }),
      ]),
      makeProduct([
        makeVariant({ shippingEstimateStatus: 'OWN_CONTRACT_EMPTY' }),
        makeVariant({ shippingEstimateStatus: 'OK' }),
        makeVariant({ shippingEstimateStatus: 'NO_DESI' }),
      ]),
    ];
    expect(aggregateMissingShipping(products)).toEqual({
      total: 5,
      noDesi: 2,
      noCarrier: 1,
      ownTariffMissing: 1,
      overflow: 1,
    });
  });
});
