import { z } from '@hono/zod-openapi';

import { COST_WRITE_MAX_VARIANT_IDS, MAX_COST_LINK_QUANTITY } from '@pazarsync/utils';

/**
 * Id-list bounds of the attach, detach and replace bodies. The today-order
 * impact preview reuses them, so a preview accepts every selection these
 * writes accept. The variant id bound is the shared cost write bound, which the
 * web quick-cost inputs read too.
 */
export const ATTACHMENT_PROFILE_IDS_MIN = 1;
export const ATTACHMENT_PROFILE_IDS_MAX = 100;
export const ATTACHMENT_VARIANT_IDS_MIN = 1;
export const ATTACHMENT_VARIANT_IDS_MAX = COST_WRITE_MAX_VARIANT_IDS;

/**
 * How many of the profile's unit a variant contains: a whole number from 1 to
 * MAX_COST_LINK_QUANTITY. Every refusal, a missing value included, carries one code.
 */
const costLinkQuantitySchema = z
  .number('INVALID_QUANTITY')
  .int('INVALID_QUANTITY')
  .min(1, 'INVALID_QUANTITY')
  .max(MAX_COST_LINK_QUANTITY, 'INVALID_QUANTITY');

/**
 * Validated body for POST /organizations/:orgId/cost-profile-attachments/detach,
 * and the id lists of the attach body (attachBodySchema).
 *
 * Both attach and detach require at least one profileId and at least one
 * variantId, and apply the Cartesian product (every profile with every variant).
 */
export const attachmentBodySchema = z
  .object({
    profileIds: z
      .array(z.string().uuid())
      .min(ATTACHMENT_PROFILE_IDS_MIN)
      .max(ATTACHMENT_PROFILE_IDS_MAX)
      .openapi({
        description: 'UUIDs of cost profiles to attach or detach. At least 1, max 100.',
        example: ['a1b2c3d4-e5f6-7890-abcd-ef1234567890'],
      }),
    variantIds: z
      .array(z.string().uuid())
      .min(ATTACHMENT_VARIANT_IDS_MIN)
      .max(ATTACHMENT_VARIANT_IDS_MAX)
      .openapi({
        description: 'UUIDs of product variants to attach or detach from. At least 1, max 500.',
        example: ['b4e2c1a0-9d3f-47e5-8a1b-6c5d4e3f2a1b'],
      }),
  })
  .openapi('AttachmentBody');

export type AttachmentBody = z.infer<typeof attachmentBodySchema>;

/**
 * Validated body for POST /organizations/:orgId/cost-profile-attachments/attach: the id
 * lists of the detach body and an optional link quantity.
 */
export const attachBodySchema = z
  .object({
    ...attachmentBodySchema.shape,
    quantity: costLinkQuantitySchema.optional().openapi({
      description:
        "How many of the profile's unit each listed variant contains (1 to " +
        `${MAX_COST_LINK_QUANTITY}): the variant's cost is the profile's amount times this ` +
        'quantity. Omitted: a new link gets 1 and an existing link keeps its quantity. ' +
        'Sent: a new link gets it and an ' +
        'existing link is changed to it. Only for purchase cost (COGS) profiles: with an ' +
        'extra expense profile in `profileIds` the request answers 422 ' +
        'QUANTITY_ONLY_FOR_PURCHASE_COST on `quantity`.',
      example: 10,
    }),
  })
  .openapi('AttachBody');

export type AttachBody = z.infer<typeof attachBodySchema>;

/**
 * Validated body for
 * PATCH /organizations/:orgId/variants/:variantId/cost-profiles/:profileId.
 */
export const costLinkQuantityBodySchema = z
  .object({
    quantity: costLinkQuantitySchema.openapi({
      description:
        `How many of the profile's unit the variant contains (1 to ${MAX_COST_LINK_QUANTITY}): ` +
        "the variant's cost is the profile's amount times this quantity.",
      example: 10,
    }),
  })
  .openapi('CostLinkQuantityBody');

export type CostLinkQuantityBody = z.infer<typeof costLinkQuantityBodySchema>;

/**
 * Validated body for POST /organizations/:orgId/cost-profile-attachments/replace.
 *
 * Replace atomically sets each listed variant's shared cost profiles to exactly
 * `profileIds`. An empty `profileIds` array is valid and means "clear every
 * shared profile of the listed variants"; their quick amount stays.
 */
export const replaceBodySchema = z
  .object({
    variantIds: z
      .array(z.string().uuid())
      .min(ATTACHMENT_VARIANT_IDS_MIN)
      .max(ATTACHMENT_VARIANT_IDS_MAX)
      .openapi({
        description: 'UUIDs of product variants whose profile set will be replaced.',
        example: ['b4e2c1a0-9d3f-47e5-8a1b-6c5d4e3f2a1b'],
      }),
    profileIds: z
      .array(z.string().uuid())
      .max(ATTACHMENT_PROFILE_IDS_MAX)
      .openapi({
        description:
          'UUIDs of shared cost profiles to assign. Empty array clears every shared profile ' +
          'of the listed variants; their quick amount stays.',
        example: ['a1b2c3d4-e5f6-7890-abcd-ef1234567890'],
      }),
  })
  .openapi('ReplaceBody');

export type ReplaceBody = z.infer<typeof replaceBodySchema>;
