import type { Prisma } from '@pazarsync/db';
import { prisma } from '@pazarsync/db';
import {
  BufferEntryStatus,
  OrderStatus,
  ProfitRecomputeReason,
  ProfitStatementView,
  ProfitStatus,
  ReconciliationStatus,
} from '@pazarsync/db/enums';
import {
  STORED_STATEMENT_TOTALS_SELECT,
  buildStatementBreakdown,
  itemCostComponents,
  itemProfitValues,
  loadOrderPerOrderShares,
  loadOrderProfitLines,
  parseStoredIssues,
  perOrderSharesOf,
  roundPercent,
  selectLines,
  statementTotalsFromRow,
  statementTotalsFromStatement,
  visibleProfitIssues,
  type CostComponent,
  type ItemCostComponents,
  type ItemProfitValues,
  type PerOrderExpenseShare,
  type ProfitIssue,
  type ProfitLine,
  type ProfitStatement,
  type StatementBreakdown,
} from '@pazarsync/profit';
import { Decimal } from 'decimal.js';

import { resolveVendorMissingBarcodes } from '../lib/catalog-barcode-miss-lookup';
import {
  completedDaysScope,
  completedOrderDateFilter,
  FINALIZING_MAX_RECOMPUTE_ATTEMPTS,
  type CompletedDaysScope,
} from '../lib/completed-days';
import { NotFoundError } from '../lib/errors';
import {
  STATEMENT_LIST_SELECT,
  orderProfitFields,
  toStatementPair,
  type OrderProfitFields,
  type StatementListRow,
} from '../lib/order-profit-fields';
import { profitBlockers, storedProfitBlockers, type ProfitBlocker } from '../lib/profit-blockers';
import { toPromotionDisplays } from '../lib/promotion-displays';
import type {
  ListOrdersQuery,
  OpenDayMatchResponse,
  OpenDayResponse,
  OrderDetailResponse,
  OrderItemCostComponents,
  OrderListItemResponse,
  OrderListSort,
  OrderSummaryQuery,
} from '../validators/order.validator';
import {
  computeParcelProfitForRead,
  logProfitReadFailure,
} from './profit-compute-fallback.service';
import { createRequestFailureLog, type RequestFailureLog } from './scenario-screen-commons';

interface OrderListResult {
  data: OrderListItemResponse[];
  total: number;
  counts: { calculated: number; excluded: number };
  openDay: OpenDayResponse;
}

/**
 * Buffer statuses of an entry still on its way to the orders table: a completed-day entry
 * in one of them means its day is not closed yet. PERMANENT_FAILED is left out on purpose:
 * such an entry can stay for days and would keep `finalizing` true all that time.
 */
export const FINALIZING_BUFFER_STATUSES: readonly BufferEntryStatus[] = [
  BufferEntryStatus.PENDING,
  BufferEntryStatus.PROMOTING,
  BufferEntryStatus.FAILED,
];

/** The most open-day search matches the list returns (`openDay.matches`). */
export const OPEN_DAY_MATCH_LIMIT = 3;

interface OrderSummaryResult {
  totalRevenueGross: string;
  netProfitGross: string;
  avgMarginPct: string | null;
  lossOrderRate: { lossCount: number; totalCount: number; pct: string };
}

// buildOrderListWhere reads only the filter fields (not pagination/sort), so both
// the list query (ListOrdersQuery) and the summary query (which omits page/perPage/
// sort) structurally satisfy it.
type OrderListFilters = Pick<
  ListOrdersQuery,
  'status' | 'reconciliationStatus' | 'from' | 'to' | 'q' | 'costStatus' | 'lossOnly'
>;

/**
 * Verify the store belongs to the organization. Cross-tenant access from a
 * member of org A trying to read org B's storeId returns 404 (existence
 * non-disclosure) — never 403. The org-level membership check upstream has
 * already returned 403 if the user is not in the org at all.
 */
async function ensureStoreInOrg(orgId: string, storeId: string): Promise<void> {
  const store = await prisma.store.findFirst({
    where: { id: storeId, organizationId: orgId },
    select: { id: true },
  });
  if (store === null) {
    throw new NotFoundError('Store', storeId);
  }
}

/**
 * A reconciliationStatus filter reads the best-known statement (decision 2).
 * PARTIALLY/FULLY_SETTLED match orders whose best-known statement carries that
 * status; NOT_SETTLED matches the complement — orders with no settlement-started
 * best-known statement, including orders that have no statement at all. Every
 * relation filter carries organizationId for tenant isolation.
 */
function reconciliationStatusCondition(
  orgId: string,
  reconciliationStatus: ReconciliationStatus,
): Prisma.OrderWhereInput {
  switch (reconciliationStatus) {
    case ReconciliationStatus.NOT_SETTLED:
      // The complement: orders whose best-known statement has not started settling,
      // including orders with no best-known statement at all.
      return {
        NOT: {
          profitStatements: {
            some: {
              view: ProfitStatementView.BEST_KNOWN,
              organizationId: orgId,
              reconciliationStatus: {
                in: [ReconciliationStatus.PARTIALLY_SETTLED, ReconciliationStatus.FULLY_SETTLED],
              },
            },
          },
        },
      };
    case ReconciliationStatus.PARTIALLY_SETTLED:
    case ReconciliationStatus.FULLY_SETTLED:
      return {
        profitStatements: {
          some: {
            view: ProfitStatementView.BEST_KNOWN,
            organizationId: orgId,
            reconciliationStatus,
          },
        },
      };
    default: {
      const _exhaustive: never = reconciliationStatus;
      throw new Error(`Unhandled reconciliation status: ${_exhaustive}`);
    }
  }
}

/** The list search (q): a case-insensitive substring of the order number or platform id. */
function orderSearchConditions(q: string): Prisma.OrderWhereInput[] {
  return [
    { platformOrderNumber: { contains: q, mode: 'insensitive' } },
    { platformOrderId: { contains: q, mode: 'insensitive' } },
  ];
}

/**
 * The where of the orders list and its summary. Always clamped to completed business
 * days through `scope`: rows, totals, both tab counts, the margin-sort segments and
 * every summary aggregate read a where built here, so today's orders never escape
 * through one of them. One request builds every where from the same scope.
 */
function buildOrderListWhere(
  orgId: string,
  storeId: string,
  filters: OrderListFilters,
  scope: CompletedDaysScope,
): Prisma.OrderWhereInput {
  const where: Prisma.OrderWhereInput = {
    organizationId: orgId,
    storeId,
  };
  // The q filter uses where.OR, so the relation-backed filters compose via AND.
  const and: Prisma.OrderWhereInput[] = [];

  if (filters.status !== undefined) where.status = filters.status;

  // from/to are business dates: the range covers their whole business days, clamped
  // to the completed ones (today's orders stay on live performance).
  where.orderDate = completedOrderDateFilter(filters, scope);

  if (filters.q !== undefined) {
    where.OR = orderSearchConditions(filters.q);
  }

  if (filters.reconciliationStatus !== undefined) {
    and.push(reconciliationStatusCondition(orgId, filters.reconciliationStatus));
  }

  // Calculated-or-excluded (decision 3): the segment key is the exclusion stamp,
  // not a statement — cancelled / not-computable / statement-less orders stay
  // "calculated" so long as they are not stamped out of the profit universe.
  if (filters.costStatus !== undefined) {
    switch (filters.costStatus) {
      case 'calculated':
        where.profitExcludedAt = null;
        break;
      case 'excluded':
        where.profitExcludedAt = { not: null };
        break;
      default: {
        const _exhaustive: never = filters.costStatus;
        throw new Error(`Unhandled cost status: ${_exhaustive}`);
      }
    }
  }

  // "Sadece zararlı": the best-known statement's net profit < 0 (decision 1).
  if (filters.lossOnly === true) {
    and.push({
      profitStatements: {
        some: {
          view: ProfitStatementView.BEST_KNOWN,
          organizationId: orgId,
          netProfit: { lt: 0 },
        },
      },
    });
  }

  if (and.length > 0) where.AND = and;

  return where;
}

/**
 * Include shape for an orders-list row: the item count and the store-scoped
 * profit statements (estimate + best-known) the list fields are derived from.
 * The profitStatements where carries organizationId + storeId so a statement filed
 * under another org or store for the same order id is never read (tenant isolation).
 */
function orderListInclude(orgId: string, storeId: string) {
  return {
    _count: { select: { items: true } },
    profitStatements: {
      where: { organizationId: orgId, storeId },
      select: STATEMENT_LIST_SELECT,
    },
  } satisfies Prisma.OrderInclude;
}

type OrderListRow = Prisma.OrderGetPayload<{
  include: {
    _count: { select: { items: true } };
    profitStatements: { select: typeof STATEMENT_LIST_SELECT };
  };
}>;

/**
 * A list row's profit blockers, read from its stored best-known statement, the same view
 * as the order detail: the row lists a blocker only while the order's profit is really
 * not computable. An order whose cargo invoice made the best-known view computable has
 * none, even while its order-time estimate (the row's estimated net profit) stays not
 * computable. A corrupt stored issues value must not fail the page (owner decision
 * 2026-11-04): the row reads no blockers and the failure is recorded, to be logged once
 * for the request.
 */
function listRowProfitBlockers(
  orderId: string,
  bestKnown: StatementListRow | null,
  failures: RequestFailureLog,
): ProfitBlocker[] {
  if (bestKnown === null) return [];
  try {
    return storedProfitBlockers(bestKnown);
  } catch (err) {
    failures.record(err, orderId);
    return [];
  }
}

function toOrderListItem(row: OrderListRow, failures: RequestFailureLog): OrderListItemResponse {
  const pair = toStatementPair(row.profitStatements);
  const fields = orderProfitFields({
    pair,
    orderStatus: row.status,
    orderSaleGross: row.saleGross,
    orderSaleVat: row.saleVat,
  });

  return {
    id: row.id,
    platformOrderId: row.platformOrderId,
    platformOrderNumber: row.platformOrderNumber,
    orderDate: row.orderDate.toISOString(),
    status: row.status,
    reconciliationStatus: fields.reconciliationStatus,
    saleGross: fields.saleGross,
    saleVat: fields.saleVat,
    listGross: row.listGross?.toString() ?? null,
    estimatedNetProfit: fields.estimatedNetProfit,
    settledNetProfit: fields.settledNetProfit,
    saleMarginPct: fields.saleMarginPct,
    costMarkupPct: fields.costMarkupPct,
    profitBlockers: listRowProfitBlockers(row.id, pair.bestKnown, failures),
    // Promosyon adları (spec ekleme #3): detaydakiyle aynı runtime-doğrulamalı
    // dönüşüm — liste satırı indirimin hangi promosyondan geldiğini gösterir.
    promotionDisplays: toPromotionDisplays(row.promotionDisplays),
    fastDelivery: row.fastDelivery,
    deliveredOnTime: row.deliveredOnTime,
    isExportSale: row.isExportSale,
    itemCount: row._count.items,
    // Kâr-dışı satırında sebep + tarih gösterimi için. Hesaplanan siparişlerde null.
    profitExcludedAt: row.profitExcludedAt?.toISOString() ?? null,
    profitExclusionReason: row.profitExclusionReason,
  };
}

/**
 * The page's ordered order ids for a margin sort, paged across two segments
 * (decision 5). Segment 1 is the orders that carry a best-known statement,
 * ordered by the statement's sale margin (nulls last, order id as the
 * tiebreaker). Segment 2 is the orders with no best-known statement, ordered by
 * order id descending. The two segments partition order.count(where), so paging
 * never repeats or skips a row at the boundary. Every relation filter carries
 * organizationId + storeId.
 */
async function listOrderIdsByMargin(
  orgId: string,
  storeId: string,
  where: Prisma.OrderWhereInput,
  sort: Prisma.SortOrder,
  skip: number,
  take: number,
): Promise<string[]> {
  const bestKnownStatementWhere: Prisma.OrderProfitStatementWhereInput = {
    view: ProfitStatementView.BEST_KNOWN,
    organizationId: orgId,
    storeId,
    order: { is: where },
  };

  const segment1Count = await prisma.orderProfitStatement.count({
    where: bestKnownStatementWhere,
  });

  const ids: string[] = [];

  if (skip < segment1Count) {
    const statements = await prisma.orderProfitStatement.findMany({
      where: bestKnownStatementWhere,
      orderBy: [{ saleMarginPct: { sort, nulls: 'last' } }, { orderId: 'desc' }],
      skip,
      take,
      select: { orderId: true },
    });
    for (const statement of statements) ids.push(statement.orderId);
  }

  const remaining = take - ids.length;
  if (remaining > 0) {
    const statementlessOrders = await prisma.order.findMany({
      where: {
        ...where,
        profitStatements: {
          // Same predicate as segment 1's aggregate (view + organizationId + storeId),
          // so the two segments partition order.count(where) without overlap or gap.
          none: { view: ProfitStatementView.BEST_KNOWN, organizationId: orgId, storeId },
        },
      },
      orderBy: [{ id: 'desc' }],
      skip: Math.max(0, skip - segment1Count),
      take: remaining,
      select: { id: true },
    });
    for (const order of statementlessOrders) ids.push(order.id);
  }

  return ids;
}

/** Load the page's rows for a margin sort by id, preserving the paged id order. */
async function loadOrdersByMargin(
  orgId: string,
  storeId: string,
  where: Prisma.OrderWhereInput,
  sort: Prisma.SortOrder,
  skip: number,
  take: number,
): Promise<OrderListRow[]> {
  const ids = await listOrderIdsByMargin(orgId, storeId, where, sort, skip, take);
  if (ids.length === 0) return [];

  const rows = await prisma.order.findMany({
    where: { id: { in: ids }, organizationId: orgId, storeId },
    include: orderListInclude(orgId, storeId),
  });

  const byId = new Map(rows.map((row) => [row.id, row]));
  const ordered: OrderListRow[] = [];
  for (const id of ids) {
    const row = byId.get(id);
    if (row !== undefined) ordered.push(row);
  }
  return ordered;
}

function fetchOrderListRows(
  orgId: string,
  storeId: string,
  where: Prisma.OrderWhereInput,
  sort: OrderListSort,
  skip: number,
  take: number,
): Promise<OrderListRow[]> {
  switch (sort) {
    case '-orderDate':
      return prisma.order.findMany({
        where,
        orderBy: [{ orderDate: 'desc' }, { id: 'desc' }],
        skip,
        take,
        include: orderListInclude(orgId, storeId),
      });
    case 'marginPct':
      return loadOrdersByMargin(orgId, storeId, where, 'asc', skip, take);
    case '-marginPct':
      return loadOrdersByMargin(orgId, storeId, where, 'desc', skip, take);
    default: {
      const _exhaustive: never = sort;
      throw new Error(`Unhandled order sort: ${_exhaustive}`);
    }
  }
}

/**
 * True while a business day before the open one is still being closed for the store.
 * Four sources, each scoped by organization and store and blind to the list filters (the
 * flag describes the store, not the current view):
 * - an order of a completed day whose seller inputs are not final yet (the day-close pass
 *   has not reached it);
 * - a completed-day buffer entry still on its way to the orders table;
 * - a queued DAY_CLOSE profit recompute: the day-close pass marks an order final and only
 *   enqueues its recompute, so the order's statements hold the pre-close profit until the
 *   worker drains that row;
 * - a queued recompute of a final completed-day order that has no best-known statement
 *   yet: an order taken in after its day settled is final from birth and its first
 *   recompute carries the intake's reason, not DAY_CLOSE. Any other queued row is left
 *   out on purpose: settlement, claim and cargo recomputes run all day for orders that
 *   already have figures.
 * A queue row that has failed FINALIZING_MAX_RECOMPUTE_ATTEMPTS times stops counting, so
 * one order whose recompute keeps throwing cannot hold the flag for good.
 */
async function isStoreFinalizing(
  orgId: string,
  storeId: string,
  scope: CompletedDaysScope,
): Promise<boolean> {
  const [nonFinalOrder, waitingBufferEntry, dayCloseRecompute, firstRecompute] = await Promise.all([
    prisma.order.findFirst({
      where: {
        organizationId: orgId,
        storeId,
        sellerInputsFinalAt: null,
        orderDate: { lt: scope.cutoff },
      },
      select: { id: true },
    }),
    prisma.livePerformanceBuffer.findFirst({
      where: {
        organizationId: orgId,
        storeId,
        // A @db.Date column: compared with the open day's anchor, never the instant cutoff.
        orderDate: { lt: scope.openDayAnchor },
        status: { in: [...FINALIZING_BUFFER_STATUSES] },
      },
      select: { id: true },
    }),
    prisma.profitRecomputeRequest.findFirst({
      where: {
        organizationId: orgId,
        storeId,
        reason: ProfitRecomputeReason.DAY_CLOSE,
        attempts: { lt: FINALIZING_MAX_RECOMPUTE_ATTEMPTS },
      },
      select: { id: true },
    }),
    // A born-final order's first recompute, whatever its reason (see the doc comment).
    prisma.profitRecomputeRequest.findFirst({
      where: {
        organizationId: orgId,
        storeId,
        attempts: { lt: FINALIZING_MAX_RECOMPUTE_ATTEMPTS },
        order: {
          organizationId: orgId,
          storeId,
          orderDate: { lt: scope.cutoff },
          sellerInputsFinalAt: { not: null },
          profitStatements: {
            none: { view: ProfitStatementView.BEST_KNOWN, organizationId: orgId, storeId },
          },
        },
      },
      select: { id: true },
    }),
  ]);
  return (
    nonFinalOrder !== null ||
    waitingBufferEntry !== null ||
    dayCloseRecompute !== null ||
    firstRecompute !== null
  );
}

/**
 * How many of today's orders the list leaves out: the store's stored orders of the open
 * business day, cancelled ones included (live performance lists those on its cancelled
 * tab), plus its buffer entries of the open day, bounded by the request's scope. Blind to
 * the list filters.
 */
async function countOpenDayOrders(
  orgId: string,
  storeId: string,
  scope: CompletedDaysScope,
): Promise<number> {
  const [storedCount, bufferedCount] = await Promise.all([
    prisma.order.count({
      where: {
        organizationId: orgId,
        storeId,
        orderDate: { gte: scope.cutoff },
      },
    }),
    prisma.livePerformanceBuffer.count({
      where: { organizationId: orgId, storeId, orderDate: { gte: scope.openDayAnchor } },
    }),
  ]);
  return storedCount + bufferedCount;
}

/**
 * Today's orders and buffer entries matching the list search, which the list does not
 * return as rows: at most OPEN_DAY_MATCH_LIMIT, stored orders first (newest first), then
 * buffer entries (newest first). Only `q` applies (any status); without it nothing is
 * queried. A cancellation is always a stored order (intake purges its buffer entry), so a
 * buffer match is never cancelled.
 */
async function findOpenDayMatches(
  orgId: string,
  storeId: string,
  q: string | undefined,
  scope: CompletedDaysScope,
): Promise<OpenDayMatchResponse[]> {
  if (q === undefined) return [];

  const [orders, bufferEntries] = await Promise.all([
    prisma.order.findMany({
      where: {
        organizationId: orgId,
        storeId,
        orderDate: { gte: scope.cutoff },
        OR: orderSearchConditions(q),
      },
      orderBy: [{ orderDate: 'desc' }, { id: 'desc' }],
      take: OPEN_DAY_MATCH_LIMIT,
      select: { id: true, platformOrderId: true, platformOrderNumber: true, status: true },
    }),
    prisma.livePerformanceBuffer.findMany({
      where: {
        organizationId: orgId,
        storeId,
        // A @db.Date column: compared with the open day's anchor, never the instant cutoff.
        orderDate: { gte: scope.openDayAnchor },
        OR: [
          { platformOrderNumber: { contains: q, mode: 'insensitive' } },
          { platformOrderId: { contains: q, mode: 'insensitive' } },
        ],
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: OPEN_DAY_MATCH_LIMIT,
      select: { id: true, platformOrderNumber: true },
    }),
  ]);

  const matches: OpenDayMatchResponse[] = [
    ...orders.map(
      (order): OpenDayMatchResponse => ({
        source: 'orders',
        id: order.id,
        orderNumber: order.platformOrderNumber ?? order.platformOrderId,
        cancelled: order.status === OrderStatus.CANCELLED,
      }),
    ),
    ...bufferEntries.map(
      (entry): OpenDayMatchResponse => ({
        source: 'buffer',
        id: entry.id,
        orderNumber: entry.platformOrderNumber,
        cancelled: false,
      }),
    ),
  ];
  return matches.slice(0, OPEN_DAY_MATCH_LIMIT);
}

/** The open business day the list leaves out, read with the request's scope. */
async function loadOpenDay(
  orgId: string,
  storeId: string,
  q: string | undefined,
  scope: CompletedDaysScope,
): Promise<OpenDayResponse> {
  const [finalizing, todayOrderCount, matches] = await Promise.all([
    isStoreFinalizing(orgId, storeId, scope),
    countOpenDayOrders(orgId, storeId, scope),
    findOpenDayMatches(orgId, storeId, q, scope),
  ]);
  return {
    businessDate: scope.openBusinessDate,
    lastCompletedBusinessDate: scope.lastCompletedBusinessDate,
    finalizing,
    todayOrderCount,
    matches,
  };
}

// The list service accepts any positive page size for internal paging; the
// route's Zod schema (TABLE_PER_PAGE_OPTIONS) is the wire-level perPage
// whitelist, so a validated ListOrdersQuery is always assignable here.
type OrderListParams = Omit<ListOrdersQuery, 'perPage'> & { perPage: number };

/**
 * One page of the orders list, its total and both tab counts, all on completed business
 * days, plus the open day those leave out (`openDay`, read with the same scope). `now` is
 * the clock the completed-days boundary is read from; routes never pass it (tests pin the
 * boundary with it).
 */
export async function listOrders(
  orgId: string,
  storeId: string,
  filters: OrderListParams,
  now: Date = new Date(),
): Promise<OrderListResult> {
  await ensureStoreInOrg(orgId, storeId);

  const scope = completedDaysScope(now);
  const where = buildOrderListWhere(orgId, storeId, filters, scope);
  const baseWhere = buildOrderListWhere(
    orgId,
    storeId,
    { ...filters, costStatus: undefined },
    scope,
  );
  const skip = (filters.page - 1) * filters.perPage;

  const [rows, total, calculatedCount, excludedCount, openDay] = await Promise.all([
    fetchOrderListRows(orgId, storeId, where, filters.sort, skip, filters.perPage),
    prisma.order.count({ where }),
    // Tabs count from the exclusion stamp (decision 3): calculated = not stamped,
    // excluded = stamped — honoring the sibling filters but ignoring costStatus.
    prisma.order.count({ where: { ...baseWhere, profitExcludedAt: null } }),
    prisma.order.count({ where: { ...baseWhere, profitExcludedAt: { not: null } } }),
    loadOpenDay(orgId, storeId, filters.q, scope),
  ]);

  // A row whose stored issues cannot be read keeps the page up; the request logs its
  // failures once ([profit-read], with the failed count).
  const failures = createRequestFailureLog({ surface: 'order-list', organizationId: orgId });
  const data: OrderListItemResponse[] = rows.map((row) => toOrderListItem(row, failures));
  failures.flush();

  return {
    data,
    total,
    counts: { calculated: calculatedCount, excluded: excludedCount },
    openDay,
  };
}

/** The existing AND conditions of a where, normalized to an array to extend. */
function whereAndConditions(where: Prisma.OrderWhereInput): Prisma.OrderWhereInput[] {
  if (Array.isArray(where.AND)) return where.AND;
  if (where.AND === undefined) return [];
  return [where.AND];
}

/**
 * Filter-aware KPI aggregation for the orders page header. Honors the same
 * filters as listOrders (no pagination/sort). Revenue, net profit and the loss
 * rate read the best-known statements (decisions 1 + 4); a non-cancelled order
 * with no best-known statement contributes its own sale_gross as the revenue
 * fallback. Four aggregates run in parallel. Like the list, it covers completed
 * business days only; `now` is the clock that boundary is read from (routes never pass it).
 */
export async function getOrdersSummary(
  orgId: string,
  storeId: string,
  filters: OrderSummaryQuery,
  now: Date = new Date(),
): Promise<OrderSummaryResult> {
  await ensureStoreInOrg(orgId, storeId);
  const where = buildOrderListWhere(orgId, storeId, filters, completedDaysScope(now));

  const bestKnownStatementWhere: Prisma.OrderProfitStatementWhereInput = {
    view: ProfitStatementView.BEST_KNOWN,
    organizationId: orgId,
    storeId,
    order: { is: where },
  };

  // Revenue fallback: orders in scope that are not cancelled and have no
  // best-known statement contribute their own sale_gross (decision 4). The
  // extra conditions go into AND so the status/costStatus filters still apply.
  // The writer persists an order's ESTIMATE and BEST_KNOWN statements together in
  // one transaction, so an order with an estimate but no best-known statement can
  // never exist: "no best-known statement" means "no statement at all", so this
  // fallback and the best-known aggregate partition the orders exactly once. The
  // none filter carries storeId too, matching segment 1's aggregate predicate.
  const fallbackRevenueWhere: Prisma.OrderWhereInput = {
    ...where,
    AND: [
      ...whereAndConditions(where),
      { status: { not: OrderStatus.CANCELLED } },
      {
        profitStatements: {
          none: { view: ProfitStatementView.BEST_KNOWN, organizationId: orgId, storeId },
        },
      },
    ],
  };

  // Loss-rate denominator: the in-scope orders that have a profit -- a best-known
  // statement with a net profit that is not cancelled. A cancelled order is not a sale
  // (rule B5), and an order with no profit (excluded, not computable, or no statement
  // yet) does not enter the rate. The same best-known where keeps the organizationId +
  // storeId scope.
  // Loss-rate numerator: the same filter plus a negative net profit, so the count is a
  // subset of the denominator. A cancellation is not in the rate (rule B5): a penalized
  // cancellation shows in the `lossOnly` list but does not enter the loss count.
  const [totalCount, aggregate, lossCount, fallbackRevenue] = await Promise.all([
    prisma.orderProfitStatement.count({
      where: {
        ...bestKnownStatementWhere,
        netProfit: { not: null },
        status: { not: ProfitStatus.CANCELLED },
      },
    }),
    prisma.orderProfitStatement.aggregate({
      where: bestKnownStatementWhere,
      _sum: { saleGross: true, netProfit: true },
      _avg: { saleMarginPct: true },
    }),
    prisma.orderProfitStatement.count({
      where: {
        ...bestKnownStatementWhere,
        netProfit: { lt: 0 },
        status: { not: ProfitStatus.CANCELLED },
      },
    }),
    prisma.order.aggregate({ where: fallbackRevenueWhere, _sum: { saleGross: true } }),
  ]);

  const bestKnownRevenue = new Decimal(aggregate._sum.saleGross?.toString() ?? '0');
  const fallback = new Decimal(fallbackRevenue._sum.saleGross?.toString() ?? '0');
  const netProfit = new Decimal(aggregate._sum.netProfit?.toString() ?? '0');
  const avgMargin = aggregate._avg.saleMarginPct;

  const pct = totalCount === 0 ? new Decimal(0) : new Decimal(lossCount).div(totalCount).mul(100);

  return {
    totalRevenueGross: bestKnownRevenue.add(fallback).toString(),
    netProfitGross: netProfit.toString(),
    // Round the averaged margin to the stored column scale (4 decimals, half-up) so
    // the aggregate reads the same scale as every per-statement margin the list shows.
    avgMarginPct:
      avgMargin === null ? null : roundPercent(new Decimal(avgMargin.toString())).toString(),
    lossOrderRate: { lossCount, totalCount, pct: pct.toString() },
  };
}

/**
 * The statement columns the order detail reads: the list projection's fields plus the
 * breakdown totals and the stored issues. A superset of STATEMENT_LIST_SELECT, so the
 * same rows feed both toStatementPair (the profit fields) and statementTotalsFromRow
 * (the breakdown totals). Store-scoped reads filter these by organizationId + storeId.
 */
const DETAIL_STATEMENT_SELECT = {
  view: true,
  status: true,
  reconciliationStatus: true,
  issues: true,
  ...STORED_STATEMENT_TOTALS_SELECT,
} as const satisfies Prisma.OrderProfitStatementSelect;

type DetailStatementRow = Prisma.OrderProfitStatementGetPayload<{
  select: typeof DETAIL_STATEMENT_SELECT;
}>;

/** The two view selections and the best-known issues an order's item values read. */
interface OrderProfitLineContext {
  readonly bestKnownLines: readonly ProfitLine[];
  readonly estimateLines: readonly ProfitLine[];
  readonly issues: readonly ProfitIssue[];
  /**
   * The items' shares of the per-order expenses when the profit was computed in the request;
   * null when it is stored, and the shares are then read next to the stored lines.
   */
  readonly computedPerOrderShares: readonly PerOrderExpenseShare[] | null;
}

/**
 * Everything the order detail needs from the profit layer: the profit fields
 * (reconciliation status, estimated / settled net profit), the best-known breakdown,
 * and the per-item line context. lineContext is null when the profit part is empty: a
 * platform the engine cannot compute, a corrupt stored line (or statement) that the
 * stored path cannot rebuild, or a failed in-request computation. Every item then takes
 * the all-null EMPTY_ITEM_PROFIT_VALUES, commission amounts included.
 *
 * profitBlockers come from the best-known view's status and its raw issues (the same rule
 * the orders list row applies to its stored statement); empty with the profit part.
 */
interface OrderProfitDetail {
  readonly fields: OrderProfitFields;
  readonly profitBreakdown: StatementBreakdown | null;
  readonly lineContext: OrderProfitLineContext | null;
  readonly profitBlockers: ProfitBlocker[];
}

/** The all-null item values for an order whose profit part is empty (no line context). */
const EMPTY_ITEM_PROFIT_VALUES: ItemProfitValues = {
  unitCostGross: null,
  unitCostVatRate: null,
  commissionGross: null,
  commissionRate: null,
  commissionVatRate: null,
  estimatedCommissionGross: null,
  settledCommissionGross: null,
  refundedCommissionGross: null,
};

/**
 * Projects an in-request computed statement into the list-row shape orderProfitFields
 * reads, rounding the two margins to the stored column scale exactly as the writer
 * would, so the computed path reports the same fields a stored row would.
 */
function statementListRowFromStatement(statement: ProfitStatement): StatementListRow {
  return {
    view: statement.view,
    status: statement.status,
    saleGross: statement.saleGross,
    vatOutput: statement.vat.output,
    netProfit: statement.netProfit,
    saleMarginPct: statement.saleMarginPct === null ? null : roundPercent(statement.saleMarginPct),
    costMarkupPct: statement.costMarkupPct === null ? null : roundPercent(statement.costMarkupPct),
    reconciliationStatus: statement.reconciliationStatus,
    // The issues in their stored JSON shape, as the writer would persist them.
    issues: statement.issues.map(({ code, orderItemId, detail }) => ({
      code,
      orderItemId,
      detail,
    })),
  };
}

/** The empty-profit detail: fields with no statement, a null breakdown and no line
 *  context. The shared result both the unsupported-platform path and the corrupt-stored
 *  fallback return, so the page opens with an empty profit section. */
function emptyOrderProfitDetail(order: {
  readonly status: OrderStatus;
  readonly saleGross: Prisma.Decimal | null;
  readonly saleVat: Prisma.Decimal | null;
}): OrderProfitDetail {
  return {
    fields: orderProfitFields({
      pair: { estimate: null, bestKnown: null },
      orderStatus: order.status,
      orderSaleGross: order.saleGross,
      orderSaleVat: order.saleVat,
    }),
    profitBreakdown: null,
    lineContext: null,
    profitBlockers: [],
  };
}

/**
 * Loads the order's profit detail from its two stored statements and lines, or computes
 * it in the request when no best-known statement is stored yet (decision 8). The writer
 * persists the estimate and best-known views together, so a missing best-known row means
 * no statement at all; computeParcelProfit then produces both views read-only. Only an
 * UnsupportedPlatformError is expected from it (a platform the engine cannot compute):
 * the detail then keeps its profit fields empty and its breakdown null.
 *
 * The stored path rebuilds engine values from the persisted rows, which throws on a
 * corrupt row (a malformed line `inputs`/`issues`, a half-set external record, a level
 * conflict). One such row must not 500 the page: on any stored-derivation failure this
 * logs at error level and returns the same empty-profit result, so the order, its items
 * and claims still open (owner decision 2026-11-04). Every query filters organizationId
 * + storeId (tenant defense).
 */
async function loadOrderProfitDetail(
  orgId: string,
  storeId: string,
  order: {
    readonly id: string;
    readonly status: OrderStatus;
    readonly saleGross: Prisma.Decimal | null;
    readonly saleVat: Prisma.Decimal | null;
  },
): Promise<OrderProfitDetail> {
  const statements = await prisma.orderProfitStatement.findMany({
    where: { organizationId: orgId, storeId, orderId: order.id },
    select: DETAIL_STATEMENT_SELECT,
  });

  let bestKnownRow: DetailStatementRow | null = null;
  for (const statement of statements) {
    if (statement.view === ProfitStatementView.BEST_KNOWN) {
      bestKnownRow = statement;
    }
  }

  if (bestKnownRow !== null) {
    // Stored path: rebuild the detail from the persisted statements and lines. A single
    // corrupt stored row throws here; log it and open with an empty profit section
    // rather than 500 the whole response (owner decision 2026-11-04).
    try {
      const linesByOrder = await loadOrderProfitLines(prisma, {
        organizationId: orgId,
        storeId,
        orderIds: [order.id],
      });
      const lines = linesByOrder.get(order.id) ?? [];
      const fields = orderProfitFields({
        pair: toStatementPair(statements),
        orderStatus: order.status,
        orderSaleGross: order.saleGross,
        orderSaleVat: order.saleVat,
      });
      const lineContext: OrderProfitLineContext = {
        bestKnownLines: selectLines(lines, 'BEST_KNOWN'),
        estimateLines: selectLines(lines, 'ESTIMATE'),
        issues: parseStoredIssues(bestKnownRow.issues),
        computedPerOrderShares: null,
      };
      const profitBreakdown = buildStatementBreakdown({
        totals: statementTotalsFromRow(bestKnownRow),
        selectedLines: lineContext.bestKnownLines,
      });
      return {
        fields,
        profitBreakdown,
        lineContext,
        profitBlockers: profitBlockers({
          status: bestKnownRow.status,
          issues: lineContext.issues,
        }),
      };
    } catch (err) {
      logProfitReadFailure({
        surface: 'order-detail',
        organizationId: orgId,
        orderId: order.id,
        err,
      });
      return emptyOrderProfitDetail(order);
    }
  }

  // No best-known statement stored yet: compute read-only in the request (owner decision
  // 2026-11-04 / decision 8). computeParcelProfitForRead returns null -- no profit at all
  // -- for a platform the engine cannot compute and for any computation failure (the
  // latter is logged), so the detail still opens with an empty profit section.
  const computed = await computeParcelProfitForRead({
    organizationId: orgId,
    orderId: order.id,
    surface: 'order-detail',
  });
  if (computed === null) {
    return emptyOrderProfitDetail(order);
  }

  const computedFields = orderProfitFields({
    pair: {
      estimate: statementListRowFromStatement(computed.estimate),
      bestKnown: statementListRowFromStatement(computed.bestKnown),
    },
    orderStatus: order.status,
    orderSaleGross: order.saleGross,
    orderSaleVat: order.saleVat,
  });
  // Sale parity: the top-level sale and its VAT must read the same values the orders
  // list row does. The list has no stored best-known statement for this order yet, so it
  // shows the order's own sale and VAT (0 for a cancelled order) -- never the in-request
  // computed statement's, which can differ (e.g. after an accepted return) and belong
  // only to the breakdown below. Derive them exactly as the list does: orderProfitFields
  // over an empty statement pair.
  const listFields = orderProfitFields({
    pair: { estimate: null, bestKnown: null },
    orderStatus: order.status,
    orderSaleGross: order.saleGross,
    orderSaleVat: order.saleVat,
  });
  const profitBreakdown = buildStatementBreakdown({
    totals: statementTotalsFromStatement(computed.bestKnown),
    selectedLines: computed.bestKnown.selectedLines,
  });
  return {
    fields: { ...computedFields, saleGross: listFields.saleGross, saleVat: listFields.saleVat },
    profitBreakdown,
    lineContext: {
      bestKnownLines: computed.bestKnown.selectedLines,
      estimateLines: computed.estimate.selectedLines,
      issues: computed.bestKnown.issues,
      computedPerOrderShares: perOrderSharesOf(computed.lines, computed.allocations),
    },
    profitBlockers: profitBlockers(computed.bestKnown),
  };
}

/**
 * Lists what each item of the order cost, component by component, by order item id. Null when
 * the profit part is empty.
 *
 * The components are extra detail next to the item's figures, so a failure here (a query, a
 * line that names an impossible version) is logged and returns null: the profit breakdown and
 * the other item figures stay. Every query filters organizationId + storeId (tenant defense).
 */
async function loadOrderCostComponents(params: {
  readonly organizationId: string;
  readonly storeId: string;
  readonly orderId: string;
  readonly orderItemIds: readonly string[];
  readonly lineContext: OrderProfitLineContext | null;
}): Promise<ReadonlyMap<string, OrderItemCostComponents> | null> {
  const { organizationId, storeId, orderId, orderItemIds, lineContext } = params;
  if (lineContext === null) {
    return null;
  }

  try {
    const perOrderShares =
      lineContext.computedPerOrderShares ??
      (await loadOrderPerOrderShares(prisma, { organizationId, storeId, orderId }));
    const componentsByItemId = new Map(
      orderItemIds.map((orderItemId) => [
        orderItemId,
        itemCostComponents({
          orderItemId,
          bestKnownLines: lineContext.bestKnownLines,
          estimateLines: lineContext.estimateLines,
          perOrderShares,
          issues: lineContext.issues,
        }),
      ]),
    );
    const nameByVersionId = await loadCostVersionNames({
      organizationId,
      storeId,
      versionIds: [...componentsByItemId.values()].flatMap(costVersionIdsOf),
    });
    return new Map(
      [...componentsByItemId].map(([orderItemId, components]) => [
        orderItemId,
        withCostNames(components, nameByVersionId),
      ]),
    );
  } catch (err) {
    logProfitReadFailure({
      surface: 'order-detail-cost-components',
      organizationId,
      orderId,
      err,
    });
    return null;
  }
}

/** The cost versions an item's components name; a line without one contributes nothing. */
function costVersionIdsOf(components: ItemCostComponents): string[] {
  return [
    ...components.purchase,
    ...components.perUnitExtras,
    ...components.perOrderExpenses,
  ].flatMap(({ versionId }) => (versionId === null ? [] : [versionId]));
}

/**
 * The names the given cost versions carry, by version id. The name in the version is the one
 * the seller saw when the cost was fixed, so it is read instead of the profile's name today. A
 * quick amount has no name, and a version of another organization or store is not found:
 * neither has an entry.
 */
async function loadCostVersionNames(params: {
  readonly organizationId: string;
  readonly storeId: string;
  readonly versionIds: readonly string[];
}): Promise<ReadonlyMap<string, string>> {
  const { organizationId, storeId, versionIds } = params;
  if (versionIds.length === 0) {
    return new Map();
  }
  const versions = await prisma.costProfileVersion.findMany({
    where: { id: { in: [...new Set(versionIds)] }, organizationId, profile: { storeId } },
    select: { id: true, name: true },
  });
  return new Map(
    versions.flatMap(({ id, name }): [string, string][] => (name === null ? [] : [[id, name]])),
  );
}

/** Puts the names on an item's components, the shape the API returns. */
function withCostNames(
  components: ItemCostComponents,
  nameByVersionId: ReadonlyMap<string, string>,
): OrderItemCostComponents {
  const nameOf = (versionId: string | null): string | null =>
    versionId === null ? null : (nameByVersionId.get(versionId) ?? null);
  const withName = (component: CostComponent) => ({
    ...component,
    name: component.quickAmount ? null : nameOf(component.versionId),
  });

  return {
    purchase: components.purchase.map(withName),
    perUnitExtras: components.perUnitExtras.map(withName),
    perOrderExpenses: components.perOrderExpenses.map((expense) => ({
      ...expense,
      name: nameOf(expense.versionId),
    })),
    returned: components.returned,
    totalGross: components.totalGross,
  };
}

export async function getOrderById(
  orgId: string,
  storeId: string,
  orderId: string,
): Promise<OrderDetailResponse> {
  await ensureStoreInOrg(orgId, storeId);

  const row = await prisma.order.findFirst({
    where: { id: orderId, organizationId: orgId, storeId },
    include: {
      store: { select: { id: true, name: true, platform: true } },
      items: {
        orderBy: { id: 'asc' },
        include: {
          productVariant: {
            select: {
              id: true,
              barcode: true,
              stockCode: true,
              product: {
                select: {
                  title: true,
                  imageUrls: true,
                },
              },
            },
          },
        },
      },
      claims: {
        orderBy: { claimDate: 'asc' },
        include: {
          items: { orderBy: { id: 'asc' } },
        },
      },
    },
  });

  if (row === null) {
    throw new NotFoundError('Order', orderId);
  }

  // vendorMissing: unmatched lines (productVariantId null) whose barcode is a
  // confirmed catalog gap — the seller should see "Trendyol kataloğunda yok"
  // rather than "eşleşme bekliyor". Backend derives it (the frontend never
  // computes it); meaningful only for unmatched lines, false for matched ones.
  // One batched query over the distinct unmatched barcodes — no N+1.
  const vendorMissingBarcodes = await resolveVendorMissingBarcodes(
    orgId,
    storeId,
    row.items.flatMap((item) =>
      item.productVariant === null && item.barcode !== null ? [item.barcode] : [],
    ),
  );

  // The profit fields, the breakdown and the per-item cost/commission values all read
  // the order's profit statements and lines (decisions 1, 6-8). When no best-known
  // statement is stored yet, loadOrderProfitDetail computes them read-only in the
  // request.
  const profit = await loadOrderProfitDetail(orgId, storeId, row);
  const costComponentsByItemId = await loadOrderCostComponents({
    organizationId: orgId,
    storeId,
    orderId: row.id,
    orderItemIds: row.items.map((item) => item.id),
    lineContext: profit.lineContext,
  });

  return {
    id: row.id,
    organizationId: row.organizationId,
    storeId: row.storeId,
    store: {
      id: row.store.id,
      name: row.store.name,
      platform: row.store.platform,
    },

    platformOrderId: row.platformOrderId,
    platformOrderNumber: row.platformOrderNumber,

    orderDate: row.orderDate.toISOString(),
    status: row.status,

    agreedDeliveryDate: row.agreedDeliveryDate?.toISOString() ?? null,
    actualDeliveryDate: row.actualDeliveryDate?.toISOString() ?? null,
    deliveredOnTime: row.deliveredOnTime,
    fastDelivery: row.fastDelivery,
    isExportSale: row.isExportSale,

    // Sale parity: the detail's top-level sale reads the same profit field the list row
    // does (best-known sale, else the order's sale, '0' for a cancelled order with no
    // statement), so an order with a return never shows two different sale figures.
    saleGross: profit.fields.saleGross,
    saleVat: profit.fields.saleVat,
    listGross: row.listGross?.toString() ?? null,
    estimatedNetProfit: profit.fields.estimatedNetProfit,
    settledNetProfit: profit.fields.settledNetProfit,
    profitBreakdown: profit.profitBreakdown,
    // The best-known statement's issues that still apply to its selected lines (a
    // warning an actual made moot is dropped; see visibleProfitIssues); none without a
    // line context.
    profitIssues:
      profit.lineContext === null
        ? []
        : visibleProfitIssues(profit.lineContext.issues, profit.lineContext.bestKnownLines).map(
            ({ code, orderItemId, detail }) => ({ code, orderItemId, detail }),
          ),
    // Why the profit is not computable: the best-known view's blocking issues while its
    // status is NOT_COMPUTABLE, else none (the same rule as the orders list row).
    profitBlockers: profit.profitBlockers,
    promotionDisplays: toPromotionDisplays(row.promotionDisplays),

    profitExcludedAt: row.profitExcludedAt?.toISOString() ?? null,
    profitExclusionReason: row.profitExclusionReason,

    reconciliationStatus: profit.fields.reconciliationStatus,

    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),

    items: row.items.map((item) => {
      // Cost and commission figures come from the profit lines alone (decision 7). An
      // empty profit part (no line context) leaves every figure null.
      const lineContext = profit.lineContext;
      const values =
        lineContext === null
          ? EMPTY_ITEM_PROFIT_VALUES
          : itemProfitValues({
              orderItemId: item.id,
              quantity: item.quantity,
              bestKnownLines: lineContext.bestKnownLines,
              estimateLines: lineContext.estimateLines,
              issues: lineContext.issues,
            });
      return {
        id: item.id,
        quantity: item.quantity,
        lineSaleGross: item.lineSaleGross.toString(),
        saleVatRate: item.saleVatRate.toString(),
        lineSellerDiscountGross: item.lineSellerDiscountGross.toString(),
        // itemProfitValues decides the two amounts: null while a MISSING_COMMISSION_RATE
        // issue leaves the item's commission unknown, '0.00' when the lines carry none (a
        // cancelled order, an item that was not returned). Without a line context the
        // profit part is empty and every figure is null. The two rates are informational
        // and stay null when no line supplies them.
        commissionGross: values.commissionGross,
        commissionRate: values.commissionRate,
        commissionVatRate: values.commissionVatRate,
        refundedCommissionGross: values.refundedCommissionGross,
        estimatedCommissionGross: values.estimatedCommissionGross,
        settledCommissionGross: values.settledCommissionGross,
        unitCostSnapshotGross: values.unitCostGross,
        unitCostSnapshotVatRate: values.unitCostVatRate,
        costComponents: costComponentsByItemId?.get(item.id) ?? null,
        barcode: item.barcode,
        // Only an unmatched line (no variant) with a confirmed catalog gap is true;
        // matched lines are always false.
        vendorMissing:
          item.productVariant === null &&
          item.barcode !== null &&
          vendorMissingBarcodes.has(item.barcode),
        variant:
          item.productVariant === null
            ? null
            : {
                id: item.productVariant.id,
                barcode: item.productVariant.barcode,
                productName: item.productVariant.product.title,
                productImageUrl: item.productVariant.product.imageUrls[0] ?? null,
                marketplaceProductCode: item.productVariant.stockCode,
              },
      };
    }),

    claims: row.claims.map((claim) => ({
      id: claim.id,
      marketplaceClaimId: claim.marketplaceClaimId,
      claimDate: claim.claimDate.toISOString(),
      cargoProviderName: claim.cargoProviderName,
      cargoTrackingNumber: claim.cargoTrackingNumber?.toString() ?? null,
      resolved: claim.resolved,
      items: claim.items.map((item) => ({
        id: item.id,
        orderItemId: item.orderItemId,
        reasonCode: item.reasonCode,
        reasonName: item.reasonName,
        status: item.status,
        acceptedBySeller: item.acceptedBySeller,
        resolved: item.resolved,
      })),
    })),
  };
}
