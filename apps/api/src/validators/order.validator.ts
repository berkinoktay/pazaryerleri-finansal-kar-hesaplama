import { z } from '@hono/zod-openapi';

import {
  OrderStatus,
  Platform,
  ProfitExclusionReason,
  ProfitIssueCode,
  ReconciliationStatus,
} from '@pazarsync/db/enums';

import { TableMetaSchema, TablePaginationQuerySchema } from '../openapi';
import { businessDateQueryParam } from './business-date.validator';

// ─── Domain enums (wire-shape) ────────────────────────────────────────────

const OrderStatusSchema = z.enum(OrderStatus).openapi({
  description:
    'Lifecycle state echoed from the marketplace. PENDING/PROCESSING precede SHIPPED; ' +
    'CANCELLED and RETURNED are terminal. DELIVERED is the gate for the settlement cycle.',
  example: 'DELIVERED',
});

const ReconciliationStatusSchema = z.enum(ReconciliationStatus).openapi({
  description:
    "Settlement progression, read from the order's best-known profit statement; NOT_SETTLED when " +
    'the order has no statement yet. NOT_SETTLED = no settlement applied, PARTIALLY_SETTLED = ' +
    'settlement started, FULLY_SETTLED = settlement fully reconciled.',
  example: 'PARTIALLY_SETTLED',
});

const PlatformSchema = z.enum(Platform).openapi({
  description: 'Marketplace platform of the parent store.',
  example: 'TRENDYOL',
});

// ─── List query ────────────────────────────────────────────────────────────

/**
 * Sort keys for the orders list. The default (`-orderDate`) preserves the
 * historical fixed ordering (newest first). `marginPct` / `-marginPct` order by
 * the best-known profit statement's sale margin -- the only user-sortable column on
 * the table. Orders that carry a best-known statement sort by that statement's margin
 * (ascending / descending); orders without one sort last in both directions, with the
 * order id as the tiebreaker.
 */
export const ORDER_LIST_SORTS = ['-orderDate', 'marginPct', '-marginPct'] as const;
export type OrderListSort = (typeof ORDER_LIST_SORTS)[number];

/**
 * Query params for GET .../stores/{storeId}/orders. Table-based pagination
 * (page + perPage) because the orders page is a finite, page-navigable surface,
 * not an infinite-scroll feed. All filters compose via AND.
 */
export const listOrdersQuerySchema = TablePaginationQuerySchema.extend({
  status: OrderStatusSchema.optional().openapi({
    description: 'Filter by marketplace status. Omit for all statuses.',
  }),
  reconciliationStatus: ReconciliationStatusSchema.optional().openapi({
    description: 'Filter by settlement progression. Omit for all.',
  }),
  from: businessDateQueryParam(
    'Istanbul business date (YYYY-MM-DD): lists orders whose orderDate is at or after the ' +
      'start of that business day. Clamped to completed business days; today and later are ' +
      'never returned, so a from of today or later gives an empty result.',
    '2026-04-01',
  ),
  to: businessDateQueryParam(
    'Istanbul business date (YYYY-MM-DD), inclusive of that whole day: lists orders whose ' +
      'orderDate is before the end of that business day. Clamped to completed business days; ' +
      'today and later are never returned, so a to of today or later stops at the last ' +
      'completed day.',
    '2026-05-23',
  ),
  q: z.string().trim().min(1).max(120).optional().openapi({
    description: 'Substring match on platformOrderNumber or platformOrderId.',
    example: 'TY-2024',
  }),
  costStatus: z
    .enum(['calculated', 'excluded'])
    .optional()
    .openapi({
      description:
        "Filter by profit universe. 'calculated' = orders not excluded from profit " +
        "(profit_excluded_at is null); 'excluded' = orders stamped out of the profit universe " +
        '(profit_excluded_at set, cost or desi window missed - permanent). Omit for all.',
      example: 'excluded',
    }),
  lossOnly: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional()
    .openapi({
      description:
        'When true, return only orders whose best-known profit statement reports a net ' +
        'profit below zero.',
      example: 'true',
    }),
  sort: z
    .enum(ORDER_LIST_SORTS)
    .default('-orderDate')
    .openapi({
      description:
        'Sort key. Default `-orderDate` (newest first). `marginPct` / `-marginPct` order by ' +
        "the best-known profit statement's sale margin ascending / descending; orders without " +
        'a statement sort last in both directions, ties broken by id.',
      example: '-marginPct',
    }),
}).openapi('ListOrdersQuery');

export type ListOrdersQuery = z.infer<typeof listOrdersQuerySchema>;

// Summary (KPI) shares the list filters but not pagination/sort.
export type OrderSummaryQuery = Omit<ListOrdersQuery, 'page' | 'perPage' | 'sort'>;

// ─── Profit blockers ───────────────────────────────────────────────────────

// One reason the order's profit is not computable, shared by the list row and the detail.
// The backend alone decides which issue code blocks (apps/api/src/lib/profit-blockers.ts);
// the frontend renders the codes it receives and never derives them.
const ProfitBlockerSchema = z
  .object({
    code: z.enum(ProfitIssueCode).openapi({
      description:
        'A blocking profit issue code; the frontend localizes from it. Only codes that make ' +
        'the profit not computable appear here: this field is how a client learns which ' +
        'codes block.',
      example: 'CARRIER_NOT_RECOGNIZED',
    }),
    detail: z
      .string()
      .nullable()
      .openapi({
        description:
          "The issue's optional English context, with the same meaning as ProfitIssue.detail " +
          '(for CARRIER_NOT_RECOGNIZED, the carrier name as Trendyol reported it).',
        example: 'Alternative Delivery',
      }),
  })
  .openapi('ProfitBlocker', {
    description:
      "A reason the order's profit is not computable: a blocking issue of its best-known " +
      'profit statement, reduced to its code and detail.',
  });

// The list row and the detail read the same view, so they share one schema.
const ProfitBlockersSchema = z.array(ProfitBlockerSchema).openapi({
  description:
    "Why the order's profit is not computable. Filled only while the best-known profit " +
    "statement's status is NOT_COMPUTABLE: its blocking issues, one entry per distinct " +
    'code + detail (a cause named on several items is listed once), ordered by the code in ' +
    'the ProfitIssueCode enum order (not alphabetical), then by detail (null first). Empty ' +
    'for every other order: computed, excluded from profit, cancelled, or with no profit ' +
    'to read. A cargo invoice that makes the best-known profit computable empties it, even ' +
    "while the list row's estimatedNetProfit (the order-time estimate) stays null. The " +
    'list reads stored statements only, so an order with no statement yet has none there; ' +
    'the detail computes the statement in the request when none is stored, as for its ' +
    'other profit fields, and is empty when that profit cannot be read.',
});

// ─── List item ─────────────────────────────────────────────────────────────

/**
 * Compact row for the orders table. The list does not embed items/claims —
 * those land via the detail endpoint to keep payloads bounded.
 */
export const OrderListItemSchema = z
  .object({
    id: z.string().uuid(),
    platformOrderId: z.string().openapi({ example: '1234567890' }),
    platformOrderNumber: z.string().nullable().openapi({ example: 'TY-987654' }),
    orderDate: z.string().datetime().openapi({ example: '2026-04-15T14:30:00.000Z' }),
    status: OrderStatusSchema,
    reconciliationStatus: ReconciliationStatusSchema,
    // GROSS konvansiyon (2026-06-16): saleSubtotalNet/saleVatTotal → saleGross/saleVat.
    // saleGross = satış toplamı (KDV-dahil), saleVat = içindeki KDV, listGross =
    // liste fiyatı (KDV-dahil). null: OrderItem'lar henüz senkronlanmadı.
    saleGross: z
      .string()
      .nullable()
      .openapi({
        description:
          'Sale incl. VAT (decimal string), read from the best-known profit statement: its sale ' +
          "(gross sale minus sale returns). Falls back to the order's own sale when no statement " +
          'exists yet, 0 for a cancelled order without a statement, and null until OrderItems are synced.',
        example: '299.40',
      }),
    saleVat: z
      .string()
      .nullable()
      .openapi({
        description:
          'VAT contained in saleGross (decimal string), from the same source: the best-known ' +
          "profit statement's output VAT; the order's own sale VAT when no statement exists yet, " +
          '0 for a cancelled order without a statement, and null until OrderItems are synced.',
        example: '49.90',
      }),
    listGross: z.string().nullable().openapi({
      description: 'List price incl. VAT (decimal string) = saleGross + sellerDiscountGross.',
      example: '349.40',
    }),
    estimatedNetProfit: z
      .string()
      .nullable()
      .openapi({
        description:
          "Net profit from the order's estimate profit statement (decimal string). Null when the " +
          'estimate cannot be computed, the order is excluded from profit, or the order was ' +
          'cancelled without a penalty (a CANCELLED statement with a zero net profit).',
        example: '78.40',
      }),
    settledNetProfit: z
      .string()
      .nullable()
      .openapi({
        description:
          'Best-known net profit (decimal string) once settlement reconciliation has started for ' +
          'the order; null before any settlement is applied, and null for an order cancelled ' +
          'without a penalty (a CANCELLED statement with a zero net profit).',
        example: '75.10',
      }),
    // Margin is computed and persisted on the best-known profit statement; the wire serves
    // that value. The frontend only renders it (the % glyph is display-only) -- it never
    // derives it. null: no statement yet, or the sale gross denominator is 0.
    saleMarginPct: z
      .string()
      .nullable()
      .openapi({
        description:
          'Sale margin % (decimal string) from the best-known profit statement: net profit / sale ' +
          'gross * 100. Null until a statement exists or when the sale gross is 0.',
        example: '15.50',
      }),
    // ROI = net profit / total cost gross * 100, read from the best-known profit statement.
    // The frontend only renders it (the % glyph is display-only) -- it never derives it.
    // null: no cost is left on units that were not returned (or no statement yet). A micro
    // export return takes back no cost, so it never empties the ratio.
    costMarkupPct: z
      .string()
      .nullable()
      .openapi({
        description:
          'Cost markup % (ROI, decimal string) from the best-known profit statement: net profit / ' +
          'total cost gross * 100, the total including the extra expenses charged once per order. ' +
          'Null until a statement exists, and when no cost is left on units that were not ' +
          'returned, for example after a full return. A return does not take back the expenses ' +
          'charged once per order nor, on orders from the first day of the rule that a return ' +
          'takes back only the purchase cost, the per-unit extra expenses of the returned units; ' +
          'these alone are no base for the ratio. A micro export return takes back no cost, so ' +
          'such an order keeps its ratio.',
        example: '38.40',
      }),
    profitBlockers: ProfitBlockersSchema,
    // Promosyon gösterimi (spec ekleme #3): mapper'ın yakaladığı satıcı-indirimi
    // promosyon isimleri + brüt tutarları. İndirim/promosyon yoksa null. Liste
    // satırında indirimli siparişin promosyon adı küçük bir rozet/tooltip ile
    // gösterilir (frontend türetmez, render eder) — detaydaki kâr dökümüyle aynı veri.
    promotionDisplays: z
      .array(
        z.object({
          displayName: z.string().openapi({ example: 'Satıcı İndirimi' }),
          amountGross: z.string().openapi({ example: '48.01' }),
        }),
      )
      .nullable()
      .openapi({
        description:
          'Seller-discount promotion names + gross amounts captured at order intake. ' +
          'Null when there is no promotion/discount.',
      }),
    fastDelivery: z.boolean(),
    // Hızlı teslimat SLA sonucu (Bugün Kargoda avantajı): actualDeliveryDate <=
    // agreedDeliveryDate → true (zamanında, avantaj korundu), false → geç (avantaj
    // kaybı). null → henüz teslim edilmedi. fastDelivery ile birlikte SLA rozetini sürer.
    deliveredOnTime: z.boolean().nullable().openapi({
      description: 'Delivery SLA outcome: true on-time, false late, null not delivered yet.',
    }),
    isExportSale: z.boolean().openapi({
      description: 'True for an export (cross-border) sale; Trendyol micro export orders.',
    }),
    itemCount: z.number().int().nonnegative().openapi({
      description: 'Number of OrderItems on this order.',
      example: 2,
    }),
    // Kâr-dışı bilgisi liste satırında da gerekiyor: "Kâr Hesabı Dışı" sekmesinde
    // her satır kendi dışlanma sebebini + tarihini gösterir (CHECK: ikisi birlikte
    // null ya da birlikte dolu). Hesaplanan siparişlerde her ikisi de null.
    profitExcludedAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({
        description:
          'Set when the order is permanently outside the profit universe ' +
          '(cost or desi window missed). ' +
          'Irreversible — enforced by a DB trigger (spec 2026-06-12).',
        example: null,
      }),
    profitExclusionReason: z
      .enum(ProfitExclusionReason)
      .nullable()
      .openapi({
        description:
          'Why the order left the profit universe: the cost (COST_DEADLINE_MISSED, ' +
          'LATE_UNCOSTED_ARRIVAL) or the product desi (DESI_DEADLINE_MISSED, ' +
          'LATE_DESILESS_ARRIVAL) missed the order day; the cost reason wins when both ' +
          'are missing. Paired with profitExcludedAt.',
        example: null,
      }),
  })
  .openapi('OrderListItem');

export type OrderListItemResponse = z.infer<typeof OrderListItemSchema>;

// ─── Open day ──────────────────────────────────────────────────────────────

const OpenDayMatchSchema = z
  .object({
    source: z.enum(['orders', 'buffer']).openapi({
      description:
        "Where the match lives: 'orders' = a stored order (id is the order id); 'buffer' = a " +
        'live performance buffer entry still waiting to become an order (id is the buffer ' +
        "entry's id).",
      example: 'orders',
    }),
    id: z.string().uuid(),
    orderNumber: z.string().openapi({
      description: 'The marketplace order number, or the platform order id when it has none.',
      example: 'TY-987654',
    }),
    cancelled: z.boolean().openapi({
      description:
        'True only for a stored order whose status is CANCELLED; always false for a buffer entry.',
      example: false,
    }),
  })
  .openapi('OrderListOpenDayMatch', {
    description: "One of today's orders or buffer entries matching the list search (q).",
  });

export type OpenDayMatchResponse = z.infer<typeof OpenDayMatchSchema>;

export const OpenDaySchema = z
  .object({
    businessDate: z.iso.date().openapi({
      description:
        "The open (today's) Istanbul business date (YYYY-MM-DD). Its orders are not in the " +
        'list until the day ends; they are on the live performance endpoints.',
      example: '2026-05-24',
    }),
    lastCompletedBusinessDate: z.iso.date().openapi({
      description:
        'The last completed Istanbul business date (YYYY-MM-DD): the latest day the list can ' +
        'show, so the latest a date filter can usefully name.',
      example: '2026-05-23',
    }),
    finalizing: z.boolean().openapi({
      description:
        'True while a business day before today is still being closed for this store: an ' +
        'order of a completed day whose seller inputs are not final yet, a buffer entry of a ' +
        'completed day still waiting to become an order (not one that failed permanently), a ' +
        'queued day-close profit recompute, or a queued first recompute of a final completed-day ' +
        'order that has no figures yet (a queue row that keeps failing stops counting after a ' +
        'few attempts). Profit figures of the completed days can still ' +
        'change while it is true. Describes the store, so it ignores every list filter.',
      example: false,
    }),
    todayOrderCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        description:
          "Today's orders of the store that the list leaves out: stored orders of the open " +
          'business day, cancelled ones included (live performance lists those on its ' +
          'cancelled tab), plus buffer entries of the open business day. Ignores every list ' +
          'filter.',
        example: 4,
      }),
    matches: z.array(OpenDayMatchSchema).openapi({
      description:
        "Today's orders and buffer entries matching q, which the list does not return as " +
        'rows: a short list capped by the server, stored orders first (newest first), then ' +
        'buffer entries. Only q applies; the other list filters do not. Empty without q.',
    }),
  })
  .openapi('OrderListOpenDay', {
    description:
      "The open (today's) business day of the store, which the orders list leaves out: its " +
      'dates, whether a completed day is still being closed, how many orders today has so ' +
      'far, and the search matches among them.',
  });

export type OpenDayResponse = z.infer<typeof OpenDaySchema>;

export const ListOrdersResponseSchema = z
  .object({
    data: z.array(OrderListItemSchema),
    pagination: TableMetaSchema,
    counts: z
      .object({
        calculated: z.number().int().nonnegative().openapi({
          description: 'Count of orders not excluded from profit (profit_excluded_at is null).',
        }),
        excluded: z.number().int().nonnegative().openapi({
          description: 'Count of profit-excluded orders (profit_excluded_at set - permanent).',
        }),
      })
      .openapi({
        description:
          'Profit-universe segment totals. Honor the sibling filters (status/recon/date/q) but ' +
          'ignore costStatus, so each tab shows its true count regardless of the active segment.',
      }),
    openDay: OpenDaySchema,
  })
  .openapi('ListOrdersResponse');

// ─── Summary (KPI) ────────────────────────────────────────────────────────

export const OrderSummaryResponseSchema = z
  .object({
    totalRevenueGross: z.string().openapi({
      description:
        'Total revenue (sale incl. VAT, decimal string) over the filtered orders, summed from ' +
        'their best-known profit statements; an order with no statement contributes its own sale ' +
        '(a cancelled order contributes nothing). Profit-excluded orders still count toward revenue.',
    }),
    netProfitGross: z.string().openapi({
      description:
        'Total net profit (decimal string) over the filtered orders, summed from their best-known ' +
        'profit statements. Orders excluded from profit never contribute.',
    }),
    avgMarginPct: z
      .string()
      .nullable()
      .openapi({
        description:
          "Average sale margin % (decimal string) across the filtered orders' best-known profit " +
          'statements, rounded to 4 decimals; null when no order has a statement.',
      }),
    lossOrderRate: z
      .object({
        lossCount: z.number().int().nonnegative(),
        totalCount: z.number().int().nonnegative(),
        pct: z.string().openapi({ description: 'lossCount / totalCount * 100 (decimal string).' }),
      })
      .openapi({
        description:
          'Share of filtered orders whose best-known profit statement reports a negative net ' +
          'profit. Both counts take the same statements: best-known, with a computed net ' +
          'profit, status not CANCELLED (a cancellation never enters the rate). lossCount ' +
          'is the negative ones, totalCount all of them; a filtered order without such a ' +
          'statement counts in neither.',
      }),
  })
  .openapi('OrderSummaryResponse');

// ─── Detail: nested shapes ────────────────────────────────────────────────

const OrderItemVariantSchema = z
  .object({
    id: z.string().uuid(),
    barcode: z.string().nullable().openapi({ example: '8690000000000' }),
    productName: z.string().openapi({ example: 'Yetişkin tişört — siyah, M' }),
    productImageUrl: z.string().url().nullable().openapi({ example: null }),
    marketplaceProductCode: z.string().nullable().openapi({ example: 'SKU-XYZ-M' }),
  })
  .openapi('OrderItemVariant');

const costComponentNameField = z
  .string()
  .nullable()
  .openapi({
    description:
      'The name the cost profile had in the version that priced the order; a rename after the ' +
      "order's business day does not change it. Null for a quick amount, which has no name, and " +
      'when the version is unknown.',
    example: 'Hediye paketi',
  });

const costComponentVersionIdField = z
  .string()
  .uuid()
  .nullable()
  .openapi({
    description:
      'The cost profile version that priced the component; null when the profit line does not ' +
      'record one.',
  });

const costComponentVatRateField = z.string().nullable().openapi({
  description: 'VAT rate % of the component (decimal string); null when the line has none.',
  example: '20',
});

const OrderItemCostComponentSchema = z
  .object({
    name: costComponentNameField,
    versionId: costComponentVersionIdField,
    quickAmount: z.boolean().openapi({
      description:
        'True for a purchase amount typed on the product instead of a named cost profile. It ' +
        'stays true on an earlier order after the amount is turned into a profile.',
      example: false,
    }),
    unitAmountGross: z
      .string()
      .nullable()
      .openapi({
        description:
          'The amount of one piece incl. VAT (decimal string); null when the profit line does not ' +
          'record it.',
        example: '4.50',
      }),
    linkQuantity: z.number().int().positive().nullable().openapi({
      description:
        'How many pieces one ordered unit contains; null when the profit line does not record it.',
      example: 10,
    }),
    vatRatePct: costComponentVatRateField,
    totalGross: z.string().openapi({
      description:
        "The cost of the item's whole ordered quantity incl. VAT (decimal string), before any " +
        "return; '0.00' for a cost whose amount is zero.",
      example: '90.00',
    }),
    returnedGross: z
      .string()
      .nullable()
      .openapi({
        description:
          "What a return took back from this component incl. VAT (decimal string); '0.00' when " +
          'nothing, null when the return is known only for the whole item (see returned).',
        example: '45.00',
      }),
  })
  .openapi('OrderItemCostComponent');

const OrderItemPerOrderCostComponentSchema = z
  .object({
    name: costComponentNameField,
    versionId: costComponentVersionIdField,
    orderAmountGross: z.string().openapi({
      description: 'The expense of the whole order incl. VAT (decimal string).',
      example: '4.00',
    }),
    vatRatePct: costComponentVatRateField,
    shareGross: z
      .string()
      .nullable()
      .openapi({
        description:
          "This item's share of the expense incl. VAT (decimal string), as it was stored; null " +
          'when the share is unknown.',
        example: '2.00',
      }),
    sharedByItemCount: z.number().int().positive().nullable().openapi({
      description:
        'How many items of the order the expense is shared over; null when the shares are unknown.',
      example: 2,
    }),
  })
  .openapi('OrderItemPerOrderCostComponent');

const OrderItemCostComponentsSchema = z
  .object({
    purchase: z.array(OrderItemCostComponentSchema).openapi({
      description:
        'The purchase costs of the item; empty when it has none or none was charged (e.g. a ' +
        'cancelled order).',
    }),
    perUnitExtras: z.array(OrderItemCostComponentSchema).openapi({
      description: 'The extra expenses charged for every unit sold.',
    }),
    perOrderExpenses: z.array(OrderItemPerOrderCostComponentSchema).openapi({
      description:
        "The extra expenses charged once for the whole order, each with this item's share. An " +
        'order from before an expense could be charged per order lists it under perUnitExtras, ' +
        'as it was charged.',
    }),
    returned: z
      .object({
        gross: z.string().openapi({
          description:
            'The cost an accepted return took back from the item incl. VAT (decimal string).',
          example: '45.00',
        }),
        purchaseCostOnly: z.boolean().openapi({
          description:
            'True when the return took back only the purchase cost; false when it took back ' +
            'every per-unit cost, or nothing.',
          example: true,
        }),
        quantity: z.number().int().positive().nullable().openapi({
          description: 'The returned units; null when they are unknown.',
          example: 1,
        }),
      })
      .nullable()
      .openapi({
        description:
          'What an accepted return took back; null when the item has no accepted return, or when ' +
          'what it took back is unknown because the purchase cost is missing.',
      }),
    totalGross: z
      .string()
      .nullable()
      .openapi({
        description:
          "What the item adds to the order's cost incl. VAT (decimal string): its components and " +
          "shares less what a return took back. When no item's is null they add up to " +
          'profitBreakdown.costGross. Null when the purchase cost of the item is missing or a ' +
          'share is unknown.',
        example: '49.00',
      }),
  })
  .openapi('OrderItemCostComponents');

export type OrderItemCostComponents = z.infer<typeof OrderItemCostComponentsSchema>;

const OrderItemDetailSchema = z
  .object({
    id: z.string().uuid(),
    quantity: z.number().int().positive(),
    // GROSS konvansiyon (2026-06-16): tüm para değerleri KDV-dahil; net türetilir
    // (gross × 100/(100+rate)). Satır toplamlarıdır (×quantity), birim değil.
    // Satış (gross + KDV oranı).
    lineSaleGross: z
      .string()
      .openapi({ description: 'Line sale total incl. VAT (decimal string).' }),
    saleVatRate: z.string().openapi({ description: 'Sale VAT rate %, decimal string.' }),
    lineSellerDiscountGross: z
      .string()
      .openapi({ description: 'Seller discount incl. VAT (decimal string).' }),
    // Commission (gross + rates) from the profit lines.
    commissionGross: z
      .string()
      .nullable()
      .openapi({
        description:
          "Commission incl. VAT (decimal string), from the order's best-known COMMISSION lines; " +
          'null when the profit part is empty (a platform the engine cannot compute, a corrupt ' +
          'stored line, or a failed in-request computation) or a MISSING_COMMISSION_RATE issue ' +
          "covers the item and no line supplies the commission; '0.00' when the profit lines " +
          'carry none (e.g. a cancelled order).',
      }),
    commissionRate: z
      .string()
      .nullable()
      .openapi({
        description:
          "Commission rate % (decimal string) from the order's profit lines; null when no line " +
          'supplies it.',
      }),
    commissionVatRate: z
      .string()
      .nullable()
      .openapi({
        description:
          'Commission VAT rate % (decimal string) from the same profit line; null when no line ' +
          'supplies it.',
      }),
    refundedCommissionGross: z
      .string()
      .nullable()
      .openapi({
        description:
          'Refunded commission incl. VAT (decimal string), from the best-known COMMISSION_REFUND ' +
          'lines; null when the profit part is empty (a platform the engine cannot compute, a ' +
          'corrupt stored line, or a failed in-request computation) or a MISSING_COMMISSION_RATE ' +
          "issue covers the item and no line supplies its commission; '0.00' when the profit " +
          'lines carry none (e.g. a cancelled order, an item that was not returned).',
      }),
    estimatedCommissionGross: z
      .string()
      .nullable()
      .openapi({
        description:
          'Estimated commission incl. VAT (decimal string) from the estimate profit lines; null ' +
          'when the profit part is empty or the estimate lines carry none (including an item a ' +
          'MISSING_COMMISSION_RATE issue covers, which gets no estimate commission line).',
      }),
    settledCommissionGross: z
      .string()
      .nullable()
      .openapi({
        description:
          'Settled commission incl. VAT (decimal string) from the settlement profit lines, also ' +
          'when a MISSING_COMMISSION_RATE issue covers the item; null until settlement and when ' +
          'the profit part is empty.',
      }),
    unitCostSnapshotGross: z
      .string()
      .nullable()
      .openapi({
        description:
          "Unit cost incl. VAT (decimal string) from the order's best-known profit lines; '0.00' " +
          'when no cost line carries an amount; null when the quantity is not positive, a ' +
          'MISSING_COST issue covers the item, or the profit cannot be computed.',
      }),
    unitCostSnapshotVatRate: z
      .string()
      .nullable()
      .openapi({
        description:
          "Unit cost VAT rate % (decimal string) from the order's best-known profit lines; null when " +
          'no cost line carries an amount, when those lines carry different VAT rates, or when ' +
          'the profit cannot be computed.',
      }),
    costComponents: OrderItemCostComponentsSchema.nullable().openapi({
      description:
        'Every cost of the item by component, as the order was priced. Null when the profit part ' +
        'is empty or the components cannot be read; the other figures of the item do not depend ' +
        'on it.',
    }),
    barcode: z.string().nullable().openapi({
      description:
        'Vendor barcode on the order line — the only product trace while productVariantId is null (unmatched line).',
      example: '8680000000001',
    }),
    vendorMissing: z.boolean().openapi({
      description:
        'Unmatched line whose barcode is confirmed absent from the Trendyol approved catalog ' +
        '(CatalogBarcodeMiss.vendorMissing). Drives the "Trendyol kataloğunda yok" badge instead ' +
        'of "eşleşme bekliyor". Only meaningful for unmatched lines (variant null); always false ' +
        'for matched lines.',
      example: false,
    }),
    variant: OrderItemVariantSchema.nullable().openapi({
      description:
        'Joined product variant data. Null while the line is unmatched (variant-resolution links it).',
    }),
  })
  .openapi('OrderItemDetail');

const OrderClaimItemDetailSchema = z
  .object({
    id: z.string().uuid(),
    orderItemId: z.string().uuid().nullable(),
    reasonCode: z.string().openapi({ example: 'DAMAGEDITEM' }),
    reasonName: z.string().openapi({ example: 'Üründe hasar var' }),
    status: z.string(),
    acceptedBySeller: z.boolean(),
    resolved: z.boolean(),
  })
  .openapi('OrderClaimItemDetail');

const OrderClaimDetailSchema = z
  .object({
    id: z.string().uuid(),
    marketplaceClaimId: z.string().openapi({ description: "The marketplace's claim id." }),
    claimDate: z.string().datetime(),
    cargoProviderName: z.string().nullable(),
    cargoTrackingNumber: z
      .string()
      .nullable()
      .openapi({
        description:
          'Cargo tracking number rendered as a string — original DB column is BigInt because ' +
          'Trendyol numbers exceed JS safe-integer range.',
      }),
    resolved: z.boolean(),
    items: z.array(OrderClaimItemDetailSchema),
  })
  .openapi('OrderClaimDetail');

const OrderStoreSummarySchema = z
  .object({
    id: z.string().uuid(),
    name: z.string(),
    platform: PlatformSchema,
  })
  .openapi('OrderStoreSummary');

// ─── Kâr dökümü (backend-hesaplı, frontend türetmez) ──────────────────────
// Berkin'in otoritatif formülü: Satış − Maliyet − Komisyon − Kargo − PSF −
// Stopaj − Net KDV = Kâr. Brüt (KDV-dahil) terimler + Net KDV; tüm değer Decimal
// string. netProfit and netVat are read from the best-known profit statement; the gross
// group totals come from buildStatementBreakdown. Null for a profit-excluded or
// cost-missing order.
const ProfitBreakdownSchema = z
  .object({
    listGross: z.string().openapi({
      description:
        'List price incl. VAT (decimal string) = saleGross + sellerDiscountGross, derived from ' +
        'the selected SALE and SALE_RETURN lines. Like sellerDiscountGross it may be transiently ' +
        'negative while a return record has arrived before its discount reversal.',
    }),
    sellerDiscountGross: z.string().openapi({
      description:
        "Seller discount incl. VAT (decimal string); '0.00' when there is no discount. May be " +
        'transiently negative while a return record has arrived before its discount reversal. ' +
        'listGross - sellerDiscountGross always equals saleGross.',
    }),
    saleGross: z
      .string()
      .openapi({ description: 'Satış brüt (effectiveSale = liste − indirim, KDV-dahil).' }),
    saleVat: z.string(),
    costGross: z.string().openapi({
      description:
        'Total seller cost incl. VAT (decimal string), less the cost a return took back. On ' +
        'orders from the first day of the rule that a return takes back only the purchase cost, ' +
        'that is the purchase cost of the returned units; on earlier orders it is every per-unit ' +
        'cost of them, extra expenses included. A micro export return takes back no cost. The ' +
        'total includes the extra expenses charged once per order, which a return never takes ' +
        'back.',
    }),
    costVat: z.string(),
    commissionGross: z.string(),
    commissionVat: z.string(),
    shippingGross: z.string(),
    shippingVat: z.string(),
    outboundShippingGross: z.string().openapi({
      description:
        'Gidiş (forward) kargo brüt — kargo collapsible alt satırı. shippingGross = outbound + return.',
    }),
    outboundShippingVat: z.string(),
    returnShippingGross: z.string().openapi({
      description: "İade (return) kargo brüt. '0.00' → iade kargosu yok.",
    }),
    returnShippingVat: z.string(),
    platformServiceGross: z.string(),
    platformServiceVat: z.string(),
    internationalServiceGross: z.string().openapi({
      description:
        'Mikro ihracat Uluslararası Hizmet Bedeli brüt (KDV-dahil). PSF yerine geçer. ' +
        "Normal siparişte '0.00'.",
    }),
    internationalServiceVat: z.string(),
    overseasReturnOperationGross: z.string().openapi({
      description:
        'Mikro ihracat Yurt Dışı İade Operasyon Bedeli brüt. İadede satış reverse ' +
        "ETMEDEN kesilen düz DEBIT ücret. Normal siparişte '0.00'.",
    }),
    overseasReturnOperationVat: z.string(),
    stoppage: z.string().openapi({
      description:
        'Stopaj (kaynakta kesinti) — ayrı düşülen brüt terim, KDV-siz (vatRate 0). ' +
        'Net KDV içine katlanmaz; kârdan doğrudan düşülür.',
    }),
    netVat: z.string().openapi({
      description: 'Net KDV = Satış KDV − Maliyet KDV − Komisyon KDV − Kargo KDV − PSF KDV.',
    }),
    netProfit: z.string(),
    // Margins come from the best-known profit statement (its sale margin / cost markup);
    // null when the denominator is 0 (sale gross 0, or total cost gross 0); the cost markup
    // also when no cost is left on units that were not returned (a micro export return takes
    // back no cost and keeps the ratio). The frontend only renders them -- it never derives
    // them.
    saleMarginPct: z
      .string()
      .nullable()
      .openapi({ description: 'Kâr / satış brüt × 100. null: satış brüt 0.' }),
    costMarkupPct: z
      .string()
      .nullable()
      .openapi({
        description:
          'Net profit / costGross * 100 (decimal string). Null when no cost is left on units that ' +
          'were not returned, for example after a full return: the expenses a return does not ' +
          'take back (see costGross) are no base for the ratio alone. A micro export return ' +
          'takes back no cost, so such an order keeps its ratio.',
      }),
    // Grup toplamları — "satış nereye gitti" gruplu sunumu için kâr motorunda toplanır
    // (frontend finansal toplama yapmaz). costGross + marketplaceFeesGross + taxesGross
    // + netProfit = saleGross.
    marketplaceFeesGross: z.string().openapi({
      description: 'Pazaryeri kesintileri = komisyon + kargo + PSF + mikro ücretler (display).',
    }),
    taxesGross: z.string().openapi({
      description: 'Vergiler = stopaj + Net KDV. Net KDV negatifse grup küçülür.',
    }),
    totalDeductionsGross: z.string().openapi({
      description:
        'Total deductions = costGross + marketplaceFeesGross + taxesGross (= saleGross - netProfit).',
    }),
  })
  .openapi('ProfitBreakdown', {
    description:
      "Profit breakdown built from the order's best-known profit statement and its selected " +
      'profit lines. Null when the order has no net profit to show - not computable, excluded ' +
      'from profit, or the profit could not be computed for this request.',
  });

// A profit issue the engine recorded on the order's best-known statement and that still
// applies to its selected lines. The frontend localizes from `code`; `detail` is English
// context (shown inside the localized copy only for CARRIER_NOT_RECOGNIZED, where it is
// the carrier name Trendyol reported; a machine-readable reason for
// SHIPPING_ESTIMATE_UNAVAILABLE and REFERENCE_DATA_MISSING).
const ProfitIssueSchema = z
  .object({
    code: z.enum(ProfitIssueCode).openapi({
      description:
        'Machine-readable issue code. Blocking codes make the profit not computable; the others ' +
        'are warnings shown next to a computed profit.',
      example: 'CARRIER_NOT_RECOGNIZED',
    }),
    orderItemId: z.string().uuid().nullable().openapi({
      description: 'The order item the issue names; null for a parcel-wide issue.',
      example: null,
    }),
    detail: z
      .string()
      .nullable()
      .openapi({
        description:
          'Optional English context for the issue. For CARRIER_NOT_RECOGNIZED it is the ' +
          'carrier name as Trendyol reported it (null when blank) and the frontend shows it ' +
          'inside its localized copy. For SHIPPING_ESTIMATE_UNAVAILABLE it is the reason ' +
          '(UNKNOWN_DESI, NO_CARRIER, NO_TARIFF_VERSION, DESI_OVERFLOW, OWN_CONTRACT_EMPTY; ' +
          'prefixed RETURN_ for the return leg), or RETURN_CARRIER_NOT_RECOGNIZED, return leg ' +
          'only: the carrier of an order shipped under Trendyol agreement is not recognized ' +
          '(the outbound leg reports it with the CARRIER_NOT_RECOGNIZED code instead). For ' +
          'REFERENCE_DATA_MISSING it is FEE:<fee type> ' +
          'for a fee definition missing on the order date, or EXPORT_RETURN_TIER. It is never ' +
          'shown verbatim for any other code.',
        example: 'Alternative Delivery',
      }),
  })
  .openapi('ProfitIssue');

// ─── Detail: top-level ────────────────────────────────────────────────────

export const OrderDetailSchema = z
  .object({
    id: z.string().uuid(),
    organizationId: z.string().uuid(),
    storeId: z.string().uuid(),
    store: OrderStoreSummarySchema,

    platformOrderId: z.string(),
    platformOrderNumber: z.string().nullable(),

    orderDate: z.string().datetime(),
    status: OrderStatusSchema,

    agreedDeliveryDate: z.string().datetime().nullable(),
    actualDeliveryDate: z.string().datetime().nullable(),
    deliveredOnTime: z.boolean().nullable(),
    fastDelivery: z.boolean(),
    isExportSale: z.boolean().openapi({
      description: 'True for an export (cross-border) sale; Trendyol micro export orders.',
    }),

    // GROSS konvansiyon (2026-06-16): saleSubtotalNet/saleVatTotal → saleGross/saleVat/listGross.
    saleGross: z
      .string()
      .nullable()
      .openapi({
        description:
          'Sale incl. VAT (decimal string), the same value as the orders list row: the best-known ' +
          "statement's sale, the order's own sale when no statement exists, 0 for a cancelled order " +
          'without a statement, null until OrderItems are synced.',
      }),
    saleVat: z
      .string()
      .nullable()
      .openapi({
        description:
          'VAT contained in saleGross (decimal string), matching the orders list row value and ' +
          "source: the best-known statement's output VAT, the order's own sale VAT when no " +
          'statement exists, 0 for a cancelled order without a statement, null until OrderItems ' +
          'are synced.',
      }),
    listGross: z.string().nullable(),
    estimatedNetProfit: z.string().nullable(),
    settledNetProfit: z.string().nullable(),
    // Backend-hesaplı kâr dökümü (tahmini basis). Kârın gösterildiği her yüzeyde
    // AYNI bileşene servis edilir; frontend hiçbir finansal değeri türetmez.
    // null: profit-excluded ya da maliyet snapshot eksik (estimate hesaplanmadı).
    profitBreakdown: ProfitBreakdownSchema.nullable(),
    profitIssues: z.array(ProfitIssueSchema).openapi({
      description:
        "The best-known profit statement's issues that still apply to its selected lines; an " +
        'issue a later actual made moot is left out (CARRIER_NOT_RECOGNIZED once an actual ' +
        'shipping line is selected). Empty when there are none, and when the profit part is ' +
        'empty (a platform the engine cannot compute, or a profit read that failed).',
    }),
    profitBlockers: ProfitBlockersSchema,

    // Promosyon gösterimi (spec ekleme #3): mapper'ın yakaladığı satıcı-indirimi
    // promosyon isimleri + brüt tutarları. İndirim/promosyon yoksa null. Frontend
    // indirim satırının yanında promosyon adını gösterir (türetmez, render eder).
    promotionDisplays: z
      .array(
        z.object({
          displayName: z.string().openapi({ example: 'Satıcı İndirimi' }),
          amountGross: z.string().openapi({ example: '48.01' }),
        }),
      )
      .nullable()
      .openapi({
        description:
          'Seller-discount promotion names + gross amounts captured at order intake. ' +
          'Null when there is no promotion/discount.',
      }),

    profitExcludedAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({
        description:
          'Set when the order is permanently outside the profit universe ' +
          '(cost or desi window missed). ' +
          'Irreversible — enforced by a DB trigger (spec 2026-06-12).',
        example: null,
      }),
    profitExclusionReason: z
      .enum(ProfitExclusionReason)
      .nullable()
      .openapi({
        description:
          'Why the order left the profit universe: the cost (COST_DEADLINE_MISSED, ' +
          'LATE_UNCOSTED_ARRIVAL) or the product desi (DESI_DEADLINE_MISSED, ' +
          'LATE_DESILESS_ARRIVAL) missed the order day; the cost reason wins when both ' +
          'are missing. Paired with profitExcludedAt.',
        example: null,
      }),

    reconciliationStatus: ReconciliationStatusSchema,

    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),

    items: z.array(OrderItemDetailSchema),
    claims: z.array(OrderClaimDetailSchema).openapi({
      description: 'Return claims, synced from Trendyol getClaims by the CLAIMS worker (6h).',
    }),
  })
  .openapi('OrderDetail');

export type OrderDetailResponse = z.infer<typeof OrderDetailSchema>;

// Per-item late cost entry (Slice C) was REMOVED by spec 2026-06-12 (decision
// K2): the only cost window is the order's business day. Orders persist either
// CALCULATED or permanently profit-EXCLUDED — there is no later entry path.
