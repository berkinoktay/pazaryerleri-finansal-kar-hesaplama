import { createRoute, z } from '@hono/zod-openapi';

import { CAPABILITIES } from '@pazarsync/utils';

import { createSubApp } from '../../lib/create-hono-app';
import { requireCapability } from '../../lib/require-capability';
import { accessibleStoreIds } from '../../lib/require-store-access';
import {
  Common429Response,
  CostWrite503Response,
  ProblemDetailsSchema,
  RateLimitHeaders,
} from '../../openapi';
import * as quickCostService from '../../services/quick-cost.service';
import {
  SetQuickCostInputSchema,
  SetQuickCostResponseSchema,
} from '../../validators/quick-cost.validator';

const app = createSubApp<{ Variables: { userId: string } }>();

const orgIdParam = z.object({
  orgId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'orgId', in: 'path' } }),
});

const setQuickCostRoute = createRoute({
  method: 'put',
  path: '/organizations/{orgId}/quick-costs',
  tags: ['QuickCosts'],
  summary: 'Set the quick amount of product variants',
  description:
    "Writes a quick amount (the purchase cost per unit, VAT included) on the target's " +
    'variants: listed variants, or every variant of one product. A variant without a quick ' +
    'amount gets one; a variant whose quick amount differs gets a new version of it; a ' +
    'cleared one is linked again. Idempotent: writing the same amount and VAT rate again ' +
    'changes nothing and returns zeros. A variant linked to a non-archived purchase cost ' +
    '(COGS) profile is refused with 409 unless `detachPurchaseProfiles` is true; links to ' +
    'archived purchase cost profiles are always removed. Links to other cost profiles are ' +
    'never touched.',
  security: [{ bearerAuth: [] }],
  request: {
    params: orgIdParam,
    body: {
      content: { 'application/json': { schema: SetQuickCostInputSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: SetQuickCostResponseSchema } },
      description: 'Quick amount written (or already in place)',
      headers: RateLimitHeaders,
    },
    401: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Missing or invalid auth token',
    },
    403: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Not a member of this organization, or a read-only role',
    },
    404: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'The target product was not found',
    },
    409: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description:
        'A target variant is linked to a non-archived purchase cost profile ' +
        '(QUICK_COST_PURCHASE_PROFILE_CONFLICT). `meta.profileIds` lists those profiles, ' +
        'distinct and sorted; `meta.conflictingVariantCount` is the number of distinct target ' +
        'variants with at least one such link; `meta.targetVariantCount` is the number of ' +
        'target variants (every variant of the product for a PRODUCT target). One profile id ' +
        'and equal counts mean every target is on that one profile. ' +
        '`meta.allLinksSingleQuantity` is true when every such link has quantity 1; false ' +
        "means a profile's amount is multiplied by the quantity of a target's link.",
    },
    422: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description:
        'A target variant is outside the organization or an accessible store, the variants ' +
        'span two stores, no VAT rate resolves for a variant, the product has too many ' +
        'variants, or validation failed',
    },
    429: Common429Response,
    503: CostWrite503Response,
  },
});

app.openapi(setQuickCostRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId } = c.req.valid('param');
  const { target, amountGross, vatRate, detachPurchaseProfiles } = c.req.valid('json');
  // DATA_WRITE gate blocks VIEWER (read-only); accessibleStoreIds then narrows a
  // MEMBER to their granted stores (null = OWNER/ADMIN, no narrowing).
  const role = await requireCapability(userId, orgId, CAPABILITIES.DATA_WRITE);
  const storeIds = await accessibleStoreIds(userId, orgId, role);

  const result = await quickCostService.setQuickCost({
    orgId,
    actorId: userId,
    accessibleStoreIds: storeIds,
    target,
    amountGross,
    vatRate,
    detachPurchaseProfiles,
  });

  return c.json(result, 200);
});

export default app;
