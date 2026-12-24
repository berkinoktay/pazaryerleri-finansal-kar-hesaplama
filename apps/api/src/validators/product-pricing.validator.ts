import { z } from '@hono/zod-openapi';
import { Decimal } from 'decimal.js';

import { SALE_PRICE_GROSS_MAX } from '../config/sale-price-limits';
import { TablePaginationQuerySchema, tablePaginated } from '../openapi';
import { COST_STATUSES } from './product.validator';

// ─── Shared field patterns ───────────────────────────────────────────────────

/** Decimal money string: up to 2 decimal places, may be negative. */
const moneyString = z.string().regex(/^-?\d+(\.\d{1,2})?$/, 'INVALID_MONEY_FORMAT');

/** Decimal percent string: up to 4 decimal places (margin/markup fields). */
const percentString = z.string().regex(/^-?\d+(\.\d{1,4})?$/, 'INVALID_PERCENT_FORMAT');

// ─── Enums ───────────────────────────────────────────────────────────────────

const CostStatusSchema = z.enum(COST_STATUSES).openapi({
  description:
    'Cost availability for this variant, as the scenario engine reads it. OK = the variant ' +
    'has a purchase cost (its quick amount or a product cost (COGS) profile) whose version ' +
    'effective at the scenario instant (now) is not archived. NO_PURCHASE_COST = no usable ' +
    'purchase cost: no quick amount or product cost (COGS) profile, no version, or the ' +
    'effective version is archived; an extra expense alone does not count.',
  example: 'OK',
});

const ShippingEstimateStatusSchema = z
  .enum(['OK', 'NO_CARRIER', 'NO_DESI', 'OWN_CONTRACT_EMPTY', 'DESI_OVERFLOW'])
  .openapi({
    description:
      'Shipping availability from the engine shipping estimate at the variant own sale price ' +
      '(the Barem / carrier tariff band is chosen at that price). A digital variant has no ' +
      'shipping and reads OK. OK = estimate computed. NO_CARRIER = no carrier ' +
      'configured on this store. NO_DESI = the variant has no desi (no seller desi and none ' +
      'from Trendyol), so no shipping can be priced; any stored desi is priced (a seller desi ' +
      'is at least 1). ' +
      'OWN_CONTRACT_EMPTY = own-contract store with no tariff row for this desi. ' +
      'DESI_OVERFLOW = variant desi exceeds carrier tariff coverage.',
    example: 'OK',
  });

const CommissionStatusSchema = z.enum(['OK', 'NO_RULE']).openapi({
  description:
    'Commission availability from the engine commission chain. OK = a rate resolved -- the ' +
    'commission tariff band covering the price in the current tariff period, else the synced ' +
    'product rate (a synced 0 counts as not sent), else the category / category+brand rule. ' +
    'NO_RULE = none applied.',
  example: 'OK',
});

/**
 * Quote-level failure reason. Superset of the scenario solver's failure set -- adds
 * NOT_CALCULABLE, returned when no price produced a computable statement (shipping or
 * commission missing), so the solver found no priceable point.
 */
export const QuoteReasonSchema = z
  .enum(['NOT_PRICE_SENSITIVE', 'UNREACHABLE_TARGET', 'NO_COST', 'NOT_CALCULABLE'])
  .openapi({
    description:
      'Why the price could not be solved. NOT_PRICE_SENSITIVE = net profit does not ' +
      'increase with price (commission + fees > margin). UNREACHABLE_TARGET = the ' +
      'requested target cannot be reached at any positive price, or only at one above ' +
      `${SALE_PRICE_GROSS_MAX}, the highest price that can be saved. ` +
      'NO_COST = the scenario has no usable purchase cost (same rule as the list ' +
      'NO_PURCHASE_COST), checked before the solver runs; or the target is a markup and the ' +
      'product cost and the per-unit extra expenses add up to 0, which the solver reports ' +
      '(extra expenses charged once per order alone are no base for a markup). ' +
      'NOT_CALCULABLE = no price produced a computable statement (shipping or commission missing).',
    example: 'UNREACHABLE_TARGET',
  });

/** The quote failure reason, the wire enum's own member type. */
export type QuoteReason = z.infer<typeof QuoteReasonSchema>;

// ─── List query ──────────────────────────────────────────────────────────────

const ProductPricingSortSchema = z
  .enum([
    'salePrice:asc',
    'salePrice:desc',
    'title:asc',
    'title:desc',
    'netProfit:asc',
    'netProfit:desc',
    'saleMarginPct:asc',
    'saleMarginPct:desc',
    'costMarkupPct:asc',
    'costMarkupPct:desc',
  ])
  .openapi({
    description:
      'Sort order for the product pricing list. ' +
      'Profit/margin/markup sorts: rows where the value is null (not calculable) sort last (NULLS LAST).',
    example: 'salePrice:asc',
  });

export const ListProductPricingQuerySchema = TablePaginationQuerySchema.extend({
  q: z
    .string()
    .trim()
    .min(1, 'INVALID_SEARCH_TOO_SHORT')
    .max(200, 'INVALID_SEARCH_TOO_LONG')
    .optional()
    .openapi({
      description: 'Case-insensitive substring match across barcode, SKU, and product name.',
      example: 'Nike',
    }),
  sortBy: ProductPricingSortSchema.optional(),
  calculableOnly: z
    .enum(['true', 'false'])
    .transform((v) => v === 'true')
    .optional()
    .openapi({
      description:
        "When 'true', returns only rows where calculable=true (cost + shipping + " +
        'commission all resolved). Useful for displaying only actionable variants.',
      example: 'false',
    }),
  profitStatus: z
    .enum(['profitable', 'breakeven', 'loss', 'all'])
    .default('all')
    .optional()
    .openapi({
      description:
        'Filter by forward profit direction. ' +
        'profitable: forwardNetProfit > 0. ' +
        'breakeven: forwardNetProfit = 0. ' +
        'loss: forwardNetProfit < 0. ' +
        'all: no filter (default). ' +
        'Not-calculable rows (forwardNetProfit IS NULL) are excluded by profitable/breakeven/loss.',
      example: 'profitable',
    }),
  marginMin: z
    .string()
    .regex(/^-?\d+(\.\d{1,4})?$/, 'INVALID_MARGIN_FORMAT')
    .optional()
    .openapi({
      description:
        'Minimum sale margin % (inclusive). Negative values allowed — margins can be negative.',
      example: '15.5',
    }),
  marginMax: z
    .string()
    .regex(/^-?\d+(\.\d{1,4})?$/, 'INVALID_MARGIN_FORMAT')
    .optional()
    .openapi({
      description:
        'Maximum sale margin % (inclusive). Negative values allowed — margins can be negative.',
      example: '80',
    }),
  categoryId: z.string().regex(/^\d+$/, 'INVALID_CATEGORY_ID').optional().openapi({
    description: 'Filter by product category (bigint as string).',
    example: '12345',
  }),
  brandId: z.string().regex(/^\d+$/, 'INVALID_BRAND_ID').optional().openapi({
    description: 'Filter by product brand (bigint as string).',
    example: '67890',
  }),
}).openapi('ListProductPricingQuery');

export type ListProductPricingQuery = z.infer<typeof ListProductPricingQuerySchema>;

// ─── List item ───────────────────────────────────────────────────────────────

export const ProductPricingItemSchema = z
  .object({
    variantId: z.string().uuid().openapi({
      example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    }),
    sku: z.string().openapi({ example: 'NK-AIR-42-WHT' }),
    barcode: z.string().openapi({ example: '8680000000001' }),
    productName: z.string().openapi({ example: 'Nike Air Max 90' }),
    salePrice: moneyString.openapi({
      description: 'Current list price (GROSS, VAT-inclusive), decimal string.',
      example: '1299.90',
    }),
    costStatus: CostStatusSchema,
    shippingEstimateStatus: ShippingEstimateStatusSchema,
    commissionStatus: CommissionStatusSchema,
    calculable: z.boolean().openapi({
      description:
        'True only when costStatus, shippingEstimateStatus and commissionStatus are all OK and ' +
        'the scenario produced a net profit. False otherwise, including when the profit could ' +
        "not be computed (the failure is logged server-side), and false when the variant's " +
        'sale price is 0 (a zero price is not scored).',
      example: true,
    }),
    netProfit: moneyString.nullable().openapi({
      description:
        'Net profit at the current sale price, computed by the scenario engine with the store ' +
        'profit settings (stopaj, negative net VAT floor). Null when calculable=false or the ' +
        'profit could not be computed (logged server-side).',
      example: '234.56',
    }),
    saleMarginPct: percentString.nullable().openapi({
      description:
        'Net profit over sale GROSS as a percent, rounded through the stored percent scale. ' +
        'Null when calculable=false or saleGross=0.',
      example: '18.05',
    }),
    costMarkupPct: percentString.nullable().openapi({
      description:
        'Net profit over cost GROSS as a percent, rounded through the stored percent scale. ' +
        'The cost includes the extra expenses charged once per order. Null when ' +
        'calculable=false and when the product cost and the per-unit extra expenses add up to ' +
        '0 (the expenses charged once per order alone are no base for the ratio).',
      example: '42.30',
    }),
    imageUrl: z.string().url().nullable().openapi({
      description: 'Primary product image URL (imageUrls[0]). Null if no image is attached.',
      example: 'https://cdn.example.com/p-123.jpg',
    }),
    cost: moneyString.nullable().openapi({
      description:
        'Gross cost (TRY) of the cost version(s) effective now, as the engine reads them, ' +
        'decimal string. The scenario is one unit in one package, so an extra expense charged ' +
        'once per order is included in full. Null when costStatus is not OK.',
      example: '250.00',
    }),
    categoryId: z
      .string()
      .regex(/^\d+$/)
      .nullable()
      .openapi({ description: 'Product category ID (bigint as string).', example: '12345' }),
    categoryName: z.string().nullable().openapi({ example: 'Ayakkabı' }),
    brandId: z
      .string()
      .regex(/^\d+$/)
      .nullable()
      .openapi({ description: 'Product brand ID (bigint as string).', example: '67890' }),
    brandName: z.string().nullable().openapi({ example: 'Nike' }),
  })
  .openapi('ProductPricingItem');

export type ProductPricingItem = z.infer<typeof ProductPricingItemSchema>;

// ─── List response ───────────────────────────────────────────────────────────

export const ListProductPricingResponseSchema = tablePaginated(ProductPricingItemSchema).openapi(
  'ListProductPricingResponse',
);

export type ListProductPricingResponse = z.infer<typeof ListProductPricingResponseSchema>;

// ─── Quote request ───────────────────────────────────────────────────────────

/**
 * Target value string: decimal, 0–4 decimal places, non-negative.
 * The regex disallows a leading minus sign, so negative values are rejected at
 * the pattern level. A negative margin/markup goal makes no practical sense and
 * the solver would produce a negative-price result anyway.
 */
const targetValueString = z.string().regex(/^\d+(\.\d{1,4})?$/, 'INVALID_TARGET_VALUE');

export const QuoteInputSchema = z
  .object({
    variantId: z.string().uuid('INVALID_VARIANT_ID'),
    target: z
      .object({
        type: z.enum(['margin', 'markup', 'profit'], {
          message: 'INVALID_TARGET_TYPE',
        }),
        value: targetValueString,
      })
      .openapi({
        description:
          'Pricing target to solve for. type=margin: solve for the sale price that yields ' +
          'the given net-profit / sale-GROSS percentage. type=markup: solve for the sale ' +
          'price yielding the given net-profit / cost-GROSS percentage, the cost including the ' +
          'extra expenses charged once per order. type=profit: solve for the sale price ' +
          'yielding the given absolute net profit (TRY).',
        example: { type: 'margin', value: '20' },
      }),
  })
  .openapi('QuoteInput');

export type QuoteInput = z.infer<typeof QuoteInputSchema>;

// ─── Quote response ───────────────────────────────────────────────────────────

export const QuoteBreakdownSchema = z
  .object({
    listGross: moneyString,
    sellerDiscountGross: moneyString,
    saleGross: moneyString,
    saleVat: moneyString,
    costGross: moneyString.openapi({
      description:
        'Seller cost incl. VAT, decimal string. The scenario is one unit in one package, so an ' +
        'extra expense charged once per order is included in full.',
      example: '112.00',
    }),
    costVat: moneyString,
    commissionGross: moneyString,
    commissionVat: moneyString,
    shippingGross: moneyString,
    shippingVat: moneyString,
    platformServiceGross: moneyString,
    platformServiceVat: moneyString,
    stoppage: moneyString,
    netVat: moneyString,
    netProfit: moneyString,
    saleMarginPct: percentString.nullable().openapi({
      description: 'Null when saleGross=0.',
      example: '20.00',
    }),
    costMarkupPct: percentString.nullable().openapi({
      description:
        'Net profit / costGross * 100. Null when the product cost and the per-unit extra ' +
        'expenses add up to 0 (extra expenses charged once per order alone are no base for the ' +
        'ratio).',
      example: '45.00',
    }),
    marketplaceFeesGross: moneyString.openapi({
      description:
        'Grouped marketplace deductions (commission + shipping + platform service + any ' +
        'micro-export fees). Backend-summed so the frontend never adds money.',
      example: '90.00',
    }),
    taxesGross: moneyString.openapi({
      description: 'Grouped taxes (stoppage + net VAT).',
      example: '47.00',
    }),
    totalDeductionsGross: moneyString.openapi({
      description: 'saleGross − netProfit — cost + marketplace fees + taxes.',
      example: '317.00',
    }),
  })
  .openapi('QuoteBreakdown');

export const QuoteResponseSchema = z
  .object({
    variantId: z.string().uuid().openapi({
      example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    }),
    calculable: z.boolean().openapi({
      description: 'Whether the solver produced a valid price for this target.',
      example: true,
    }),
    reason: QuoteReasonSchema.optional().openapi({
      description: 'Present only when calculable=false. Explains why the price could not be found.',
    }),
    price: moneyString.optional().openapi({
      description:
        'Solved sale price (GROSS, VAT-inclusive), decimal string: the lowest kurus price that ' +
        'meets the target, solved in closed form per price band (Barem / commission breakpoints), ' +
        'never by search. Present only when calculable=true.',
      example: '1499.90',
    }),
    priceDelta: moneyString.optional().openapi({
      description:
        'Signed price change vs the current sale price (solved − current, GROSS). ' +
        'Present only when calculable=true; negative when the price drops to hit the target.',
      example: '254.90',
    }),
    breakdown: QuoteBreakdownSchema.optional().openapi({
      description: 'Full profit breakdown at the solved price. Present only when calculable=true.',
    }),
  })
  .openapi('ProductPriceQuote');

export type QuoteResponse = z.infer<typeof QuoteResponseSchema>;

// ─── Price write request ───────────────────────────────────────────────────────

const SALE_PRICE_FORMAT = /^\d+(\.\d{1,2})?$/;

/**
 * A GROSS (VAT-inclusive) sale price: at most two decimals, above zero and no higher than
 * the price columns hold. Zod still runs the refines after the format check has failed,
 * and `new Decimal('abc')` throws, so each one passes a string the format check refuses
 * and leaves it to that check.
 */
const salePriceString = z
  .string()
  .regex(SALE_PRICE_FORMAT, 'INVALID_MONEY_FORMAT')
  .refine(
    (value) => !SALE_PRICE_FORMAT.test(value) || new Decimal(value).gt(0),
    'INVALID_SALE_PRICE',
  )
  .refine(
    (value) => !SALE_PRICE_FORMAT.test(value) || new Decimal(value).lte(SALE_PRICE_GROSS_MAX),
    'SALE_PRICE_TOO_LARGE',
  );

export const UpdatePriceInputSchema = z
  .object({
    variantId: z.string().uuid('INVALID_VARIANT_ID'),
    salePrice: salePriceString.openapi({
      description:
        'New sale price to write to the marketplace (GROSS, VAT-inclusive), decimal string. ' +
        `Must be strictly positive and at most ${SALE_PRICE_GROSS_MAX}. This is the price the ` +
        'product is offered at on the marketplace storefront (Trendyol `buyingPrice`).',
      example: '1499.90',
    }),
  })
  .openapi('UpdatePriceInput');

export type UpdatePriceInput = z.infer<typeof UpdatePriceInputSchema>;

// ─── Price write response ──────────────────────────────────────────────────────

const PriceWriteStatusSchema = z.enum(['SUCCESS', 'PENDING']).openapi({
  description:
    'Outcome of the price write. SUCCESS = the marketplace confirmed the item and the local ' +
    "sale price was updated. PENDING = the marketplace accepted the batch but didn't confirm " +
    'within the polling window — the local price was NOT updated; the change may still apply at ' +
    'the marketplace. A FAILED item does not return here — it is a 422 MARKETPLACE_WRITE_FAILED error.',
  example: 'SUCCESS',
});

export const UpdatePriceResponseSchema = z
  .object({
    status: PriceWriteStatusSchema,
    variantId: z.string().uuid().openapi({
      example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890',
    }),
    newSalePrice: moneyString.openapi({
      description: 'The submitted sale price (GROSS, VAT-inclusive), decimal string.',
      example: '1499.90',
    }),
    batchId: z.string().openapi({
      description: 'Trendyol batch id assigned to this price update (poll target).',
      example: '57a7229a-e345-4232-88ac-f4169b864293',
    }),
  })
  .openapi('UpdatePriceResponse');

export type UpdatePriceResponse = z.infer<typeof UpdatePriceResponseSchema>;
