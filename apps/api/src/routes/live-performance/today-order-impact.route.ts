import { createRoute, z } from '@hono/zod-openapi';

import { createSubApp } from '../../lib/create-hono-app';
import { requireStoreAccess } from '../../lib/require-store-access';
import { Common429Response, ProblemDetailsSchema, RateLimitHeaders } from '../../openapi';
import { getTodayOrderImpact } from '../../services/today-order-impact.service';
import {
  TodayOrderImpactChangeSchema,
  TodayOrderImpactSchema,
} from '../../validators/today-order-impact.validator';

const app = createSubApp<{ Variables: { userId: string } }>();

const storeScopeParams = z.object({
  orgId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'orgId', in: 'path' } }),
  storeId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'storeId', in: 'path' } }),
});

const todayOrderImpactRoute = createRoute({
  method: 'post',
  path: '/organizations/{orgId}/stores/{storeId}/live-performance/today-order-impact',
  tags: ['Live Performance'],
  summary: "Preview how many of today's orders a cost or desi change reaches",
  description:
    "Read-only. An order's cost and desi are the values in force at the end of its Istanbul " +
    'business day, so a change made today reaches every order of today. Answers how many of ' +
    "today's stored orders of the store (not cancelled) the change recalculates, how many of " +
    "today's orders it leaves without a purchase cost or a desi, and, for a cost profile edit, " +
    'which other products use the profile. Buffered orders of today still waiting to become ' +
    'orders (not permanently failed) count only toward the orders left without a purchase cost ' +
    'or a desi, never toward the recalculated orders, so that count can exceed the recalculated ' +
    'one. Any member with access to the store may call it (VIEWER included). POST because a ' +
    'bulk selection carries up to 500 variant ids.',
  security: [{ bearerAuth: [] }],
  request: {
    params: storeScopeParams,
    body: {
      content: { 'application/json': { schema: TodayOrderImpactChangeSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: TodayOrderImpactSchema } },
      description: "The change's reach among today's orders",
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
    404: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description:
        'Store not found or not accessible, cost profile not found in the store ' +
        '(COST_PROFILE_NOT_FOUND), or origin variant not found in the store',
    },
    409: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description:
        'COST_PROFILE_RESTORE of a profile that is not archived (COST_PROFILE_NOT_ARCHIVED)',
    },
    422: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Validation failed',
    },
    429: Common429Response,
  },
});

app.openapi(todayOrderImpactRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId, storeId } = c.req.valid('param');
  const change = c.req.valid('json');
  await requireStoreAccess(userId, orgId, storeId);

  const impact = await getTodayOrderImpact({ organizationId: orgId, storeId, change });
  return c.json(impact, 200);
});

export default app;
