import { Decimal } from 'decimal.js';
import { type Prisma } from '@pazarsync/db';
import { ProfitLineType } from '@pazarsync/db/enums';

import { type ProfitLine } from '../core/profit-line';
import { type ContentHashAllocation } from '../persistence/content-hash';
import { type PerOrderExpenseShare } from './item-cost-components';

/**
 * Loads the per-item shares of one order's per-order expenses, as the profit writer stored
 * them. Filtered by organization AND store AND order (tenant defense), so an order of another
 * tenant yields nothing. The order of the shares is not meaningful. A line that does not name
 * its profile is left out: its shares cannot be matched to it.
 */
export async function loadOrderPerOrderShares(
  tx: Prisma.TransactionClient,
  params: {
    readonly organizationId: string;
    readonly storeId: string;
    readonly orderId: string;
  },
): Promise<readonly PerOrderExpenseShare[]> {
  const { organizationId, storeId, orderId } = params;

  const lines = await tx.profitLine.findMany({
    where: { organizationId, storeId, orderId, type: ProfitLineType.SELLER_ORDER_EXPENSE },
    select: {
      inputs: true,
      allocations: { select: { orderItemId: true, amountGross: true } },
    },
  });

  return lines.flatMap(({ inputs, allocations }) => {
    const profileId = profileIdOf(inputs);
    if (profileId === null) {
      return [];
    }
    return allocations.map(
      ({ orderItemId, amountGross }): PerOrderExpenseShare => ({
        profileId,
        orderItemId,
        gross: new Decimal(amountGross.toString()),
      }),
    );
  });
}

/**
 * The same shares from a computation that was not stored: `allocations` point at `lines` by
 * index, as `computeParcelProfit` returns them.
 */
export function perOrderSharesOf(
  lines: readonly ProfitLine[],
  allocations: readonly ContentHashAllocation[],
): readonly PerOrderExpenseShare[] {
  return allocations.flatMap(({ lineIndex, allocation }): PerOrderExpenseShare[] => {
    const line = lines[lineIndex];
    if (line === undefined || line.type !== ProfitLineType.SELLER_ORDER_EXPENSE) {
      return [];
    }
    const profileId = profileIdOf(line.inputs);
    return profileId === null
      ? []
      : [{ profileId, orderItemId: allocation.orderItemId, gross: allocation.amount.gross }];
  });
}

/** The profile a line's inputs name; null when they do not name one as text. */
function profileIdOf(inputs: Prisma.JsonValue): string | null {
  if (typeof inputs !== 'object' || inputs === null || Array.isArray(inputs)) {
    return null;
  }
  const profileId = inputs['profileId'];
  return typeof profileId === 'string' ? profileId : null;
}
