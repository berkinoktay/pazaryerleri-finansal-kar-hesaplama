import { createRoute, z } from '@hono/zod-openapi';

import { CAPABILITIES } from '@pazarsync/utils';

import { createSubApp } from '../../lib/create-hono-app';
import { requireCapability } from '../../lib/require-capability';
import { accessibleStoreIds } from '../../lib/require-store-access';
import { requireSharedProfileName } from '../../lib/shared-cost-profile';
import {
  Common429Response,
  CostWrite503Response,
  ProblemDetailsSchema,
  RateLimitHeaders,
} from '../../openapi';
import * as quickCostService from '../../services/quick-cost.service';
import { CostProfileSchema } from '../../validators/cost-profile.validator';
import { ConvertQuickCostInputSchema } from '../../validators/quick-cost.validator';

const app = createSubApp<{ Variables: { userId: string } }>();

const orgIdParam = z.object({
  orgId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'orgId', in: 'path' } }),
});

const convertQuickCostRoute = createRoute({
  method: 'post',
  path: '/organizations/{orgId}/quick-costs/convert',
  tags: ['QuickCosts'],
  summary: 'Turn the quick amount of a product variant into a named cost profile',
  description:
    "Turns the variant's quick amount into a named product cost (COGS) profile of its " +
    'store, in place: the amount, the VAT rate and the whole price history stay, and the ' +
    'variant stays linked to it with the same link. One new version records the name. ' +
    "The variant's open orders are recalculated against that version at the same amount. " +
    'The profile can then be attached to other variants like any other profile. A variant ' +
    'whose quick amount was cleared has none to convert.',
  security: [{ bearerAuth: [] }],
  request: {
    params: orgIdParam,
    body: {
      content: { 'application/json': { schema: ConvertQuickCostInputSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: CostProfileSchema } },
      description: 'The converted profile, now a named profile of the store',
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
      description: 'The variant has no quick amount (QUICK_COST_NOT_FOUND)',
    },
    409: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'A profile with this name already exists in the store (COST_PROFILE_NAME_TAKEN)',
    },
    422: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description:
        'The variant is outside the organization or an accessible store ' +
        '(COST_PROFILE_VARIANT_ORG_MISMATCH), or validation failed (NAME_REQUIRED, ' +
        'NAME_TOO_LONG on `name`)',
    },
    429: Common429Response,
    503: CostWrite503Response,
  },
});

app.openapi(convertQuickCostRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId } = c.req.valid('param');
  const { variantId, name } = c.req.valid('json');
  // DATA_WRITE gate blocks VIEWER (read-only); accessibleStoreIds then narrows a
  // MEMBER to their granted stores (null = OWNER/ADMIN, no narrowing).
  const role = await requireCapability(userId, orgId, CAPABILITIES.DATA_WRITE);
  const storeIds = await accessibleStoreIds(userId, orgId, role);

  const profile = await quickCostService.convertQuickCostToProfile({
    orgId,
    actorId: userId,
    accessibleStoreIds: storeIds,
    variantId,
    name,
  });

  const body: z.infer<typeof CostProfileSchema> = {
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
  };

  return c.json(body, 200);
});

export default app;
