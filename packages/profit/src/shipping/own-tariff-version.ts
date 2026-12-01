/**
 * The store's current own shipping tariff: the seller's own desi -> VAT-excluded price
 * table for an OWN_CONTRACT store. Every change (upload, clear, rename) writes a new
 * version with a full copy of its rows, and every version is effective at creation, so
 * the current version is the store's highest `version` number. A cleared table is a
 * version with no rows.
 *
 * Read-only, one query, filtered by organization AND store. Used by the API (the own
 * tariff screen and its writers) and by the order-less engine contexts (products
 * estimate, pricing, campaign scenarios). The order path does not read it in PR-6a.
 */

import { Decimal } from 'decimal.js';

import type { Prisma } from '@pazarsync/db';

export interface OwnShippingTariffVersionInfo {
  readonly id: string;
  readonly version: number;
  readonly title: string | null;
  readonly effectiveFrom: Date;
  readonly createdAt: Date;
}

export interface CurrentOwnShippingTariff {
  /** The store's current version, or null when the store has none yet. */
  readonly version: OwnShippingTariffVersionInfo | null;
  /** The current version's rows, desi ascending (empty with no version or a cleared table). */
  readonly rows: ReadonlyArray<{
    readonly id: string;
    readonly desi: number;
    readonly priceNet: Prisma.Decimal;
  }>;
  /** The same rows keyed by the desi as an integer string, the engine's `ownTariffNet` key. */
  readonly rowsNet: ReadonlyMap<string, Decimal>;
}

/** The store's current own tariff version and its rows, scoped to the organization and store. */
export async function loadCurrentOwnShippingTariff(
  db: Prisma.TransactionClient,
  scope: { readonly organizationId: string; readonly storeId: string },
): Promise<CurrentOwnShippingTariff> {
  const { organizationId, storeId } = scope;
  // The highest version of this organization's store; the composite foreign key ties
  // each row's tenant columns to its version's, and the rows filter repeats the scope.
  const current = await db.ownShippingTariffVersion.findFirst({
    where: { organizationId, storeId },
    orderBy: { version: 'desc' },
    select: {
      id: true,
      version: true,
      title: true,
      effectiveFrom: true,
      createdAt: true,
      rows: {
        where: { organizationId, storeId },
        orderBy: { desi: 'asc' },
        select: { id: true, desi: true, priceNet: true },
      },
    },
  });
  if (current === null) {
    return { version: null, rows: [], rowsNet: new Map<string, Decimal>() };
  }

  const { rows, ...version } = current;
  const rowsNet = new Map<string, Decimal>();
  for (const row of rows) {
    rowsNet.set(row.desi.toString(), new Decimal(row.priceNet.toString()));
  }
  return { version, rows, rowsNet };
}
