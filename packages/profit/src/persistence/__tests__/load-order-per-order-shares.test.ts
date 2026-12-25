/**
 * Integration tests for loadOrderPerOrderShares: the per-item shares of an order's
 * per-order expense lines, read back as the writer stored them and only for the order's own
 * organization and store. Runs against the isolated test database.
 *
 * Requires: `supabase start` + `pnpm db:test-setup` before running.
 */

import { prisma } from '@pazarsync/db';
import {
  CostChargeBasis,
  ProfitAllocationBasis,
  ProfitLineCertainty,
  ProfitLineLevel,
  ProfitLineSource,
  ProfitLineType,
} from '@pazarsync/db/enums';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { PROFIT_ENGINE_VERSION } from '../../core/engine-version';
import { type PerOrderExpenseShare } from '../../read/item-cost-components';
import { loadOrderPerOrderShares, perOrderSharesOf } from '../../read/load-order-per-order-shares';
import { computeParcelProfit } from '../compute-parcel-profit';
import { recomputeParcelProfit } from '../recompute-parcel-profit';
import {
  attachSharedExtraExpense,
  createAdditionalStore,
  ensureDbReachable,
  MELONTIK,
  type MelontikParcel,
  seedBareOrder,
  seedMelontikParcel,
  truncateAll,
} from './helpers/melontik-parcel';
import { perOrderExpenseRuleFrom } from './helpers/profit-rule-cutovers';

const TX_OPTIONS = { maxWait: 15000, timeout: 30000 } as const;

type ShareText = readonly [profileId: string, orderItemId: string, gross: string];

/** The shares as text, ordered by item: the order the loader returns them in has no meaning. */
function asText(shares: readonly PerOrderExpenseShare[]): ShareText[] {
  return shares
    .map((share): ShareText => [share.profileId, share.orderItemId, share.gross.toFixed(2)])
    .sort(([, left], [, right]) => (left < right ? -1 : left > right ? 1 : 0));
}

function loadShares(params: {
  readonly organizationId: string;
  readonly storeId: string;
  readonly orderId: string;
}): Promise<readonly PerOrderExpenseShare[]> {
  return prisma.$transaction((tx) => loadOrderPerOrderShares(tx, params));
}

/** Seeds the two-item parcel with one bag of 4.01 per order and stores its profit. */
async function seedParcelWithBag(): Promise<{
  readonly parcel: MelontikParcel;
  readonly profileId: string;
}> {
  await perOrderExpenseRuleFrom(MELONTIK.orderDate);
  const parcel = await seedMelontikParcel();
  const profileId = await attachSharedExtraExpense(parcel, CostChargeBasis.PER_ORDER, '4.01');
  await prisma.$transaction(
    (tx) =>
      recomputeParcelProfit(tx, {
        organizationId: parcel.organizationId,
        orderId: parcel.orderId,
      }),
    TX_OPTIONS,
  );
  return { parcel, profileId };
}

describe('loadOrderPerOrderShares', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it("returns the stored shares of the order's per-order lines", async () => {
    const { parcel, profileId } = await seedParcelWithBag();
    const { organizationId, storeId, orderId } = parcel;
    // The parcel-level shipping line is shared over the items too, and must not be read.
    expect(
      await prisma.profitLineAllocation.count({
        where: { organizationId, profitLine: { orderId, type: ProfitLineType.SHIPPING } },
      }),
    ).toBeGreaterThan(0);
    // Another order of the same store with a share of the same profile.
    const otherOrderId = await seedBareOrder({ organizationId, storeId });
    await prisma.profitLine.create({
      data: {
        organizationId,
        storeId,
        orderId: otherOrderId,
        type: ProfitLineType.SELLER_ORDER_EXPENSE,
        level: ProfitLineLevel.PARCEL,
        certainty: ProfitLineCertainty.ACTUAL,
        source: ProfitLineSource.SELLER_INPUT,
        amountGross: '9.00',
        amountVat: '1.50',
        inputs: { profileId },
        engineVersion: PROFIT_ENGINE_VERSION,
        allocations: {
          create: {
            organizationId,
            storeId,
            orderItemId: parcel.itemA,
            amountGross: '9.00',
            amountVat: '1.50',
            basis: ProfitAllocationBasis.EQUAL,
          },
        },
      },
    });

    const shares = await loadShares({ organizationId, storeId, orderId });

    // The spare kurus is on the item with the smaller id.
    const [first = '', second = ''] = [parcel.itemA, parcel.itemB].sort();
    expect(asText(shares)).toEqual([
      [profileId, first, '2.01'],
      [profileId, second, '2.00'],
    ]);

    // The shares of the same order computed in the request, before anything is stored.
    const computed = await prisma.$transaction(
      (tx) => computeParcelProfit(tx, { organizationId, orderId }),
      TX_OPTIONS,
    );
    expect(asText(perOrderSharesOf(computed.lines, computed.allocations))).toEqual(asText(shares));
  });

  it('an order of another organization or store returns nothing', async () => {
    const { parcel } = await seedParcelWithBag();
    const { organizationId, storeId, orderId } = parcel;
    const siblingStoreId = await createAdditionalStore({ organizationId });
    const other = await seedMelontikParcel();

    expect(await loadShares({ organizationId, storeId, orderId })).toHaveLength(2);
    expect(await loadShares({ organizationId, storeId: siblingStoreId, orderId })).toEqual([]);
    expect(
      await loadShares({ organizationId: other.organizationId, storeId: other.storeId, orderId }),
    ).toEqual([]);
    expect(await loadShares({ organizationId: other.organizationId, storeId, orderId })).toEqual(
      [],
    );
  });

  it('an order without a per-order line returns nothing, and a line without a profile is left out', async () => {
    const { parcel } = await seedParcelWithBag();
    const { organizationId, storeId, orderId } = parcel;
    const bareOrderId = await seedBareOrder({ organizationId, storeId });
    expect(await loadShares({ organizationId, storeId, orderId: bareOrderId })).toEqual([]);

    await prisma.profitLine.updateMany({
      where: { organizationId, orderId, type: ProfitLineType.SELLER_ORDER_EXPENSE },
      data: { inputs: { profileId: true } },
    });
    expect(await loadShares({ organizationId, storeId, orderId })).toEqual([]);
  });
});
