import { MAX_COST_LINK_QUANTITY } from '@pazarsync/utils';

const DIGITS_ONLY = /^[0-9]+$/;

/**
 * Reads the quantity a purchase cost profile is linked to a product with: a whole number
 * from 1 to `MAX_COST_LINK_QUANTITY`, or `null` when the text is anything else. Spaces around
 * the number are ignored. A sign, a decimal or a thousands separator, an exponent and a unit
 * are refused rather than guessed: "1.000" could mean 1 or 1000.
 *
 * An empty text is `null` too: a field where the quantity is optional checks for it first.
 */
export function parseLinkQuantity(text: string): number | null {
  const trimmed = text.trim();
  if (!DIGITS_ONLY.test(trimmed)) return null;
  const quantity = Number(trimmed);
  return quantity >= 1 && quantity <= MAX_COST_LINK_QUANTITY ? quantity : null;
}
