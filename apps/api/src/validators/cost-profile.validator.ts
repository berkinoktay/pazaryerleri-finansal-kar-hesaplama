import { z } from '@hono/zod-openapi';
import { Decimal } from 'decimal.js';

import { CostChargeBasis, CostProfileType } from '@pazarsync/db/enums';
import {
  COST_AMOUNT_GROSS_MAX,
  COST_PROFILE_NAME_MAX_LENGTH,
  COST_PROFILE_NOTE_MAX_LENGTH,
  COST_VAT_RATE_MAX,
} from '@pazarsync/utils';

import { CursorMetaSchema } from '../openapi';
import { RESTORE_LINKS_MODES } from '../services/cost-profile.service';

// ─── Shared field schemas ───────────────────────────────────────────────────

const CostProfileTypeSchema = z.enum(CostProfileType).openapi({
  description:
    "The profile's role. COGS: the product cost, the purchase cost of the product. OTHER: an extra expense added on top of it. Fixed when the profile is created.",
  example: 'COGS',
});

const CHARGE_BASIS_DESCRIPTION =
  'How the amount is charged. PER_UNIT: for every unit sold. PER_ORDER: once per package of an ' +
  'order, however many products and units it holds, split equally over its products.';

const ChargeBasisSchema = z.enum(CostChargeBasis).openapi({
  description: `${CHARGE_BASIS_DESCRIPTION} A product cost (COGS) is always PER_UNIT.`,
  example: 'PER_UNIT',
});

// The VAT rate field WITHOUT a default. Zod 4 still applies a default inside
// `.partial()`, so a default on the shared base object would make a PATCH that
// omits vatRate store 0. Only the create payload defaults it. The quick-cost
// validator reuses it.
export const vatRateSchema = z
  .number()
  .int('VAT_RATE_MUST_BE_INTEGER')
  .min(0, 'VAT_RATE_TOO_SMALL')
  .max(COST_VAT_RATE_MAX, 'VAT_RATE_TOO_LARGE');

const AMOUNT_FORMAT = /^\d+(\.\d{1,2})?$/;

/**
 * The gross (VAT-included) amount field: a decimal string with at most two fraction
 * digits, capped at the Decimal(12,2) column's ceiling so a too-large amount (a pasted
 * barcode) answers 422 AMOUNT_TOO_LARGE instead of overflowing the column (a 500). Zod
 * still runs the refine after the format check has failed, and `new Decimal('abc')`
 * throws, so the predicate passes every string the format check refuses and leaves it
 * to that check (which reports AMOUNT_INVALID_FORMAT alone). The quick-cost validator
 * reuses it.
 */
export const amountGrossSchema = z
  .string()
  .regex(AMOUNT_FORMAT, 'AMOUNT_INVALID_FORMAT')
  .refine(
    (value) => !AMOUNT_FORMAT.test(value) || new Decimal(value).lte(COST_AMOUNT_GROSS_MAX),
    'AMOUNT_TOO_LARGE',
  );

const VAT_RATE_OPENAPI = {
  description: 'VAT rate as a whole-number percentage (0–100).',
  example: 18,
} as const;

// The note field, trimmed and capped. The create payload takes it optional; the update
// payload also takes null, which clears a saved note.
const noteSchema = z.string().trim().max(COST_PROFILE_NOTE_MAX_LENGTH, 'NOTE_TOO_LONG');

// The profile name field, trimmed and capped, without OpenAPI metadata. The quick-cost
// validator reuses it for the name a quick amount takes when it becomes a profile.
export const costProfileNameSchema = z
  .string()
  .trim()
  .min(1, 'NAME_REQUIRED')
  .max(COST_PROFILE_NAME_MAX_LENGTH, 'NAME_TOO_LONG');

// ─── Base object (shared between create and update) ──────────────────────────
// Split the base object so create and update share the same field shapes. No
// field of the base object carries a default (see vatRateSchema).

const costProfileBaseObject = z.object({
  name: costProfileNameSchema.openapi({
    description: 'Profile display name. Unique within the store.',
    example: 'Flag 100x150',
  }),
  type: CostProfileTypeSchema,
  amountGross: amountGrossSchema.openapi({
    description:
      'VAT-included amount. Decimal string, at most 2 fraction digits, at most 9999999999.99.',
    example: '25.50',
  }),
  vatRate: vatRateSchema.openapi(VAT_RATE_OPENAPI),
  chargeBasis: ChargeBasisSchema.optional().openapi({
    description:
      `${CHARGE_BASIS_DESCRIPTION} Only an extra expense (OTHER) can be PER_ORDER; on a ` +
      'product cost (COGS) it answers 422 CHARGE_BASIS_ONLY_FOR_EXTRA_EXPENSE. Omitted when ' +
      'creating: PER_UNIT. Omitted when updating: the saved basis stays.',
    example: 'PER_ORDER',
  }),
  note: noteSchema.optional().openapi({
    description: 'Optional free-text note for the profile.',
    example: 'Kumaş + dikiş maliyeti',
  }),
});

// ─── Create payload ─────────────────────────────────────────────────────────

/**
 * Validated create payload for POST /v1/organizations/:orgId/cost-profiles.
 */
export const createCostProfileSchema = costProfileBaseObject
  .extend({
    // A new profile without a VAT rate is VAT-free.
    vatRate: vatRateSchema.default(0).openapi(VAT_RATE_OPENAPI),
    // A cost profile belongs to exactly one store (store = operational boundary).
    // The store the caller is creating under; validated store∈org + access at the route.
    storeId: z
      .string()
      .uuid('INVALID_STORE_ID')
      .openapi({ description: 'The store this cost profile belongs to.' }),
  })
  .openapi('CreateCostProfileInput');

export type CreateCostProfileInput = z.infer<typeof createCostProfileSchema>;

// ─── Update payload ─────────────────────────────────────────────────────────

/**
 * PATCH payload — all fields optional, none defaulted. Only the provided fields
 * are changed; an omitted field stays undefined and keeps its stored value. A null
 * note clears the saved note. `type` is not part of it: a profile's role is fixed at
 * creation, and a `type` in the body is stripped like any other unknown key.
 */
export const updateCostProfileSchema = costProfileBaseObject
  .omit({ type: true })
  .partial()
  .extend({
    note: noteSchema.nullable().optional().openapi({
      description:
        'Free-text note for the profile. null clears the saved note; an omitted note keeps it.',
      example: null,
    }),
  })
  .openapi('UpdateCostProfileInput');

export type UpdateCostProfileInput = z.infer<typeof updateCostProfileSchema>;

// ─── List query params ───────────────────────────────────────────────────────

/**
 * Query params for GET /v1/organizations/:orgId/cost-profiles.
 * Cursor-based pagination: `cursor` is an opaque string from the previous
 * page's `meta.nextCursor`. `limit` defaults to 25, max 100.
 */
export const listCostProfilesQuerySchema = z
  .object({
    // REQUIRED: cost profiles are store-scoped, so the list is always for one
    // store (the active store). Validated store∈org + access at the route.
    storeId: z
      .string()
      .uuid('INVALID_STORE_ID')
      .openapi({ description: 'The store whose cost profiles to list.' }),
    type: CostProfileTypeSchema.optional().openapi({
      description: 'Filter by role. Omit to return both roles.',
    }),
    archived: z
      .enum(['true', 'false'])
      .optional()
      .transform((v) => (v === 'true' ? true : v === 'false' ? false : undefined))
      .openapi({
        description: 'Filter by archive state. Omit to return only active (non-archived) profiles.',
        example: 'false',
      }),
    // As long as the longest name a profile can hold, so a pasted full name still searches.
    q: z.string().trim().min(1).max(COST_PROFILE_NAME_MAX_LENGTH).optional().openapi({
      description:
        'Case-insensitive substring match on the name with Turkish letter folding (İ, I, ı and i match one another).',
      example: 'flag',
    }),
    cursor: z
      .string()
      .optional()
      .openapi({ description: 'Opaque pagination cursor from previous page meta.nextCursor.' }),
    limit: z.coerce
      .number()
      .int()
      .min(1, 'LIMIT_TOO_SMALL')
      .max(100, 'LIMIT_TOO_LARGE')
      .default(25)
      .openapi({ description: 'Page size (1–100). Default 25.', example: 25 }),
  })
  .openapi('ListCostProfilesQuery');

export type ListCostProfilesQuery = z.infer<typeof listCostProfilesQuerySchema>;

// ─── Response schemas ────────────────────────────────────────────────────────

// The bare response object, so a response that extends it (restore, list item, variant
// link) does not inherit the `CostProfile` registry name.
const costProfileResponseObject = z.object({
  id: z.string().uuid().openapi({ example: 'a1b2c3d4-e5f6-7890-abcd-ef1234567890' }),
  organizationId: z.string().uuid().openapi({ example: 'b4e2c1a0-9d3f-47e5-8a1b-6c5d4e3f2a1b' }),
  storeId: z.string().uuid().openapi({ example: 'c5f3d2b1-0e4a-58f6-9b2c-7d6e5f4a3b2c' }),
  name: z.string().openapi({ example: 'Flag 100x150' }),
  type: CostProfileTypeSchema,
  chargeBasis: ChargeBasisSchema,
  amountGross: z
    .string()
    .openapi({ description: 'KDV-dahil tutar (decimal string)', example: '25.50' }),
  vatRate: z.number().openapi({ example: 18 }),
  note: z.string().nullable().openapi({ example: null }),
  archivedAt: z.string().datetime().nullable().openapi({ example: null }),
  createdBy: z.string().uuid().nullable().openapi({ example: null }),
  updatedBy: z.string().uuid().nullable().openapi({ example: null }),
  createdAt: z.string().datetime().openapi({ example: '2026-05-09T12:00:00Z' }),
  updatedAt: z.string().datetime().openapi({ example: '2026-05-09T12:00:00Z' }),
});

export const CostProfileSchema = costProfileResponseObject.openapi('CostProfile');

export type CostProfileResponse = z.infer<typeof CostProfileSchema>;

export const CostProfileListItemSchema = costProfileResponseObject
  .extend({
    attachedVariantCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        description:
          'Number of variants in the default listing scope (not delisted, not ARCHIVED) this ' +
          'profile is attached to: the variants the products list shows for this profile ' +
          '(`costProfileId`) when no other filter is set.',
        example: 9,
      }),
  })
  .openapi('CostProfileListItem');

export type CostProfileListItemResponse = z.infer<typeof CostProfileListItemSchema>;

/** A cost profile as one variant links it: the profile and the quantity of that link. */
export const VariantCostProfileSchema = costProfileResponseObject
  .extend({
    linkQuantity: z
      .number()
      .int()
      .positive()
      .openapi({
        description:
          "How many of the profile's unit the variant contains: a PER_UNIT profile costs the " +
          'variant `amountGross` times this quantity. Always 1 on an extra expense (OTHER) ' +
          'profile.',
        example: 10,
      }),
  })
  .openapi('VariantCostProfile');

// ─── Restore payload and response ────────────────────────────────────────────

/**
 * Optional body of POST /v1/organizations/:orgId/cost-profiles/:id/restore. The body
 * and its `links` field are both optional: a request without a body (or without
 * `links`) restores with the links kept, as the endpoint did before the field existed.
 * The handler applies that default itself (`links ?? 'KEEP'`): with an optional body the
 * route validates only a request that carries a JSON Content-Type, so a Zod default
 * would never run for a bodiless call.
 */
export const restoreCostProfileSchema = z
  .object({
    links: z
      .enum(RESTORE_LINKS_MODES)
      .optional()
      .openapi({
        description:
          "What the restore does with the profile's links. Omitted (or no body): KEEP. " +
          "KEEP: the profile is restored with its surviving links; today's orders of the " +
          'linked variants are priced again, earlier days stay as they ended. ' +
          'REMOVE: the profile is restored and every link it still has is removed ' +
          '(logged in cost_link_removals); no order of any day changes.',
        example: 'KEEP',
      }),
  })
  .openapi('RestoreCostProfileInput');

export type RestoreCostProfileInput = z.infer<typeof restoreCostProfileSchema>;

export const RestoreCostProfileResponseSchema = costProfileResponseObject
  .extend({
    changedVariantCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        description:
          "KEEP: the variants whose links were restored (their today's orders are priced " +
          'again). REMOVE: the distinct variants that lost a link. Counted inside the ' +
          "write's transaction.",
        example: 3,
      }),
  })
  .openapi('RestoreCostProfileResponse');

export const ListCostProfilesResponseSchema = z
  .object({
    data: z.array(CostProfileListItemSchema),
    meta: CursorMetaSchema,
  })
  .openapi('ListCostProfilesResponse');

// ─── Version response ────────────────────────────────────────────────────────

export const VersionChangerKindSchema = z
  .enum(['SYSTEM', 'SELF', 'MEMBER', 'FORMER_MEMBER', 'UNDISCLOSED'])
  .openapi({
    description:
      'Who made the change, as far as the caller may know. SYSTEM = no user. SELF = the caller. ' +
      'For a caller with members:read: MEMBER = a current member of this organization, ' +
      'FORMER_MEMBER = a user who is not a member (any more). For any other caller: ' +
      'UNDISCLOSED = someone else.',
  });

export type VersionChangerKind = z.infer<typeof VersionChangerKindSchema>;

export const CostProfileVersionSchema = z
  .object({
    id: z.string().uuid(),
    profileId: z.string().uuid(),
    organizationId: z.string().uuid(),
    version: z.number().int(),
    name: z.string().nullable().openapi({
      description:
        'Null for a version written while the profile was a quick amount, before it was turned into a named profile.',
    }),
    type: CostProfileTypeSchema,
    chargeBasis: ChargeBasisSchema,
    amountGross: z.string().openapi({ description: 'KDV-dahil tutar (decimal string)' }),
    vatRate: z.number(),
    note: z.string().nullable(),
    archivedAt: z.string().datetime().nullable(),
    changedFields: z.array(z.string()),
    changedBy: z.string().uuid().nullable().openapi({
      description: 'User id of the changer. Null when changedByKind is SYSTEM or UNDISCLOSED.',
    }),
    changedByKind: VersionChangerKindSchema,
    changedByName: z
      .string()
      .nullable()
      .openapi({
        description:
          'Full name of the changer, or their email when they have no full name. Set only when ' +
          'changedByKind is MEMBER.',
        example: 'Ayse Yilmaz',
      }),
    changedAt: z.string().datetime(),
    changeReason: z.string().nullable(),
  })
  .openapi('CostProfileVersion');

export type CostProfileVersionResponse = z.infer<typeof CostProfileVersionSchema>;

export const ListCostProfileVersionsResponseSchema = z
  .object({
    data: z.array(CostProfileVersionSchema),
    meta: CursorMetaSchema,
  })
  .openapi('ListCostProfileVersionsResponse');
