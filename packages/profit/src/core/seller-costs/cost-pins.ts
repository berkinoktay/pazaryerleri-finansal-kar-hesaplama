// The costs an order item is pinned to (`order_items.snapshot_cost_pins`): which cost
// profile versions price it, and how many pieces of each one unit of the product
// contains. The column is JSON, so nothing outside this module trusts its shape: every
// reader goes through `parseCostPins`.

import { compareText } from '../compare-text';

/**
 * One pinned cost: a cost profile version and the quantity of the product's link to its
 * profile. A type alias, not an interface: it must be assignable to Prisma's
 * InputJsonValue without an assertion.
 */
export type CostPin = { readonly versionId: string; readonly quantity: number };

/** True for a usable link quantity: a positive integer. */
export function isLinkQuantity(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0;
}

/**
 * The pins stored on an order item, in the stored order. Throws `RangeError` on
 * anything but an array of `{ versionId: string, quantity: positive integer }`: a
 * malformed list must stop the order's computation, never read as "no cost".
 */
export function parseCostPins(value: unknown): CostPin[] {
  if (!Array.isArray(value)) {
    throw new RangeError('cost pins must be an array');
  }
  const elements: readonly unknown[] = value;
  return elements.map((element, index) => {
    if (
      typeof element !== 'object' ||
      element === null ||
      !('versionId' in element) ||
      typeof element.versionId !== 'string' ||
      !('quantity' in element) ||
      !isLinkQuantity(element.quantity)
    ) {
      throw new RangeError(
        `cost pin ${index.toString()} is not a version id with a positive integer quantity`,
      );
    }
    return { versionId: element.versionId, quantity: element.quantity };
  });
}

/** Orders pins by version id, then by quantity. */
function compareCostPins(a: CostPin, b: CostPin): number {
  return compareText(a.versionId, b.versionId) || a.quantity - b.quantity;
}

/**
 * True when both lists pin the same versions with the same quantities, in any order. A
 * pin whose quantity alone changed makes the lists differ.
 */
export function sameCostPins(stored: readonly CostPin[], pinned: readonly CostPin[]): boolean {
  if (stored.length !== pinned.length) {
    return false;
  }
  const storedSorted = [...stored].sort(compareCostPins);
  const pinnedSorted = [...pinned].sort(compareCostPins);
  return storedSorted.every((pin, index) => {
    const other = pinnedSorted[index];
    return other !== undefined && compareCostPins(pin, other) === 0;
  });
}
