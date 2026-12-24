import { createRoute, z } from '@hono/zod-openapi';

import { createSubApp } from '../../lib/create-hono-app';
import { ForbiddenError } from '../../lib/errors';
import { getMembershipRole } from '../../lib/org-member-lookup';
import { accessibleStoreIds } from '../../lib/require-store-access';
import { requireSharedProfileName } from '../../lib/shared-cost-profile';
import { Common429Response, ProblemDetailsSchema, RateLimitHeaders } from '../../openapi';
import * as attachmentService from '../../services/cost-profile-attachment.service';
import { VariantCostProfileSchema } from '../../validators/cost-profile.validator';
import {
  PER_ORDER_COST_TRY_DESCRIPTION,
  QuickAmountSchema,
} from '../../validators/product.validator';

const app = createSubApp<{ Variables: { userId: string } }>();

const variantParams = z.object({
  orgId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'orgId', in: 'path' } }),
  variantId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'variantId', in: 'path' } }),
});

const listVariantCostProfilesResponseSchema = z
  .object({
    data: z.array(VariantCostProfileSchema),
    quickAmount: QuickAmountSchema.nullable().openapi({
      description:
        "The variant's quick amount, or null when it has none. It is never one of the " +
        'profiles in data.',
    }),
    currentCostTry: z
      .string()
      .nullable()
      .openapi({
        description:
          'Live TL cost of one unit sold: the sum of every active PER_UNIT cost profile of the ' +
          'variant, each amount times its link quantity, the quick amount and the per-unit extra ' +
          'expenses included: the same value and format as the products list field of the same ' +
          'name. The expenses charged once per order are not in it (see perOrderCostTry). It ' +
          'does not say whether the variant is costed (only a purchase cost does). Null when ' +
          'the variant has no active PER_UNIT cost link. Decimal string.',
        example: '45.75',
      }),
    perOrderCostTry: z.string().nullable().openapi({
      description: PER_ORDER_COST_TRY_DESCRIPTION,
      example: '4.00',
    }),
    defaultQuickVatRate: z
      .number()
      .nullable()
      .openapi({
        description:
          'The VAT rate (whole-number percentage) a quick-cost set without `vatRate` applies ' +
          "to this variant: the rate of the variant's own quick amount profile, also after " +
          'that amount was cleared, else its marketplace sale VAT rate. Null when neither ' +
          'exists; such a set answers 422 QUICK_COST_VAT_RATE_REQUIRED.',
        example: 20,
      }),
  })
  .openapi('ListVariantCostProfilesResponse');

const listVariantCostProfilesRoute = createRoute({
  method: 'get',
  path: '/organizations/{orgId}/variants/{variantId}/cost-profiles',
  tags: ['Variants'],
  summary: 'List cost profiles attached to a product variant',
  description:
    'Returns all non-archived cost profiles currently linked to the product variant, each ' +
    'with the quantity of its link, ordered by profile name, then id, and the variant quick ' +
    'amount (a purchase cost for this variant only, never listed as a profile) or null. The ' +
    'variant must belong to the organization.',
  security: [{ bearerAuth: [] }],
  request: { params: variantParams },
  responses: {
    200: {
      content: { 'application/json': { schema: listVariantCostProfilesResponseSchema } },
      description: 'Cost profiles attached to the variant',
      headers: RateLimitHeaders,
    },
    401: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Missing or invalid auth token',
    },
    403: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Not a member of this organization',
    },
    422: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Variant not found or belongs to a different organization',
    },
    429: Common429Response,
  },
});

app.openapi(listVariantCostProfilesRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId, variantId } = c.req.valid('param');

  // Membership → 403. Then narrow to the caller's accessible stores so a
  // MEMBER/VIEWER can't read the cost profiles of a variant in a store they
  // weren't granted — 422 non-disclosure, same as a cross-org variant. `null`
  // = OWNER/ADMIN (every store).
  const role = await getMembershipRole(userId, orgId);
  if (role === null) {
    throw new ForbiddenError('Not a member of this organization');
  }
  const storeIds = await accessibleStoreIds(userId, orgId, role);

  const { profiles, quickAmount, currentCostTry, perOrderCostTry, defaultQuickVatRate } =
    await attachmentService.listCostProfilesForVariant(orgId, variantId, storeIds);

  const data = profiles.map(
    (profile): z.infer<typeof VariantCostProfileSchema> => ({
      id: profile.id,
      organizationId: profile.organizationId,
      storeId: profile.storeId,
      name: requireSharedProfileName(profile),
      type: profile.type,
      chargeBasis: profile.chargeBasis,
      amountGross: profile.amountGross.toString(),
      vatRate: Number(profile.vatRate),
      note: profile.note,
      archivedAt: profile.archivedAt?.toISOString() ?? null,
      createdBy: profile.createdBy,
      updatedBy: profile.updatedBy,
      createdAt: profile.createdAt.toISOString(),
      updatedAt: profile.updatedAt.toISOString(),
      linkQuantity: profile.linkQuantity,
    }),
  );

  return c.json({ data, quickAmount, currentCostTry, perOrderCostTry, defaultQuickVatRate }, 200);
});

export default app;
