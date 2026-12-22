import { z } from '@hono/zod-openapi';

import { QUICK_COST_MAX_VARIANTS } from '../config/cost-write-limits';
import { amountGrossSchema, costProfileNameSchema, vatRateSchema } from './cost-profile.validator';

/**
 * Bodies and responses of the quick-cost routes (cost entry redesign, slice 1, plan
 * D11): PUT /organizations/{orgId}/quick-costs writes a quick amount (a variant's own,
 * nameless product cost (COGS) profile) on its targets, POST
 * /organizations/{orgId}/quick-costs/clear removes it, POST
 * /organizations/{orgId}/quick-costs/convert turns it into a named profile.
 */

// Placeholder ids for the OpenAPI examples (never real data).
const EXAMPLE_VARIANT_ID = 'b4e2c1a0-9d3f-47e5-8a1b-6c5d4e3f2a1b';
const EXAMPLE_PRODUCT_ID = 'c7d8e9f0-1a2b-4c3d-9e4f-5a6b7c8d9e0f';

/**
 * The variants a quick-cost write targets: listed variants, or every variant of one
 * product. Every target must be in the organization and in one store the caller may
 * access. Duplicate variant ids are deduped on the server.
 */
export const QuickCostTargetSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal('VARIANTS'),
      variantIds: z
        .array(z.string().uuid())
        .min(1)
        .max(QUICK_COST_MAX_VARIANTS)
        .openapi({
          description:
            'UUIDs of the product variants. At least 1, max 500, all in one store. A variant ' +
            'outside the organization, outside an accessible store or in a second store ' +
            'answers 422 COST_PROFILE_VARIANT_ORG_MISMATCH.',
          example: [EXAMPLE_VARIANT_ID],
        }),
    }),
    z.object({
      kind: z.literal('PRODUCT'),
      productId: z
        .string()
        .uuid()
        .openapi({
          description:
            'A product of an accessible store; every one of its variants is a target. ' +
            'Another id answers 404. A product with more than 500 variants answers 422 ' +
            'QUICK_COST_TOO_MANY_VARIANTS on `target`.',
          example: EXAMPLE_PRODUCT_ID,
        }),
    }),
  ])
  .openapi('QuickCostTarget', {
    description:
      'The variants to write: listed variants (VARIANTS) or every variant of one product ' +
      '(PRODUCT).',
    example: { kind: 'VARIANTS', variantIds: [EXAMPLE_VARIANT_ID] },
  });

export type QuickCostTarget = z.infer<typeof QuickCostTargetSchema>;

export const SetQuickCostInputSchema = z
  .object({
    target: QuickCostTargetSchema,
    // The shared amount field: its format and the Decimal(12,2) ceiling (AMOUNT_TOO_LARGE).
    amountGross: amountGrossSchema.openapi({
      description:
        'The purchase cost per unit, VAT included. Decimal string, at most 2 fraction ' +
        'digits; "0" is a valid amount.',
      example: '150.00',
    }),
    vatRate: vatRateSchema.optional().openapi({
      description:
        'VAT rate of the amount as a whole-number percentage (0-100). Omitted: each target ' +
        'takes the rate of its own quick amount profile, also after that amount was cleared ' +
        'or turned into a named profile that is still attached, ' +
        'else its marketplace sale VAT rate; a target with neither answers 422 ' +
        'QUICK_COST_VAT_RATE_REQUIRED on `vatRate`. The variant cost-profile read returns ' +
        'this rate as `defaultQuickVatRate`.',
      example: 20,
    }),
    detachPurchaseProfiles: z
      .boolean()
      .default(false)
      .openapi({
        description:
          'Detach the targets from their non-archived product cost (COGS) profiles. False: a ' +
          'target with such a link answers 409 QUICK_COST_PURCHASE_PROFILE_CONFLICT. Links to ' +
          'archived product cost profiles are always removed.',
        example: false,
      }),
  })
  .openapi('SetQuickCostInput');

export type SetQuickCostInput = z.infer<typeof SetQuickCostInputSchema>;

export const ClearQuickCostInputSchema = z
  .object({
    target: QuickCostTargetSchema,
  })
  .openapi('ClearQuickCostInput');

export type ClearQuickCostInput = z.infer<typeof ClearQuickCostInputSchema>;

export const ConvertQuickCostInputSchema = z
  .object({
    variantId: z
      .string()
      .uuid()
      .openapi({
        description:
          'UUID of the product variant whose quick amount becomes a profile. A variant outside ' +
          'the organization or an accessible store answers 422 ' +
          'COST_PROFILE_VARIANT_ORG_MISMATCH; a variant without a quick amount answers 404 ' +
          'QUICK_COST_NOT_FOUND.',
        example: EXAMPLE_VARIANT_ID,
      }),
    // The profile name rule: trimmed, NAME_REQUIRED when blank, NAME_TOO_LONG past the cap.
    name: costProfileNameSchema.openapi({
      description:
        'The name the profile takes. Trimmed; unique within the store (409 ' +
        'COST_PROFILE_NAME_TAKEN otherwise).',
      example: 'Flag 100x150',
    }),
  })
  .openapi('ConvertQuickCostInput');

export type ConvertQuickCostInput = z.infer<typeof ConvertQuickCostInputSchema>;

export const SetQuickCostResponseSchema = z
  .object({
    changedVariantCount: z
      .number()
      .int()
      .openapi({
        description:
          'Targets whose purchase cost changed: a purchase cost profile link removed, a quick ' +
          'amount created or changed, or a quick amount link created. 0 when the targets ' +
          'already had this amount and VAT rate.',
      }),
    bufferEntriesPromoted: z
      .number()
      .int()
      .openapi({
        description:
          'Live Performance buffer entries flipped from PENDING to PROMOTING because this write made ' +
          'their order fully calculable.',
      }),
  })
  .openapi('SetQuickCostResponse');

export const ClearQuickCostResponseSchema = z
  .object({
    clearedVariantCount: z
      .number()
      .int()
      .openapi({
        description:
          'Targets whose quick amount link was removed. The quick amount and its history stay; ' +
          'a later write reuses them.',
      }),
  })
  .openapi('ClearQuickCostResponse');
