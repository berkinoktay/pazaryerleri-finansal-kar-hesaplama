import { describe, expect, it } from 'vitest';

import type { VariantSummary } from '@/features/products/api/list-products.api';
import {
  parentQuickCostVariantIds,
  parentQuickSeedAmount,
  parentQuickWriteUnchanged,
  planParentQuickWrite,
} from '@/features/products/lib/parent-quick-cost';

import { makeProductWithVariants, makeVariantSummary } from '../../../helpers/product-fixtures';

// ─── Fixtures ─────────────────────────────────────────────────────────────────

const TYPED_AMOUNT = '150.00';

// One variant per entry: a quick amount at 20 percent, or none (null).
function variantsWith(quickAmounts: readonly (string | null)[]): VariantSummary[] {
  return quickAmounts.map((amountGross, index) =>
    makeVariantSummary({
      id: `v-${index + 1}`,
      quickAmount: amountGross === null ? null : { amountGross, vatRate: 20 },
    }),
  );
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('planParentQuickWrite', () => {
  it('equal quick amounts on every variant: no confirm, seeded with the common amount', () => {
    const plan = planParentQuickWrite(variantsWith(['100.00', '100.00', '100.00']), TYPED_AMOUNT);
    expect(plan.needsConfirm).toBe(false);
    expect(plan.seedAmountGross).toBe('100.00');
  });

  it('two different quick amounts and one without: confirm, both differ from the typed amount, no seed', () => {
    const plan = planParentQuickWrite(variantsWith(['100.00', '120.00', null]), TYPED_AMOUNT);
    expect(plan).toEqual({ needsConfirm: true, differingCount: 2, seedAmountGross: null });
  });

  it('a quick amount equal to the typed one does not count as differing', () => {
    const plan = planParentQuickWrite(variantsWith(['150.00', '120.00']), TYPED_AMOUNT);
    expect(plan.needsConfirm).toBe(true);
    expect(plan.differingCount).toBe(1);
  });

  it('no quick amount anywhere: no confirm, nothing differs', () => {
    const plan = planParentQuickWrite(variantsWith([null, null]), TYPED_AMOUNT);
    expect(plan).toEqual({ needsConfirm: false, differingCount: 0, seedAmountGross: null });
  });

  it('one quick amount and one variant without: one distinct value, no confirm, no seed', () => {
    const plan = planParentQuickWrite(variantsWith(['100.00', null]), TYPED_AMOUNT);
    expect(plan.needsConfirm).toBe(false);
    expect(plan.seedAmountGross).toBeNull();
  });

  it('"100" and "100.00" are one value', () => {
    const plan = planParentQuickWrite(variantsWith(['100', '100.00']), '100.00');
    expect(plan).toEqual({ needsConfirm: false, differingCount: 0, seedAmountGross: '100' });
  });
});

describe('parentQuickWriteUnchanged', () => {
  it('is true when every listed variant holds the amount', () => {
    expect(parentQuickWriteUnchanged(variantsWith(['150.00', '150.00']), TYPED_AMOUNT)).toBe(true);
  });

  it('is false when one variant has no quick amount', () => {
    expect(parentQuickWriteUnchanged(variantsWith(['150.00', null]), TYPED_AMOUNT)).toBe(false);
  });

  it('is false when one variant holds a different amount', () => {
    expect(parentQuickWriteUnchanged(variantsWith(['150.00', '120.00']), TYPED_AMOUNT)).toBe(false);
  });

  it('is false for a row that lists no variant', () => {
    expect(parentQuickWriteUnchanged([], TYPED_AMOUNT)).toBe(false);
  });

  it('compares by value: "100" and "100.00" are one amount', () => {
    expect(parentQuickWriteUnchanged(variantsWith(['100', '100.00']), '100.00')).toBe(true);
  });

  it('reads only the quick amounts: profiles attached next to them do not count', () => {
    // A quick amount is the variant's only purchase source (the server never keeps it next to
    // a shared purchase profile), so the profiles next to it are extra expenses.
    const variants = variantsWith(['150.00', '150.00']).map((variant) => ({
      ...variant,
      profileCount: 3,
    }));
    expect(parentQuickWriteUnchanged(variants, TYPED_AMOUNT)).toBe(true);
  });

  it('compares a sent rate with every variant rate', () => {
    const variants = variantsWith(['150.00', '150.00']);
    expect(parentQuickWriteUnchanged(variants, TYPED_AMOUNT, 20)).toBe(true);
    const mixedRates = [
      ...variants.slice(0, 1),
      makeVariantSummary({ id: 'v-3', quickAmount: { amountGross: '150.00', vatRate: 10 } }),
    ];
    expect(parentQuickWriteUnchanged(mixedRates, TYPED_AMOUNT, 20)).toBe(false);
  });
});

describe('parentQuickSeedAmount', () => {
  it('is the common quick amount exactly as sent, or null', () => {
    expect(parentQuickSeedAmount(variantsWith(['80.50', '80.5']))).toBe('80.50');
    expect(parentQuickSeedAmount(variantsWith(['80.50', '90.00']))).toBeNull();
    expect(parentQuickSeedAmount(variantsWith(['80.50', null]))).toBeNull();
    expect(parentQuickSeedAmount([])).toBeNull();
  });
});

describe('parentQuickCostVariantIds', () => {
  it('lists the variants the row shows, not the product variant count', () => {
    const product = makeProductWithVariants({
      variantCount: 3,
      variants: variantsWith(['100.00', null]),
    });
    expect(parentQuickCostVariantIds(product)).toEqual(['v-1', 'v-2']);
  });
});
