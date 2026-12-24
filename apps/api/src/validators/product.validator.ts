import { z } from '@hono/zod-openapi';
import { Decimal } from 'decimal.js';

import { SyncStatus, SyncType } from '@pazarsync/db';
import type { Prisma, SyncLog } from '@pazarsync/db';
import { ProductVariantStatus, SyncErrorCode, isSyncErrorCode } from '@pazarsync/db/enums';
import {
  DESI_WRITE_MAX_VARIANT_IDS,
  SELLER_DESI_MAX_INCLUSIVE,
  SELLER_DESI_MIN_INCLUSIVE,
} from '@pazarsync/utils';

import { csvParam, decimalBoundParam, intBoundParam } from '../lib/query-params';
import { TableMetaSchema, TablePaginationQuerySchema } from '../openapi';

// ─── Sync trigger response ─────────────────────────────────────────────
// Returned from POST /v1/organizations/:orgId/stores/:storeId/products/sync
// immediately after the PENDING SyncLog row is inserted. The dedicated
// sync-worker process picks the row up via tryClaimNext (typically within
// ~1 s) and transitions it to RUNNING; clients track progress via polling
// the SyncLog endpoint or via Supabase Realtime postgres_changes.

export const StartSyncResponseSchema = z
  .object({
    syncLogId: z.string().uuid().openapi({ example: '7f3a9b2e-4d6c-48a1-9f0e-2b5c8d1a4e6f' }),
    status: z.literal('PENDING').openapi({ example: 'PENDING' }),
    enqueuedAt: z.string().datetime().openapi({ example: '2026-04-27T14:23:11.482Z' }),
  })
  .openapi('StartSyncResponse');

// ─── Generic manual-sync trigger body ──────────────────────────────────
// Body for POST /v1/organizations/:orgId/stores/:storeId/syncs — the
// generic manual-sync trigger that supersedes the PRODUCTS-only
// products/sync route. PRODUCTS_DELTA and PRODUCTS_CHANGES are
// intentionally excluded: both are cron-internal hourly walks (stock/price,
// and the date-filtered product-changes walk), never a user-facing button,
// so the enum is the four merchant-triggerable types only. An out-of-set
// value fails with the SCREAMING_SNAKE code `INVALID_SYNC_TYPE`.

export const MANUAL_SYNC_TRIGGER_TYPES = ['ORDERS', 'PRODUCTS', 'SETTLEMENTS', 'CLAIMS'] as const;
export type ManualSyncTriggerType = (typeof MANUAL_SYNC_TRIGGER_TYPES)[number];

export const TriggerSyncBodySchema = z
  .object({
    syncType: z.enum(MANUAL_SYNC_TRIGGER_TYPES, { message: 'INVALID_SYNC_TYPE' }).openapi({
      description:
        'Which marketplace surface to sync. One of ORDERS, PRODUCTS, SETTLEMENTS, CLAIMS. ' +
        'PRODUCTS_DELTA and PRODUCTS_CHANGES are not accepted here: both are cron-internal ' +
        'hourly walks (the stock/price walk and the date-filtered product-changes walk), not ' +
        'user-triggerable syncs.',
      example: 'ORDERS',
    }),
  })
  .openapi('TriggerSyncBody');

// ─── SyncLog response ──────────────────────────────────────────────────
// Public representation of a sync_logs row. Generic across SyncType so the
// same endpoint serves orders/settlements when those land. `progressTotal`
// is null until the first Trendyol page returns `totalElements`.

export const SyncLogResponseSchema = z
  .object({
    id: z.string().uuid().openapi({ example: '7f3a9b2e-4d6c-48a1-9f0e-2b5c8d1a4e6f' }),
    organizationId: z
      .string()
      .uuid()
      .openapi({
        example: 'b4e2c1a0-9d3f-47e5-8a1b-6c5d4e3f2a1b',
        description:
          "Organization the sync belongs to. Surfaced so the web client's in-memory " +
          'reconstruction of a SyncLog from a Realtime event keeps tenant identity intact ' +
          '(defense-in-depth — the Realtime channel filter already enforces it server-side, but ' +
          'the field on the wire prevents silent loss in any future refactor that changes the ' +
          'channel filter).',
      }),
    storeId: z
      .string()
      .uuid()
      .openapi({
        example: '1c1b9b3a-4f2d-49a8-9c5e-3a2f1d8b9c0e',
        description:
          'Store the sync belongs to. Required by the org-scoped sync-logs endpoint so the ' +
          'dashboard SyncCenter can group rows by store; redundant on store-scoped endpoints ' +
          'where the caller already knows the storeId from the URL.',
      }),
    syncType: z.enum(SyncType).openapi({ example: 'PRODUCTS' }),
    status: z.enum(SyncStatus).openapi({
      example: 'RUNNING',
      description:
        'SyncLog state. PENDING and FAILED_RETRYABLE are reserved for the worker-based ' +
        'pipeline (see docs/plans/2026-04-27-sync-engine-architecture-implementation.md) ' +
        'and never appear on the wire today; existing flows emit RUNNING / COMPLETED / FAILED.',
    }),
    startedAt: z.string().datetime().openapi({ example: '2026-04-27T14:23:11.482Z' }),
    completedAt: z.string().datetime().nullable().openapi({ example: null }),
    recordsProcessed: z.number().int().nonnegative().openapi({ example: 234 }),
    progressCurrent: z.number().int().nonnegative().openapi({ example: 234 }),
    progressTotal: z.number().int().nonnegative().nullable().openapi({ example: 1200 }),
    progressStage: z.string().nullable().openapi({ example: 'upserting' }),
    errorCode: z.enum(SyncErrorCode).nullable().openapi({ example: null }),
    errorMessage: z.string().nullable().openapi({ example: null }),
    attemptCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        example: 0,
        description:
          'Number of worker claim attempts so far. 0 until the worker first claims; ' +
          'incremented on every (re)claim. Surfaced so the SyncCenter can show ' +
          '"Deneme N." for FAILED_RETRYABLE rows in backoff.',
      }),
    nextAttemptAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({
        example: null,
        description:
          'When the next worker re-claim will fire for FAILED_RETRYABLE rows. ' +
          'Null on every other status. Drives the "Yeniden denenecek HH:MM" countdown ' +
          'in the SyncCenter retry section.',
      }),
    skippedPages: z
      .array(
        z.object({
          page: z.number().int().nonnegative(),
          attemptedAt: z.string().datetime(),
          errorCode: z.enum(SyncErrorCode),
          httpStatus: z.number().int(),
          xRequestId: z.string().optional(),
          responseBodySnippet: z.string().optional(),
        }),
      )
      .nullable()
      .openapi({
        example: null,
        description:
          'Pages the worker skipped after exhausting MAX_ATTEMPTS on a transient ' +
          'marketplace error (deterministic upstream 5xx on a single page). Each ' +
          'entry records the offset + diagnostic surface (X-Request-ID, body snippet) ' +
          'for support correlation. Surfaced in the SyncCenter as a "X sayfa atlandı" ' +
          'warning chip on COMPLETED rows so merchants know not all of the catalog ' +
          'made it through. Null when no pages were skipped (typical case).',
      }),
  })
  .openapi('SyncLogResponse', {
    description:
      'Generic sync_logs row representation. Used by the SyncCenter UI to render ' +
      'live progress for any active sync (PRODUCTS today, ORDERS / SETTLEMENTS later).',
  });

// ─── Freshness entry (last successful run per store × sync type) ───────
// One row per (store, syncType): the last time that surface completed a
// sync successfully. Independent of the recent-N cap on `data`, so a sync
// type whose last success has scrolled off the recent list is still
// reported here. Drives the "son güncelleme" staleness indicators.

export const SyncFreshnessSchema = z
  .object({
    storeId: z.string().uuid().openapi({
      example: '1c1b9b3a-4f2d-49a8-9c5e-3a2f1d8b9c0e',
      description: 'Store the freshness row belongs to.',
    }),
    syncType: z.enum(SyncType).openapi({
      example: 'ORDERS',
      description: 'Which marketplace surface this last-success timestamp is for.',
    }),
    completedAt: z.string().datetime().openapi({
      example: '2026-04-27T14:23:11.482Z',
      description:
        'When the most-recent COMPLETED run of this (store, syncType) finished. ISO 8601 UTC.',
    }),
    recordsProcessed: z.number().int().nonnegative().openapi({
      example: 234,
      description: 'How many records that last successful run processed.',
    }),
  })
  .openapi('SyncFreshness', {
    description:
      'Last successful (COMPLETED) sync per (store, syncType). Computed with a raw ' +
      'DISTINCT ON so it survives the recent-N cap on `data` — a nightly PRODUCTS scan ' +
      'that last succeeded before five newer ORDERS runs is still reported here.',
  });

export const SyncLogListResponseSchema = z
  .object({
    data: z.array(SyncLogResponseSchema),
    freshness: z.array(SyncFreshnessSchema).openapi({
      description:
        'Per (store, syncType) last-successful-run feed, independent of the recent-N cap ' +
        'on `data`. Empty when no sync of any type has ever completed for the scoped stores.',
    }),
  })
  .openapi('SyncLogListResponse', {
    description:
      'Active + recent sync logs for a store, ordered: every RUNNING row first, then ' +
      'the most-recent N completed/failed rows. Used to hydrate the SyncCenter UI ' +
      'before the Realtime channel takes over. `freshness` carries the per-type last ' +
      'success independent of that recent cap.',
  });

// ─── Product list query + response ─────────────────────────────────────
// Search across product title + productMainId + variant.barcode +
// variant.stockCode (Plain ILIKE for v1; pg_trgm if seller datasets ever
// exceed ~10k variants — see decision D-search in the plan doc).
//
// Variant-level filters (`status`, `overrideMissing`, `costProfileId`, `vatRateIn`)
// decide which variants a product shows: the parent is included if at least one variant
// matches them all, and the variants[] in the response holds only those
// variants (so an ARCHIVED filter does not show a parent's ON_SALE variants
// next to the archived ones in the expanded view).
//
// Without a `status` param the list applies the default listing scope
// (LISTED_VARIANT_WHERE from @pazarsync/catalog-sync: still in Trendyol's feed
// and not ARCHIVED). Every ProductVariantStatus value means "in that status AND
// not delisted". DELISTED is an API-level pseudo-status (delistedAt is its own
// dimension, not a member of the DB enum): every delisted variant, whatever its
// last status. The six values therefore partition the catalog.
export const DELISTED_STATUS_FILTER = 'DELISTED';
export type ProductListStatusFilter = ProductVariantStatus | typeof DELISTED_STATUS_FILTER;

// "cost": the variant has no purchase cost: no quick amount and no active product
// cost (COGS) profile attached; an extra expense alone does not count.
// "desi": the variant misses desi (MISSING_DESI_VARIANT_WHERE below).
export const PRODUCT_OVERRIDE_MISSING = ['cost', 'desi'] as const;
export type ProductOverrideMissing = (typeof PRODUCT_OVERRIDE_MISSING)[number];

/**
 * The missing-desi rule, defined once: a physical variant with an empty effective
 * desi, i.e. no seller desi (dimensionalWeightOverride IS NULL) and no desi from
 * the marketplace (syncedDimensionalWeight IS NULL). Any stored value in either
 * column is a desi, so it is not missing (a seller desi is at least 1 and a
 * Trendyol 0 is stored as null; a stored 0 still counts). A digital variant ships
 * no parcel and needs no desi, so it never misses one. products-list.service.ts
 * uses this object as the where clause of the overrideMissing=desi list and the
 * facets missingDesi count;
 * isVariantDesiMissing evaluates the same fields against the same values on a
 * loaded row (the VariantSummary.isDimensionalWeightMissing flag).
 */
export const MISSING_DESI_VARIANT_WHERE = {
  dimensionalWeightOverride: null,
  syncedDimensionalWeight: null,
  isDigital: false,
} as const satisfies Prisma.ProductVariantWhereInput;

type MissingDesiFields = Pick<VariantRow, keyof typeof MISSING_DESI_VARIANT_WHERE>;

function isVariantDesiMissing(variant: MissingDesiFields): boolean {
  return (
    variant.dimensionalWeightOverride === MISSING_DESI_VARIANT_WHERE.dimensionalWeightOverride &&
    variant.syncedDimensionalWeight === MISSING_DESI_VARIANT_WHERE.syncedDimensionalWeight &&
    variant.isDigital === MISSING_DESI_VARIANT_WHERE.isDigital
  );
}

export const PRODUCT_LIST_SORTS = [
  // Default — matches the Trendyol seller-panel "Eklenme tarihi" column
  // (newest listings first). Backed by Product.platformCreatedAt, which
  // mirrors Trendyol's content.creationDate. This is the closest content-
  // level analog to Trendyol's `orderByDirection: SellerCreatedDate` API
  // parameter (Trendyol sorts variants by sellerCreatedDate; we sort
  // contents by their creationDate, which coincides with the first
  // variant's creation in the typical case).
  '-platformCreatedAt',
  'platformCreatedAt',
  '-platformModifiedAt',
  'platformModifiedAt',
  'title',
  '-title',
  'salePrice',
  '-salePrice',
  'totalStock',
  '-totalStock',
] as const;
export type ProductListSort = (typeof PRODUCT_LIST_SORTS)[number];

// The spec `pattern` of a bigint query id, given by hand: the generator's own bigint
// pattern loses its backslash (`^d+$`).
const BIGINT_QUERY_PATTERN = '^\\d+$';

export const ListProductsQuerySchema = TablePaginationQuerySchema.extend({
  q: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .optional()
    .openapi({
      description:
        'Search across Product.title, Product.productMainId, ProductVariant.barcode, and ' +
        'ProductVariant.stockCode (case-insensitive substring match). A barcode or stock ' +
        'code hit counts only on a variant that passes the variant-level filters (`status`, ' +
        'or the default listing scope when it is omitted, plus `overrideMissing`, ' +
        '`costProfileId` and `vatRateIn`), so a hidden variant never surfaces its parent.',
      example: 'keten',
    }),
  status: z
    .union([z.enum(ProductVariantStatus), z.literal(DELISTED_STATUS_FILTER)])
    .optional()
    .openapi({
      description:
        'Variant-level status filter. Omitted: the default listing scope (variants still in ' +
        "Trendyol's feed that are not ARCHIVED). ON_SALE, NOT_ON_SALE, LOCKED, BLACKLISTED " +
        'and ARCHIVED match variants in that status that are not delisted; DELISTED matches ' +
        'every variant the full catalog scan stopped returning, whatever its last status. ' +
        'The parent is included if at least one variant matches; the variants[] array in ' +
        'the response is filtered to only matching variants.',
      example: 'NOT_ON_SALE',
    }),
  brandId: z.coerce.bigint().optional().openapi({
    description: 'Trendyol brand id (BigInt) — exact match against Product.brandId.',
    example: '2032',
    pattern: BIGINT_QUERY_PATTERN,
  }),
  categoryId: z.coerce.bigint().optional().openapi({
    description: 'Trendyol category id (BigInt) — exact match against Product.categoryId.',
    example: '2122',
    pattern: BIGINT_QUERY_PATTERN,
  }),
  overrideMissing: z
    .enum(PRODUCT_OVERRIDE_MISSING)
    .optional()
    .openapi({
      description:
        'Variant-level filter: "cost" matches variants with no purchase cost (no quick ' +
        'amount and no active product cost (COGS) profile attached; an extra expense alone ' +
        'does not count); "desi" matches non-digital variants with no desi at all: no ' +
        'seller desi override and no synced (Trendyol) desi. Any stored desi is not ' +
        'missing (a seller desi is at least 1; a Trendyol 0 is stored as no desi); a ' +
        'digital variant needs no desi. Either ' +
        'value composes via AND with the status filter, or with the default ' +
        'listing scope when status is omitted. Parent included if at least one variant ' +
        'matches; response variants[] is filtered to matching variants (consistent with ' +
        'status semantics).',
      example: 'cost',
    }),
  productId: z.string().uuid().optional().openapi({
    description: 'Only this product; used by deep links.',
    example: 'b4e2c1a0-9d3f-47e5-8a1b-6c5d4e3f2a1b',
  }),
  costProfileId: z
    .string()
    .uuid()
    .optional()
    .openapi({
      description:
        'Variant-level filter: only products with a variant linked to this shared cost ' +
        'profile; the variant must also pass the other variant-level filters (status, or the ' +
        'default listing scope when status is omitted, overrideMissing and vatRateIn), and ' +
        'the response variants[] is filtered to matching variants. An unknown or hidden ' +
        'profile id matches nothing.',
      example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    }),
  sort: z
    .enum(PRODUCT_LIST_SORTS)
    .default('-platformCreatedAt')
    .openapi({
      description:
        'Sort key. Prefix with `-` for descending. Default: `-platformCreatedAt` ' +
        '(newest listings first) — matches the Trendyol seller-panel default ordering, ' +
        'analogous to the `orderByDirection: SellerCreatedDate, DESC` parameter on ' +
        "Trendyol's /products/approved endpoint. " +
        '`salePrice` orders by the product’s lowest variant price (cheapest products ' +
        'first) and `-salePrice` by the highest (priciest first), read from the denormalized ' +
        'Product.minSalePrice / maxSalePrice columns. Both cover only the variants in the ' +
        'default listing scope (not delisted, not ARCHIVED) and are maintained by ' +
        'refreshProductAggregates in @pazarsync/catalog-sync.',
      example: '-platformCreatedAt',
    }),

  // ─── Advanced Filtering (PR-B2) — column-backed, all AND-combined ──────────
  // To add a products filter: add one param here (using a query-params factory)
  // + one where-line in products-list.service.ts + one isolation test. The
  // existing single brandId/categoryId stay; the *In params add multi-select.
  salePriceMin: decimalBoundParam({
    description:
      'Lower bound of a salePrice overlap filter (decimal string). A product matches when it ' +
      'has an in-scope variant (not delisted, not ARCHIVED) priced at or above this - read ' +
      'from the denormalized Product.maxSalePrice.',
    example: '50.00',
  }),
  salePriceMax: decimalBoundParam({
    description:
      'Upper bound of a salePrice overlap filter (decimal string). A product matches when it ' +
      'has an in-scope variant (not delisted, not ARCHIVED) priced at or below this - read ' +
      'from the denormalized Product.minSalePrice.',
    example: '500.00',
  }),
  stockMin: intBoundParam({
    description:
      'Inclusive lower bound on Product.totalStock (denormalized SUM of the quantities of the ' +
      'variants in the default listing scope: not delisted, not ARCHIVED).',
    example: 1,
  }),
  stockMax: intBoundParam({
    description: 'Inclusive upper bound on Product.totalStock.',
    example: 100,
  }),
  vatRateIn: csvParam(z.coerce.number().int(), {
    description:
      'Filter by one or more variant VAT rates (comma-separated, e.g. 10,20). Variant-level: a ' +
      'product matches if at least one variant that passes the other variant filters (status, ' +
      'or the default listing scope when status is omitted) carries one of the listed rates.',
    example: '10,20',
  }),
  brandIdIn: csvParam(z.coerce.bigint(), {
    description: 'Filter by one or more Trendyol brand ids (comma-separated BigInts).',
    example: '2032,1001',
  }),
  categoryIdIn: csvParam(z.coerce.bigint(), {
    description: 'Filter by one or more Trendyol category ids (comma-separated BigInts).',
    example: '2122,411',
  }),
}).openapi('ListProductsQuery');

export type ListProductsQuery = z.infer<typeof ListProductsQuerySchema>;

const VariantStatusSchema = z.enum(ProductVariantStatus).openapi({
  description:
    'Variant status the catalog sync derives from the Trendyol flags with one precedence: ' +
    'ARCHIVED, then BLACKLISTED, then LOCKED, then ON_SALE, otherwise NOT_ON_SALE. The ' +
    'values are mutually exclusive. Independent of delistedAt: a delisted variant keeps ' +
    'its last status.',
  example: 'ON_SALE',
});

export const COST_STATUSES = ['OK', 'NO_PURCHASE_COST'] as const;
export type CostStatus = (typeof COST_STATUSES)[number];

const CostStatusSchema = z.enum(COST_STATUSES).openapi({
  description:
    'Live cost availability status. OK = the variant has a purchase cost in force: its ' +
    'quick amount or at least one active product cost (COGS) profile. NO_PURCHASE_COST = ' +
    'no purchase cost; an extra expense alone does not count.',
  example: 'OK',
});

// The variant's quick amount: a purchase cost entered for this variant only (a
// hidden single-variant product cost (COGS) profile). One wire shape for every surface
// that shows it: the products list, live performance and the variant cost-profile list.
export const QuickAmountSchema = z
  .object({
    amountGross: z.string().openapi({
      description: 'Quick amount, VAT included, per unit. Decimal string with two fraction digits.',
      example: '150.00',
    }),
    vatRate: z.number().openapi({
      description: 'VAT rate of the quick amount as a whole-number percentage (0-100).',
      example: 20,
    }),
  })
  .openapi('QuickAmount', {
    description:
      "The variant's quick amount: a purchase cost entered for this variant only. It is " +
      'not a listed cost profile, but it counts as one active cost on the variant.',
  });

export type QuickAmount = z.infer<typeof QuickAmountSchema>;

/**
 * Wire shape of a quick amount from its stored decimals (amount_gross
 * DECIMAL(12,2), vat_rate DECIMAL(5,2)), given as decimal strings. Every surface
 * maps through here so the same quick amount serializes identically everywhere.
 */
export function toQuickAmount(amountGross: string, vatRate: string): QuickAmount {
  return {
    amountGross: new Decimal(amountGross).toFixed(2),
    vatRate: new Decimal(vatRate).toNumber(),
  };
}

// ─── Shipping estimate (per spec §5.4 / §6.2) ──────────────────────────
// Inlined into the per-variant response by `SHIPPING_ESTIMATE_CTE_SQL` —
// the raw-SQL mirror of `shipping-estimator.service.ts`. Equivalence is
// asserted by `tests/integration/shipping-estimator-equivalence.test.ts`.

const SHIPPING_TARIFF_APPLIED = ['NORMAL', 'BAREM', 'OWN_CONTRACT'] as const;
export type ShippingTariffApplied = (typeof SHIPPING_TARIFF_APPLIED)[number];

const SHIPPING_ESTIMATE_STATUSES = [
  'OK',
  'NO_CARRIER',
  'NO_DESI',
  'OWN_CONTRACT_EMPTY',
  'DESI_OVERFLOW',
] as const;
export type ShippingEstimateStatus = (typeof SHIPPING_ESTIMATE_STATUSES)[number];

const ShippingTariffAppliedSchema = z
  .enum(SHIPPING_TARIFF_APPLIED)
  .nullable()
  .openapi({
    description:
      'Which tariff lane produced the estimate. NORMAL = desi-bazlı tariff (the carrier ' +
      "row indexed by CEIL(desi)). BAREM = Trendyol's Barem destek band: table 1 for a " +
      'fast-delivery variant, table 2 for any other, when the price sits inside a band of ' +
      'that table and the desi is within the Barem limit. OWN_CONTRACT = tenant-private ' +
      'tariff. Null when no ' +
      'estimate could be produced (see shippingEstimateStatus for the reason).',
    example: 'BAREM',
  });

const ShippingEstimateStatusSchema = z.enum(SHIPPING_ESTIMATE_STATUSES).openapi({
  description:
    'Outcome of the shipping estimate. OK = estimate available. NO_CARRIER = ' +
    'TRENDYOL_CONTRACT store with no defaultShippingCarrierId. NO_DESI = the variant has ' +
    'no desi (no seller override and no desi from the marketplace), so there is no ' +
    'tariff row to price from; any stored desi is priced (a seller desi is at least 1). ' +
    'OWN_CONTRACT_EMPTY = ' +
    'OWN_CONTRACT store whose current own shipping tariff version has no row for this desi. ' +
    'DESI_OVERFLOW = variant desi exceeds the carrier tariff coverage.',
  example: 'OK',
});

/** The per-order total means the same on the products list and the variant cost-profile read. */
export const PER_ORDER_COST_TRY_DESCRIPTION =
  'Live TL sum of the active extra expenses charged once per order (PER_ORDER). A package of an ' +
  'order carries each of them once, however many products and units it holds, so they are ' +
  'reported apart from currentCostTry, which is per unit sold. Null when no active PER_ORDER ' +
  'profile is attached. Decimal string.';

const VariantSummarySchema = z
  .object({
    id: z.string().uuid(),
    platformVariantId: z.string().openapi({
      description: 'Trendyol variantId, serialized as string (BigInt).',
      example: '70228905',
    }),
    barcode: z.string(),
    stockCode: z.string(),
    size: z.string().nullable(),
    salePrice: z.string().openapi({ description: 'Decimal string', example: '199.90' }),
    listPrice: z.string().openapi({ description: 'Decimal string', example: '249.90' }),
    vatRate: z.number().int().nullable(),
    dimensionalWeight: z
      .string()
      .nullable()
      .openapi({
        description:
          'Effective dimensional weight (TR: "desi"). Decimal string. The user override takes ' +
          'precedence; falls back to the marketplace-synced value when no override is set. ' +
          'Null when the variant has no desi: the marketplace sent none and the user entered ' +
          'none. A user override is at least 1.',
        example: '1.50',
      }),
    syncedDimensionalWeight: z
      .string()
      .nullable()
      .openapi({
        description:
          "The marketplace's last known dimensional weight for this variant. Every sync " +
          'that brings a desi refreshes it; a sync that brings none keeps the last known ' +
          'value. Independent of any user override. Used by the UI to show the seller what ' +
          'the marketplace reports. Null when the marketplace never sent a desi; a Trendyol ' +
          'desi of 0 (its value for a desi that was never entered) counts as no desi.',
        example: '1.20',
      }),
    isDimensionalWeightOverridden: z.boolean().openapi({
      description:
        'True when the user has manually set a dimensional weight that differs from (or shadows) ' +
        'the marketplace value. Drives the override badge and the "↺ Reset" affordance in the UI.',
    }),
    isDimensionalWeightMissing: z.boolean().openapi({
      description:
        'True when the variant misses desi: a non-digital variant with no user override and ' +
        'no synced (marketplace) dimensional weight. The same rule as the ' +
        'overrideMissing=desi filter and the facets overrideCounts.missingDesi count. Any ' +
        'stored desi (synced or override) is not missing (a user override is at least 1); ' +
        'a digital variant needs no desi. The shipping estimate of a missing-desi variant ' +
        'is NO_DESI.',
      example: false,
    }),
    quantity: z.number().int().nonnegative(),
    deliveryDuration: z
      .number()
      .int()
      .nullable()
      .openapi({
        description:
          "Trendyol's handling time in days and the only delivery signal since Trendyol " +
          'dropped the rush-delivery fields: 0 = ships today, 1 = ships tomorrow, n = ships ' +
          'in n days. Null when Trendyol sends none.',
        example: 1,
      }),
    productUrl: z.string().nullable(),
    status: VariantStatusSchema,
    statusReason: z
      .string()
      .nullable()
      .openapi({
        description:
          "Trendyol's reason code for a LOCKED variant (lockReason) or a BLACKLISTED variant " +
          '(blacklistReason), passed through as sent, e.g. CRITICAL_SALE_PRICE_CHANGE. Null ' +
          'for every other status and when Trendyol sends no reason. The UI localizes the ' +
          'codes it knows.',
        example: null,
      }),
    delistedAt: z
      .string()
      .datetime()
      .nullable()
      .openapi({
        description:
          'Stamped by the full catalog scan absence pass when this variant is no longer returned ' +
          'by a complete scan (delisted). Cleared on reappearance by both the full scan and the ' +
          'hourly inventory-and-price delta. ISO 8601 UTC. Null while the variant is listed. ' +
          'Drives the compact "delisted" badge on the products table variant rows.',
        example: null,
      }),
    currentCostTry: z
      .string()
      .nullable()
      .openapi({
        description:
          'Live TL cost of one unit sold: the sum of the active PER_UNIT cost profiles, each ' +
          'amount multiplied by its link quantity. The expenses charged once per order are not ' +
          'in it (see perOrderCostTry). Null when no active PER_UNIT profile is attached. ' +
          'Decimal string.',
        example: '45.75',
      }),
    perOrderCostTry: z.string().nullable().openapi({
      description: PER_ORDER_COST_TRY_DESCRIPTION,
      example: '4.00',
    }),
    profileCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        description:
          'Number of active (non-archived) cost profiles attached to this variant, PER_UNIT and ' +
          'PER_ORDER together.',
        example: 2,
      }),
    purchaseProfileCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        description:
          "Active product cost (COGS) profiles attached to this variant, the quick amount's " +
          'hidden profile included; costStatus is OK when it is above zero.',
        example: 1,
      }),
    sharedProfileCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        description:
          'Number of active (non-archived) listed (shared) cost profiles attached to this ' +
          'variant. The quick amount is not among them; it is included in profileCount and ' +
          'currentCostTry.',
        example: 1,
      }),
    quickAmount: QuickAmountSchema.nullable().openapi({
      description:
        "The variant's quick amount, or null when it has none. It is included in " +
        'profileCount and currentCostTry.',
    }),
    costStatus: CostStatusSchema,
    estimatedShippingNet: z
      .string()
      .nullable()
      .openapi({
        description:
          'Estimated net shipping cost (KDV hariç, TRY) computed inline by the shipping CTE. ' +
          'Decimal string. Null when shippingEstimateStatus !== "OK" (see that field for the reason). ' +
          'Canonical algorithm lives in `apps/api/src/services/shipping-estimator.service.ts`; the ' +
          'SQL mirror in `shipping-estimator.sql.ts` is asserted equivalent by an integration test.',
        example: '51.24',
      }),
    shippingCarrierCode: z
      .string()
      .nullable()
      .openapi({
        description:
          'Code of the carrier the estimate was sourced against (SENDEOMP, ARASMP, YKMP, ...). ' +
          'Returned even when shippingEstimateStatus is NO_DESI / DESI_OVERFLOW (the CTE still ' +
          'resolves the configured carrier so the UI can show "no shipping available for SENDEOMP, ' +
          'try CEVA"). Null when the store has no defaultShippingCarrierId (NO_CARRIER). The ' +
          "literal 'OWN' when the estimate is priced from the store's own shipping tariff " +
          '(shippingTariffApplied OWN_CONTRACT, status OK): that price comes from no carrier, so ' +
          'the store default carrier an OWN_CONTRACT store may keep is not reported for it.',
        example: 'SENDEOMP',
      }),
    shippingTariffApplied: ShippingTariffAppliedSchema,
    shippingEstimateStatus: ShippingEstimateStatusSchema,
  })
  .openapi('VariantSummary');

export const ProductWithVariantsSchema = z
  .object({
    id: z.string().uuid(),
    productMainId: z.string(),
    platformContentId: z.string().openapi({
      description: 'Trendyol contentId, serialized as string (BigInt).',
      example: '12715815',
    }),
    title: z.string(),
    brand: z.object({
      id: z.string().nullable().openapi({ example: '2032' }),
      name: z.string().nullable().openapi({ example: 'Modline' }),
    }),
    category: z.object({
      id: z.string().nullable().openapi({ example: '2122' }),
      name: z.string().nullable().openapi({ example: 'Dolap ve Gardrop' }),
    }),
    color: z.string().nullable(),
    imageUrls: z.array(z.string().url()).openapi({
      description:
        'Product image URLs in the order Trendyol sends them; the first entry is the ' +
        'primary image. Empty when the product has no images.',
    }),
    variantCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        description:
          'Number of variants in the `variants[]` array on this response: the variants that ' +
          'match the variant-level filters (`status`, or the default listing scope when it is ' +
          'omitted, so archived and delisted variants count only when asked for; narrowed ' +
          'further by `overrideMissing`, `costProfileId` and `vatRateIn`). The contract ' +
          'is intentionally "what you see is what you count" — UI can use this for the variant ' +
          'count chip, the multi-variant expand affordance, and the Beden chip overflow with no ' +
          'separate length lookup.',
      }),
    missingCostVariantCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        description:
          'Variants in `variants[]` whose costStatus is NO_PURCHASE_COST (no purchase cost: no ' +
          'quick amount and no active product cost (COGS) profile; an extra expense alone does ' +
          'not count). Same scope as `variantCount`: what you see is what you count, so ' +
          'variants hidden by `status`, `overrideMissing`, `costProfileId` or `vatRateIn` ' +
          'are not counted. 0 ' +
          'when every listed variant is costed; on the overrideMissing=cost list it normally ' +
          'equals `variantCount`, but a cost written while the list is read can make it smaller, ' +
          'so a client never assumes the two are equal.',
      }),
    variants: z.array(VariantSummarySchema).openapi({
      description:
        'Only the variants matching the variant-level filters: the `status` value when one ' +
        'is supplied, otherwise the default listing scope, narrowed further by ' +
        '`overrideMissing`, `costProfileId` and `vatRateIn`.',
    }),
    lastSyncedAt: z.string().datetime(),
    platformModifiedAt: z.string().datetime().nullable(),
  })
  .openapi('ProductWithVariants');

export const ListProductsResponseSchema = z
  .object({
    data: z.array(ProductWithVariantsSchema),
    pagination: TableMetaSchema,
  })
  .openapi('ListProductsResponse');

// ─── Facets endpoint ───────────────────────────────────────────────────
// Cheap GROUP BY queries — distinct brand / category values from the
// store's synced Product rows, with counts. Used to populate the toolbar
// dropdowns in PR 4.

const FacetEntrySchema = z.object({
  id: z.string().openapi({ description: 'BigInt as string', example: '2032' }),
  name: z.string().openapi({ example: 'Modline' }),
  count: z.number().int().nonnegative().openapi({ example: 47 }),
});

export const ProductFacetsResponseSchema = z
  .object({
    brands: z.array(FacetEntrySchema),
    categories: z.array(FacetEntrySchema),
    overrideCounts: z
      .object({
        missingCost: z
          .number()
          .int()
          .nonnegative()
          .openapi({
            description:
              'Products with at least one in-scope variant that has no purchase cost (no ' +
              'quick amount and no active product cost (COGS) profile; an extra expense alone ' +
              'does not count). Equals pagination.total of the overrideMissing=cost list.',
          }),
        missingDesi: z
          .number()
          .int()
          .nonnegative()
          .openapi({
            description:
              'Products with at least one in-scope variant that misses desi (non-digital, no ' +
              'desi override and no synced desi). Equals pagination.total of the ' +
              'overrideMissing=desi list.',
          }),
        total: z
          .number()
          .int()
          .nonnegative()
          .openapi({
            description:
              'Products with at least one variant in the default listing scope. Equals ' +
              'pagination.total of the unfiltered list.',
          }),
      })
      .openapi({
        description:
          "Tab badge counts over the default listing scope (variants still in Trendyol's " +
          'feed that are not ARCHIVED). Ignores the current q/brand/category/status filters: ' +
          'the tabs reset to the full scope when activated.',
      }),
  })
  .openapi('ProductFacetsResponse');

// ─── Mappers ───────────────────────────────────────────────────────────
// These convert Prisma rows (with BigInt + Decimal) into the public
// JSON shape (everything as strings). Centralised here so the route
// handler stays thin and wire-shape changes have one source of truth.

type ProductWithRelations = Prisma.ProductGetPayload<{
  include: { variants: true };
}>;

type VariantRow = ProductWithRelations['variants'][number];

export interface VariantCostAggregate {
  /** Cost of one unit sold: the active PER_UNIT profiles, each amount times its link quantity. */
  currentCostTry: string | null;
  /** The active PER_ORDER profiles' amounts, charged once per order; never in currentCostTry. */
  perOrderCostTry: string | null;
  profileCount: number;
  /** Active purchase cost (COGS) profiles, the quick amount included; decides costStatus. */
  purchaseProfileCount: number;
  /** Active SHARED profiles only; the quick amount is counted in profileCount. */
  sharedProfileCount: number;
  quickAmount: QuickAmount | null;
  costStatus: CostStatus;
}

export interface VariantShippingEstimate {
  estimatedShippingNet: string | null;
  shippingCarrierCode: string | null;
  shippingTariffApplied: ShippingTariffApplied | null;
  shippingEstimateStatus: ShippingEstimateStatus;
}

export interface VariantDesiFields {
  dimensionalWeight: string | null;
  syncedDimensionalWeight: string | null;
  isDimensionalWeightOverridden: boolean;
  isDimensionalWeightMissing: boolean;
}

/**
 * The desi fields of every variant response (the products list and the PATCH
 * desi endpoint), so each rule exists once. Effective desi = override ?? synced;
 * null when both are null (the marketplace sent no desi and the seller entered
 * none). Any stored value counts (a seller desi is at least 1). The missing flag
 * is isVariantDesiMissing, the per-row reading of MISSING_DESI_VARIANT_WHERE.
 */
export function toVariantDesiFields(
  variant: Pick<VariantRow, 'dimensionalWeightOverride' | 'syncedDimensionalWeight' | 'isDigital'>,
): VariantDesiFields {
  const override = variant.dimensionalWeightOverride;
  const synced = variant.syncedDimensionalWeight;
  return {
    dimensionalWeight: (override ?? synced)?.toString() ?? null,
    syncedDimensionalWeight: synced?.toString() ?? null,
    isDimensionalWeightOverridden: override !== null,
    isDimensionalWeightMissing: isVariantDesiMissing(variant),
  };
}

export function toVariantSummary(
  variant: VariantRow,
  cost: VariantCostAggregate,
  shipping: VariantShippingEstimate,
): z.infer<typeof VariantSummarySchema> {
  return {
    id: variant.id,
    platformVariantId: variant.platformVariantId.toString(),
    barcode: variant.barcode,
    stockCode: variant.stockCode,
    size: variant.size,
    salePrice: variant.salePrice.toString(),
    listPrice: variant.listPrice.toString(),
    vatRate: variant.vatRate,
    ...toVariantDesiFields(variant),
    quantity: variant.quantity,
    deliveryDuration: variant.deliveryDuration,
    productUrl: variant.productUrl,
    status: variant.status,
    statusReason: variant.statusReason,
    delistedAt: variant.delistedAt?.toISOString() ?? null,
    currentCostTry: cost.currentCostTry,
    perOrderCostTry: cost.perOrderCostTry,
    profileCount: cost.profileCount,
    purchaseProfileCount: cost.purchaseProfileCount,
    sharedProfileCount: cost.sharedProfileCount,
    quickAmount: cost.quickAmount,
    costStatus: cost.costStatus,
    estimatedShippingNet: shipping.estimatedShippingNet,
    shippingCarrierCode: shipping.shippingCarrierCode,
    shippingTariffApplied: shipping.shippingTariffApplied,
    shippingEstimateStatus: shipping.shippingEstimateStatus,
  };
}

export function toProductWithVariantsResponse(
  product: ProductWithRelations,
  costByVariantId: Map<string, VariantCostAggregate>,
  shippingByVariantId: Map<string, VariantShippingEstimate>,
): z.infer<typeof ProductWithVariantsSchema> {
  const defaultCost: VariantCostAggregate = {
    currentCostTry: null,
    perOrderCostTry: null,
    profileCount: 0,
    purchaseProfileCount: 0,
    sharedProfileCount: 0,
    quickAmount: null,
    costStatus: 'NO_PURCHASE_COST',
  };
  // Default mirrors the service fn's STORE_NOT_FOUND behaviour: a variant
  // whose row didn't come back from the CTE (extremely rare — the join
  // covers every variant in the org) is treated as a NO_DESI miss with
  // empty fields. NO_DESI is the safest default: it marks the estimate as
  // unavailable without suggesting a carrier-specific cause. (The CTE itself
  // returns NO_DESI for a variant with no effective desi.)
  const defaultShipping: VariantShippingEstimate = {
    estimatedShippingNet: null,
    shippingCarrierCode: null,
    shippingTariffApplied: null,
    shippingEstimateStatus: 'NO_DESI',
  };
  const variants = product.variants.map((v) =>
    toVariantSummary(
      v,
      costByVariantId.get(v.id) ?? defaultCost,
      shippingByVariantId.get(v.id) ?? defaultShipping,
    ),
  );
  return {
    id: product.id,
    productMainId: product.productMainId,
    platformContentId: product.platformContentId.toString(),
    title: product.title,
    brand: {
      id: product.brandId !== null ? product.brandId.toString() : null,
      name: product.brandName,
    },
    category: {
      id: product.categoryId !== null ? product.categoryId.toString() : null,
      name: product.categoryName,
    },
    color: product.color,
    imageUrls: product.imageUrls,
    // Mirrors variants[].length on purpose — see the schema description.
    // Same source ⇒ count chip + Beden chips + expanded sub-rows can never
    // disagree.
    variantCount: variants.length,
    // Read off the mapped summaries, so the count always equals the per-variant
    // costStatus (default cost included) with no extra query.
    missingCostVariantCount: variants.filter((v) => v.costStatus === 'NO_PURCHASE_COST').length,
    variants,
    lastSyncedAt: product.lastSyncedAt.toISOString(),
    platformModifiedAt: product.platformModifiedAt?.toISOString() ?? null,
  };
}

// ─── Mapper: Prisma row → SyncLogResponseSchema-compatible JSON ────────
// Keeps the ISO-8601 conversions in one place — services return Prisma
// rows, route handlers serialize via this helper.

interface SkippedPageWire {
  page: number;
  attemptedAt: string;
  errorCode: SyncErrorCode;
  httpStatus: number;
  xRequestId?: string;
  responseBodySnippet?: string;
}

export function toSyncLogResponse(row: SyncLog): {
  id: string;
  organizationId: string;
  storeId: string;
  syncType: SyncLog['syncType'];
  status: SyncLog['status'];
  startedAt: string;
  completedAt: string | null;
  recordsProcessed: number;
  progressCurrent: number;
  progressTotal: number | null;
  progressStage: string | null;
  errorCode: SyncErrorCode | null;
  errorMessage: string | null;
  attemptCount: number;
  nextAttemptAt: string | null;
  skippedPages: SkippedPageWire[] | null;
} {
  return {
    id: row.id,
    organizationId: row.organizationId,
    storeId: row.storeId,
    syncType: row.syncType,
    status: row.status,
    startedAt: row.startedAt.toISOString(),
    completedAt: row.completedAt?.toISOString() ?? null,
    recordsProcessed: row.recordsProcessed,
    progressCurrent: row.progressCurrent,
    progressTotal: row.progressTotal,
    progressStage: row.progressStage,
    errorCode: row.errorCode,
    errorMessage: row.errorMessage,
    attemptCount: row.attemptCount,
    nextAttemptAt: row.nextAttemptAt?.toISOString() ?? null,
    skippedPages: normalizeSkippedPages(row.skippedPages),
  };
}

/**
 * Normalize the raw Prisma JSON column into the wire shape. Validator
 * (`SyncLogResponseSchema`) is the single source of truth for what's
 * acceptable; we just shape-check here. Malformed payload (shouldn't
 * happen — only the worker writes this column) is treated as null so a
 * single bad row doesn't poison the whole sync-logs list response.
 */
function normalizeSkippedPages(raw: SyncLog['skippedPages']): SkippedPageWire[] | null {
  if (raw === null || raw === undefined) return null;
  if (!Array.isArray(raw)) return null;
  const out: SkippedPageWire[] = [];
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) continue;
    const o = item as Record<string, unknown>;
    if (
      typeof o['page'] !== 'number' ||
      typeof o['attemptedAt'] !== 'string' ||
      !isSyncErrorCode(o['errorCode']) ||
      typeof o['httpStatus'] !== 'number'
    ) {
      continue;
    }
    out.push({
      page: o['page'],
      attemptedAt: o['attemptedAt'],
      errorCode: o['errorCode'],
      httpStatus: o['httpStatus'],
      ...(typeof o['xRequestId'] === 'string' ? { xRequestId: o['xRequestId'] } : {}),
      ...(typeof o['responseBodySnippet'] === 'string'
        ? { responseBodySnippet: o['responseBodySnippet'] }
        : {}),
    });
  }
  return out.length > 0 ? out : null;
}

// ─── PATCH variant dimensional weight (Desi) ──────────────────────────
// Bounds: the shared seller-desi bounds from @pazarsync/utils (the web desi
// inputs read the same ones). Owner rule (Berkin 2026-11-23): a seller desi is
// at least 1, replacing the 2026-11-22 rule that a seller 0 is a real desi; a
// Trendyol 0 or missing desi is "no desi" and is stored as null by the mapper.
// The cap is a UX guard against typos (the Decimal(6,2) column holds 9999.99).
// A negative is impossible: the format regex (`^\d+...`) admits no minus sign,
// and the DB CHECK constraint keeps its own floor of 0. Null is permitted and
// clears the override (the read path then falls back to syncedDimensionalWeight,
// which is null when the marketplace never sent a desi: the variant then has no
// desi).

const DIMENSIONAL_WEIGHT_PATTERN = /^\d+(\.\d{1,2})?$/;
const SELLER_DESI_MIN = new Decimal(SELLER_DESI_MIN_INCLUSIVE);
const SELLER_DESI_MAX = new Decimal(SELLER_DESI_MAX_INCLUSIVE);

// Zod runs every refinement even after the format regex failed, so a range
// check reads only a well-formed value (decimal.js throws on a malformed one)
// and passes a malformed one: the format error alone describes it, without a
// contradictory TOO_SMALL and TOO_LARGE pair.
function isDesiAtLeastMin(value: string): boolean {
  return !DIMENSIONAL_WEIGHT_PATTERN.test(value) || new Decimal(value).gte(SELLER_DESI_MIN);
}

function isDesiAtMostMax(value: string): boolean {
  return !DIMENSIONAL_WEIGHT_PATTERN.test(value) || new Decimal(value).lte(SELLER_DESI_MAX);
}

export const UpdateVariantDimensionalWeightBodySchema = z
  .object({
    dimensionalWeight: z
      .string()
      .regex(DIMENSIONAL_WEIGHT_PATTERN, 'INVALID_DIMENSIONAL_WEIGHT_FORMAT')
      .refine(isDesiAtLeastMin, 'INVALID_DIMENSIONAL_WEIGHT_TOO_SMALL')
      .refine(isDesiAtMostMax, 'INVALID_DIMENSIONAL_WEIGHT_TOO_LARGE')
      .nullable()
      .openapi({
        description:
          'Decimal string with up to 2 fractional digits, in the (closed) range ' +
          `[${SELLER_DESI_MIN_INCLUSIVE}, ${SELLER_DESI_MAX_INCLUSIVE}] (a seller desi is at least 1), ` +
          'or null. Null clears the user override and reverts the read path to ' +
          "the marketplace's last synced value.",
        example: '1.50',
      }),
  })
  .openapi('UpdateVariantDimensionalWeightBody');

export const VariantDimensionalWeightResponseSchema = z
  .object({
    id: z.string().uuid(),
    dimensionalWeight: z
      .string()
      .nullable()
      .openapi({ description: 'Effective dimensional weight after the update.', example: '1.50' }),
    syncedDimensionalWeight: z.string().nullable().openapi({
      description: "The marketplace's value, unchanged by this endpoint.",
      example: '1.20',
    }),
    isDimensionalWeightOverridden: z.boolean(),
    isDimensionalWeightMissing: z.boolean().openapi({
      description:
        'Missing-desi state after the update: a non-digital variant with no user override ' +
        'and no synced desi (same rule as VariantSummary.isDimensionalWeightMissing). ' +
        'Clearing the override of a variant the marketplace sent no desi for makes it true ' +
        'again; a seller desi (at least 1) keeps it false (a Trendyol 0 is stored as no ' +
        'desi).',
      example: false,
    }),
  })
  .openapi('VariantDimensionalWeightResponse');

// ─── Bulk variant dimensional-weight update ────────────────────────────
// Same value-validation rules as the single-variant endpoint, plus a
// non-empty array of UUIDs. The cap (DESI_WRITE_MAX_VARIANT_IDS, shared
// with the web) counts variants, not products: a selected parent row
// expands to all its variants, so one page of the products table can
// exceed it. The web refuses a selection above it before sending. It
// stays at or below COST_WRITE_MAX_VARIANT_IDS, the cap of the
// today-order impact preview, so every accepted bulk desi selection also
// fits its DESI_CLEAR preview.

export const BulkUpdateVariantDimensionalWeightBodySchema = z
  .object({
    variantIds: z
      .array(z.string().uuid('INVALID_VARIANT_ID'))
      .min(1, 'INVALID_VARIANT_IDS_EMPTY')
      .max(DESI_WRITE_MAX_VARIANT_IDS, 'INVALID_VARIANT_IDS_TOO_MANY')
      .openapi({
        description: `Variant UUIDs to update. 1–${DESI_WRITE_MAX_VARIANT_IDS.toString()} items.`,
        example: ['7a1a1a1a-1111-4111-8111-111111111111'],
      }),
    dimensionalWeight: z
      .string()
      .regex(DIMENSIONAL_WEIGHT_PATTERN, 'INVALID_DIMENSIONAL_WEIGHT_FORMAT')
      .refine(isDesiAtLeastMin, 'INVALID_DIMENSIONAL_WEIGHT_TOO_SMALL')
      .refine(isDesiAtMostMax, 'INVALID_DIMENSIONAL_WEIGHT_TOO_LARGE')
      .nullable()
      .openapi({
        description:
          'Same shape and range as the single-variant endpoint (a seller desi is at ' +
          'least 1). Applied uniformly to every ' +
          'listed variant. Null clears the override on all of them.',
        example: '1.50',
      }),
  })
  .openapi('BulkUpdateVariantDimensionalWeightBody');

export const BulkUpdateVariantDimensionalWeightResponseSchema = z
  .object({
    updated: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        description:
          'How many variants in the request actually matched the org+store filter and ' +
          'received the new value. May be less than variantIds.length if some IDs were ' +
          'stale (variant deleted or moved stores between selection and submit).',
        example: 12,
      }),
  })
  .openapi('BulkUpdateVariantDimensionalWeightResponse');
