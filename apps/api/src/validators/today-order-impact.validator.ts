import { z } from '@hono/zod-openapi';

import {
  TODAY_IMPACT_PRODUCT_SAMPLE_LIMIT,
  TODAY_ORDER_IMPACT_KINDS,
} from '../services/today-order-impact.service';
// The same id-list bounds as the cost-profile attach/detach body.
import {
  ATTACHMENT_PROFILE_IDS_MAX,
  ATTACHMENT_PROFILE_IDS_MIN,
  ATTACHMENT_VARIANT_IDS_MAX,
  ATTACHMENT_VARIANT_IDS_MIN,
} from './cost-profile-attachment.validator';

/**
 * Body and response of
 * POST /organizations/{orgId}/stores/{storeId}/live-performance/today-order-impact:
 * a read-only preview of how many of today's orders a cost or desi change reaches.
 */

const [
  COST_PROFILE_EDIT,
  COST_PROFILE_ARCHIVE,
  COST_DETACH,
  DESI_CLEAR,
  QUICK_COST_SET,
  QUICK_COST_CLEAR,
] = TODAY_ORDER_IMPACT_KINDS;

// Placeholder ids for the OpenAPI examples (never real data).
const EXAMPLE_PROFILE_ID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
const EXAMPLE_VARIANT_ID = 'b4e2c1a0-9d3f-47e5-8a1b-6c5d4e3f2a1b';
const EXAMPLE_PRODUCT_ID = 'c7d8e9f0-1a2b-4c3d-9e4f-5a6b7c8d9e0f';

const profileIdSchema = z.string().uuid().openapi({
  description: 'A cost profile of the store. Another id answers 404 COST_PROFILE_NOT_FOUND.',
  example: EXAMPLE_PROFILE_ID,
});

const variantIdsSchema = z
  .array(z.string().uuid())
  .min(ATTACHMENT_VARIANT_IDS_MIN)
  .max(ATTACHMENT_VARIANT_IDS_MAX)
  .openapi({
    description:
      'UUIDs of product variants of the store. At least 1, max 500. Ids outside the store ' +
      'are dropped and contribute nothing.',
    example: [EXAMPLE_VARIANT_ID],
  });

export const TodayOrderImpactChangeSchema = z
  .discriminatedUnion('kind', [
    z.object({
      kind: z.literal(COST_PROFILE_EDIT),
      profileId: profileIdSchema,
      originVariantId: z
        .string()
        .uuid()
        .optional()
        .openapi({
          description:
            'The variant the edit is started from. Its product is not counted as another ' +
            'product; a variant outside the store answers 404.',
          example: EXAMPLE_VARIANT_ID,
        }),
    }),
    z.object({
      kind: z.literal(COST_PROFILE_ARCHIVE),
      profileId: profileIdSchema,
    }),
    z.object({
      kind: z.literal(COST_DETACH),
      profileIds: z
        .array(z.string().uuid())
        .min(ATTACHMENT_PROFILE_IDS_MIN)
        .max(ATTACHMENT_PROFILE_IDS_MAX)
        .openapi({
          description: 'UUIDs of the cost profiles to detach. At least 1, max 100.',
          example: [EXAMPLE_PROFILE_ID],
        }),
      variantIds: variantIdsSchema,
    }),
    z.object({
      kind: z.literal(DESI_CLEAR),
      variantIds: variantIdsSchema,
    }),
    z.object({
      kind: z.literal(QUICK_COST_SET),
      variantIds: variantIdsSchema,
    }),
    z.object({
      kind: z.literal(QUICK_COST_CLEAR),
      variantIds: variantIdsSchema,
    }),
  ])
  .openapi('TodayOrderImpactChange', {
    description:
      'The change to preview: an amount, VAT or type edit of a cost profile ' +
      '(COST_PROFILE_EDIT), archiving a cost profile (COST_PROFILE_ARCHIVE), detaching cost ' +
      'profiles from variants (COST_DETACH), clearing the seller desi of variants ' +
      '(DESI_CLEAR), setting the quick amount of variants (QUICK_COST_SET; every variant of ' +
      'the store in the list is recalculated and none is left without a cost, also when its ' +
      'purchase profiles are detached) or clearing it (QUICK_COST_CLEAR; only the variants ' +
      'that have a quick amount are recalculated, and those left with no other active cost ' +
      'profile are left without a cost).',
    example: { kind: COST_PROFILE_EDIT, profileId: EXAMPLE_PROFILE_ID },
  });

const countSchema = z.number().int().nonnegative();

export const TodayOrderImpactSchema = z
  .object({
    businessDate: z.iso.date().openapi({
      description: "The open (today's) Istanbul business date the counts describe (YYYY-MM-DD).",
      example: '2026-05-24',
    }),
    changedOrderCount: countSchema.openapi({
      description:
        "Today's stored orders of the store (not cancelled) whose profit the change " +
        'recalculates. Buffered (waiting) orders are not counted.',
      example: 3,
    }),
    uncalculableOrderCount: countSchema.openapi({
      description:
        "Today's orders of the store that carry a line the change leaves without a cost or a " +
        'desi: the stored orders of changedOrderCount that do, plus the buffered (waiting) ' +
        'orders of today still waiting to become orders (not permanently failed) that do, ' +
        'so it can exceed changedOrderCount. Unless fixed before the day ends (00:00 Istanbul) ' +
        'they stay out of profit for good.',
      example: 0,
    }),
    linkedProductCount: countSchema.openapi({
      description:
        'COST_PROFILE_EDIT only (else 0): the distinct products of the store the profile is ' +
        'linked to. Sizes (variants) of one product count once.',
      example: 2,
    }),
    linkedVariantCount: countSchema.openapi({
      description:
        'COST_PROFILE_EDIT only (else 0): the distinct variants of the store the profile is ' +
        'linked to; the variant of originVariantId is counted when it is linked to the changed ' +
        'profile. Each size (variant) of a product counts once. 0 for an archived profile.',
      example: 3,
    }),
    linkedNotOnSaleVariantCount: countSchema.openapi({
      description:
        'COST_PROFILE_EDIT only (else 0): of linkedVariantCount, the variants that are not on ' +
        'sale on the products page (status other than ON_SALE, or no longer in the marketplace ' +
        'feed). 0 for an archived profile.',
      example: 1,
    }),
    otherProductCount: countSchema.openapi({
      description:
        'COST_PROFILE_EDIT only (else 0): those products except the product of ' +
        'originVariantId (all of them without an origin).',
      example: 1,
    }),
    sharedAcrossProducts: z.boolean().openapi({
      description:
        'COST_PROFILE_EDIT only (else false): true when the edit reaches another product than ' +
        'the one it is started from (with an origin: otherProductCount >= 1; without one: ' +
        'linkedProductCount >= 2).',
      example: true,
    }),
    otherProducts: z
      .array(
        z.object({
          productId: z.string().uuid().openapi({ example: EXAMPLE_PRODUCT_ID }),
          title: z.string().openapi({ example: 'Example product' }),
          imageUrl: z.string().nullable().openapi({
            description: "The product's primary image, null without one.",
            example: null,
          }),
        }),
      )
      .max(TODAY_IMPACT_PRODUCT_SAMPLE_LIMIT)
      .openapi({
        description: `At most ${TODAY_IMPACT_PRODUCT_SAMPLE_LIMIT} of the other products, ordered by title.`,
      }),
  })
  .openapi('TodayOrderImpact');
