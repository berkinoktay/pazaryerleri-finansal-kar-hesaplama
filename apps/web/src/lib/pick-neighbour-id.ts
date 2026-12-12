/**
 * The row that takes the focus once `removedId` leaves the list: the next one, or the
 * previous one when the removed row was last. Null when the list holds nothing else, or
 * when `removedId` is not in it. `ids` is in the order the seller sees the rows.
 */
export function pickNeighbourId(ids: readonly string[], removedId: string): string | null {
  const index = ids.indexOf(removedId);
  if (index === -1) return null;
  return ids[index + 1] ?? ids[index - 1] ?? null;
}
