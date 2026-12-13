import { quickAmountUnchanged, sameAmount } from '@/features/costs/lib/quick-amount-draft';

import type { ProductWithVariants, VariantSummary } from '../api/list-products.api';

/** What a quick amount typed on a parent row asks before it is written. */
export interface ParentQuickWritePlan {
  /** The listed variants hold more than one quick amount: the seller confirms the overwrite. */
  needsConfirm: boolean;
  /** Listed variants whose quick amount differs from the typed one (variants without one never count). */
  differingCount: number;
  /** The common quick amount of every listed variant, exactly as sent; null leaves the field empty. */
  seedAmountGross: string | null;
}

/**
 * The variants a parent-row quick amount is written to: the ones the row shows. The
 * products list trims each product's variants to the active filter, so hidden,
 * delisted and archived variants are not written (owner decision, 2026-12-06).
 */
export function parentQuickCostVariantIds(product: ProductWithVariants): string[] {
  return product.variants.map((variant) => variant.id);
}

/**
 * The amount a parent-row field starts with: the quick amount every listed variant
 * shares, exactly as the backend sent it. Null when one has no quick amount, when they
 * differ, or when the row lists no variant.
 */
export function parentQuickSeedAmount(variants: readonly VariantSummary[]): string | null {
  const seed = variants[0]?.quickAmount?.amountGross;
  if (seed === undefined) return null;
  const allShare = variants.every(
    (variant) => variant.quickAmount !== null && sameAmount(variant.quickAmount.amountGross, seed),
  );
  return allShare ? seed : null;
}

/**
 * What writing `amountGross` to the listed variants of a parent row asks first. Only
 * variants with a quick amount count: a variant without a cost loses nothing, and a
 * profile-sourced one is confirmed by the conflict dialog instead. Amounts are compared
 * by value, never as text ("100" and "100.00" are one amount).
 */
export function planParentQuickWrite(
  variants: readonly VariantSummary[],
  amountGross: string,
): ParentQuickWritePlan {
  const quickAmounts = variants.flatMap((variant) =>
    variant.quickAmount === null ? [] : [variant.quickAmount.amountGross],
  );
  const first = quickAmounts[0];
  const needsConfirm =
    first !== undefined && quickAmounts.some((amount) => !sameAmount(amount, first));
  const differingCount = quickAmounts.filter((amount) => !sameAmount(amount, amountGross)).length;
  return { needsConfirm, differingCount, seedAmountGross: parentQuickSeedAmount(variants) };
}

/** True when every listed variant already holds `amountGross` (and `vatRate`, when sent). */
export function parentQuickWriteUnchanged(
  variants: readonly VariantSummary[],
  amountGross: string,
  vatRate?: number,
): boolean {
  return (
    variants.length > 0 &&
    variants.every((v) => quickAmountUnchanged(v.quickAmount, amountGross, vatRate))
  );
}
