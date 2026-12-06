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
  ClearQuickCostInputSchema,
  ClearQuickCostResponseSchema,
} from '../../validators/quick-cost.validator';

const app = createSubApp<{ Variables: { userId: string } }>();

const orgIdParam = z.object({
  orgId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'orgId', in: 'path' } }),
});

const clearQuickCostRoute = createRoute({
  method: 'post',
  path: '/organizations/{orgId}/quick-costs/clear',
  tags: ['QuickCosts'],
  summary: 'Clear the quick amount of product variants',
  description:
    "Removes the quick amount of the target's variants (listed variants, or every variant " +
    'of one product): their link to it is deleted, so the quick amount no longer applies. ' +
    'Its history stays, and a later write reuses it. A variant without a quick amount is ' +
    'left as it is. Links to cost profiles are never touched.',
  security: [{ bearerAuth: [] }],
  request: {
    params: orgIdParam,
    body: {
      content: { 'application/json': { schema: ClearQuickCostInputSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: ClearQuickCostResponseSchema } },
      description: 'Quick amount cleared (or none was set)',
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
      description: 'The write conflicts with the stored state',
    },
    422: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description:
        'A target variant is outside the organization or an accessible store, the variants ' +
        'span two stores, the product has too many variants, or validation failed',
    },
    429: Common429Response,
    503: CostWrite503Response,
  },
});

app.openapi(clearQuickCostRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId } = c.req.valid('param');
  const { target } = c.req.valid('json');
  // DATA_WRITE gate blocks VIEWER (read-only); accessibleStoreIds then narrows a
  // MEMBER to their granted stores (null = OWNER/ADMIN, no narrowing).
  const role = await requireCapability(userId, orgId, CAPABILITIES.DATA_WRITE);
  const storeIds = await accessibleStoreIds(userId, orgId, role);

  const result = await quickCostService.clearQuickCost({
    orgId,
    accessibleStoreIds: storeIds,
    target,
  });

  return c.json(result, 200);
});

export default app;
