/**
 * Which version of a store's own shipping tariff prices an order's shipping leg (plan
 * PR-6b, decision D2). Owner rules (Berkin 2026-11-30): an order uses the version in
 * force at the end of its Istanbul business day (`dayEnd = costDecisionTime(orderDate)`,
 * the cost and desi decision time); a leg that version cannot price takes the first
 * later version (by version number) holding that desi; once priced it never moves.
 *
 * The in-force version is the one with the highest version number among those effective
 * on or before `dayEnd` (inclusive), exactly like a cost profile version
 * (`latestVersionAt`): the number, not `effectiveFrom`, orders versions, since a writer
 * that waited on the store lock can carry an older `effectiveFrom` than a version
 * committed before it.
 *
 * Pure: the loader reads the version history (organization and store filtered) and the
 * engine reads the candidates.
 */

import { type Decimal } from 'decimal.js';

import {
  latestVersionAt,
  type OrderedCostVersion,
  versionPrecedes,
} from '../seller-costs/cost-version-order';

/** The fields that order a store's own tariff versions. */
export interface OwnTariffVersionHeader {
  readonly id: string;
  readonly version: number;
  readonly effectiveFrom: Date;
}

/** One own tariff version with its rows: VAT-excluded price keyed by the integer desi as text. */
export interface OwnTariffVersionInput extends OwnTariffVersionHeader {
  readonly rowsNet: ReadonlyMap<string, Decimal>;
}

/** The own tariff price of one leg: the version that priced it and its VAT-excluded price. */
export interface OwnTariffPrice {
  readonly versionId: string;
  readonly version: number;
  readonly priceNet: Decimal;
}

/** A version keyed by the shared cost-version order (`versionNumber` = the own tariff `version`). */
interface OrderedOwnTariffVersion<V extends OwnTariffVersionHeader> extends OrderedCostVersion {
  readonly source: V;
}

function toOrdered<V extends OwnTariffVersionHeader>(version: V): OrderedOwnTariffVersion<V> {
  return { effectiveFrom: version.effectiveFrom, versionNumber: version.version, source: version };
}

/** Ascending comparator built on `versionPrecedes` (the one ordering rule). */
function compareOrdered(a: OrderedCostVersion, b: OrderedCostVersion): number {
  if (versionPrecedes(a, b)) return -1;
  if (versionPrecedes(b, a)) return 1;
  return 0;
}

/**
 * The versions an order may be priced from, in the order they are tried: the version in
 * force at `dayEnd` (`latestVersionAt`, inclusive), then every later version (one it
 * precedes by `versionPrecedes`) ascending. When no version is in force at `dayEnd`,
 * every version ascending. A version that precedes the in-force one is never a candidate.
 * The elements are returned as passed in.
 */
export function ownTariffCandidates<V extends OwnTariffVersionHeader>(
  versions: readonly V[],
  dayEnd: Date,
): V[] {
  const ascending = versions.map(toOrdered).sort(compareOrdered);
  const inForce = latestVersionAt(ascending, dayEnd);
  if (inForce === null) {
    return ascending.map((entry) => entry.source);
  }
  const later = ascending.filter((entry) => versionPrecedes(inForce, entry));
  return [inForce.source, ...later.map((entry) => entry.source)];
}

/** The first candidate holding the desi key, with its price; null when none holds it. */
export function chooseOwnTariffPrice(
  candidates: readonly OwnTariffVersionInput[],
  desiKey: string,
): OwnTariffPrice | null {
  for (const candidate of candidates) {
    const priceNet = candidate.rowsNet.get(desiKey);
    if (priceNet !== undefined) {
      return { versionId: candidate.id, version: candidate.version, priceNet };
    }
  }
  return null;
}

/**
 * The price of a desi key in ONE version (an allocation weight): only the version that
 * priced the leg is read, never a later one, so a row added later cannot move the
 * allocation basis of a priced leg. Null when that version has no such row.
 */
export function ownTariffPriceIn(version: OwnTariffVersionInput, desiKey: string): Decimal | null {
  return version.rowsNet.get(desiKey) ?? null;
}
