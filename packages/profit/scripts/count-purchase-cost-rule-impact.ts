// Release gate for the purchase cost rule, read-only: counts what the rule would change
// before its cutover is stored. Writes nothing.
//
// Per store (every store, whatever its status):
//   (a) variants with at least one active cost link and no active purchase cost link
//       (product cost, COGS): under the rule they have no cost. Delisted variants are
//       counted too, since their open orders are judged the same way. Prints the count
//       and up to SAMPLE_VARIANT_LIMIT `{ variantId, barcode, listed }`.
//   (b) finalised, not excluded orders with an item whose pinned cost version list is
//       non-empty and holds no purchase version. Informational: they belong to closed
//       days and keep the old rule. Prints the count and their business dates.
//   (c) non-final, not cancelled orders with an item on a variant of (a): the open
//       days' orders the rule would leave without a cost. Prints the count and up to
//       SAMPLE_ORDER_LIMIT ids.
// Live-performance buffer entries are not scanned: their lines are stored as JSON.
//
// Exit code 1 when (a) or (c) is above zero in any store (the gate is red: handle those
// variants first, by adding a purchase cost), else 0. The store list is the one
// operator query across tenants; every per-store query is filtered by the store's
// organization and store id, and the raw SQL binds only values. Only ids, barcodes,
// counts and dates are printed, never a credential.
//
// Run from inside the package (connects with DATABASE_URL from the workspace-root .env):
//   cd packages/profit && pnpm exec tsx --env-file=../../.env scripts/count-purchase-cost-rule-impact.ts
// The `pnpm --filter @pazarsync/profit exec` form does not find the .env file.

import { prisma, type Prisma, type PrismaClient } from '@pazarsync/db';
import { OrderStatus } from '@pazarsync/db/enums';
import { getBusinessDate, PURCHASE_COST_PROFILE_TYPE } from '@pazarsync/utils';

const SAMPLE_VARIANT_LIMIT = 20;
const SAMPLE_ORDER_LIMIT = 50;

/** A cost profile that is not archived: only such a profile prices an order. */
const ACTIVE_PROFILE_WHERE = {
  archivedAt: null,
} as const satisfies Prisma.CostProfileWhereInput;

/** An active product cost (COGS) profile: the purchase cost the rule requires. */
const ACTIVE_PURCHASE_PROFILE_WHERE = {
  archivedAt: null,
  type: PURCHASE_COST_PROFILE_TYPE,
} as const satisfies Prisma.CostProfileWhereInput;

interface StoreTarget {
  readonly id: string;
  readonly organizationId: string;
  readonly status: string;
}

interface UncostedVariant {
  readonly id: string;
  readonly barcode: string;
  readonly delistedAt: Date | null;
}

interface StoreImpact {
  readonly uncostedVariantCount: number;
  readonly openOrderCount: number;
}

/** (a) The store's variants that keep an active link but have no active purchase link. */
function findUncostedVariants(db: PrismaClient, store: StoreTarget): Promise<UncostedVariant[]> {
  return db.productVariant.findMany({
    where: {
      organizationId: store.organizationId,
      storeId: store.id,
      costProfileLinks: {
        some: { profile: ACTIVE_PROFILE_WHERE },
        none: { profile: ACTIVE_PURCHASE_PROFILE_WHERE },
      },
    },
    select: { id: true, barcode: true, delistedAt: true },
    orderBy: { id: 'asc' },
  });
}

function isOrderDateRow(row: unknown): row is { order_date: Date } {
  return (
    typeof row === 'object' && row !== null && 'order_date' in row && row.order_date instanceof Date
  );
}

/**
 * (b) Order dates of the store's finalised, not excluded orders with an item whose pinned
 * list is non-empty and holds no purchase version. The version must belong to the same
 * organization as the order, as the engine's pinned loader reads it.
 */
async function findFinalOrderDatesWithoutPurchaseVersion(
  db: PrismaClient,
  store: StoreTarget,
): Promise<Date[]> {
  const rows = await db.$queryRaw<unknown[]>`
    SELECT o.order_date
      FROM orders o
     WHERE o.organization_id = ${store.organizationId}::uuid
       AND o.store_id = ${store.id}::uuid
       AND o.seller_inputs_final_at IS NOT NULL
       AND o.profit_exclusion_reason IS NULL
       AND EXISTS (
         SELECT 1
           FROM order_items oi
          WHERE oi.order_id = o.id
            AND cardinality(oi.snapshot_cost_profile_version_ids) > 0
            AND NOT EXISTS (
              SELECT 1
                FROM cost_profile_versions v
               WHERE v.id = ANY(oi.snapshot_cost_profile_version_ids)
                 AND v.organization_id = o.organization_id
                 AND v.type = ${PURCHASE_COST_PROFILE_TYPE}::"CostProfileType"
            )
       )
     ORDER BY o.order_date
  `;
  return rows.map((row) => {
    if (!isOrderDateRow(row)) {
      throw new Error('the final order query returned an unexpected row shape');
    }
    return row.order_date;
  });
}

/** (c) The store's non-final, not cancelled orders with an item on one of `variantIds`. */
function findOpenOrdersOnVariants(
  db: PrismaClient,
  store: StoreTarget,
  variantIds: readonly string[],
): Promise<Array<{ id: string; orderDate: Date }>> {
  return db.order.findMany({
    where: {
      organizationId: store.organizationId,
      storeId: store.id,
      sellerInputsFinalAt: null,
      status: { not: OrderStatus.CANCELLED },
      items: { some: { productVariantId: { in: [...variantIds] } } },
    },
    select: { id: true, orderDate: true },
    orderBy: { orderDate: 'asc' },
  });
}

/** The distinct business dates of `instants`, in order. */
function businessDatesOf(instants: readonly Date[]): string[] {
  return [...new Set(instants.map((instant) => getBusinessDate(instant)))].sort();
}

async function reportStore(db: PrismaClient, store: StoreTarget): Promise<StoreImpact> {
  const variants = await findUncostedVariants(db, store);
  const finalOrderDates = await findFinalOrderDatesWithoutPurchaseVersion(db, store);
  const openOrders =
    variants.length === 0
      ? []
      : await findOpenOrdersOnVariants(
          db,
          store,
          variants.map((variant) => variant.id),
        );

  console.log(`Store ${store.id} (${store.status}):`);
  console.log(
    `  (a) variants left without a purchase cost: ${variants.length.toString()}`,
    variants.length === 0
      ? ''
      : JSON.stringify(
          variants.slice(0, SAMPLE_VARIANT_LIMIT).map((variant) => ({
            variantId: variant.id,
            barcode: variant.barcode,
            listed: variant.delistedAt === null,
          })),
        ),
  );
  console.log(
    `  (b) finalised orders without a pinned purchase version (keep the old rule): ${finalOrderDates.length.toString()}`,
    finalOrderDates.length === 0 ? '' : JSON.stringify(businessDatesOf(finalOrderDates)),
  );
  console.log(
    `  (c) open orders on those variants: ${openOrders.length.toString()}`,
    openOrders.length === 0
      ? ''
      : JSON.stringify(
          openOrders.slice(0, SAMPLE_ORDER_LIMIT).map((order) => ({
            orderId: order.id,
            businessDate: getBusinessDate(order.orderDate),
          })),
        ),
  );
  return { uncostedVariantCount: variants.length, openOrderCount: openOrders.length };
}

async function main(): Promise<number> {
  const stores = await prisma.store.findMany({
    select: { id: true, organizationId: true, status: true },
    orderBy: { id: 'asc' },
  });

  let red = false;
  for (const store of stores) {
    const impact = await reportStore(prisma, store);
    if (impact.uncostedVariantCount > 0 || impact.openOrderCount > 0) red = true;
  }

  console.log(
    'Note: live-performance buffer entries are not scanned (their lines are stored as JSON).',
  );
  console.log(
    red
      ? `Gate RED across ${stores.length.toString()} store(s): give every variant of (a) a purchase cost before storing the cutover.`
      : `Gate green across ${stores.length.toString()} store(s): no variant would be left without a purchase cost.`,
  );
  return red ? 1 : 0;
}

main()
  .then(async (exitCode) => {
    await prisma.$disconnect();
    process.exitCode = exitCode;
  })
  .catch(async (error: unknown) => {
    console.error(error);
    await prisma.$disconnect();
    process.exitCode = 1;
  });
