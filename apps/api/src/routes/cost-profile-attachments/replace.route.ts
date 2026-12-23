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
import * as attachmentService from '../../services/cost-profile-attachment.service';
import { replaceBodySchema } from '../../validators/cost-profile-attachment.validator';

const app = createSubApp<{ Variables: { userId: string } }>();

const orgIdParam = z.object({
  orgId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'orgId', in: 'path' } }),
});

const replaceResponseSchema = z
  .object({
    variantsAffected: z.number().int().openapi({
      description: 'Equals changedVariantCount; kept for compatibility.',
    }),
    changedVariantCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({ description: 'Listed variants whose cost links differ after the call.' }),
    finalProfilesPerVariant: z
      .number()
      .int()
      .openapi({
        description:
          'Number of shared cost profiles now attached to each variant. A quick amount ' +
          'the replace keeps is not counted.',
      }),
    bufferEntriesPromoted: z.number().int().openapi({
      description:
        'Live Performance buffer entries flipped PENDING → PROMOTING because this replace made their order fully calculable.',
    }),
  })
  .openapi('ReplaceResponse');

const replaceRoute = createRoute({
  method: 'post',
  path: '/organizations/{orgId}/cost-profile-attachments/replace',
  tags: ['CostProfileAttachments'],
  summary: 'Replace cost profiles for product variants',
  description:
    'Atomically replaces the set of shared cost profiles for each listed variant. ' +
    'After this call the shared profiles of each variant in `variantIds` are exactly ' +
    '`profileIds`. A variant has one purchase cost source: a set holding a purchase ' +
    'cost (COGS) profile also deletes the quick amount of the target variants. A set ' +
    'without one, the empty set included, keeps the quick amount and changes only the ' +
    'shared links: an empty `profileIds` array clears every shared profile from the ' +
    'listed variants, not their quick amount. A link that stays keeps its quantity; a new ' +
    'link gets quantity 1. This route takes no quantity.',
  security: [{ bearerAuth: [] }],
  request: {
    params: orgIdParam,
    body: {
      content: { 'application/json': { schema: replaceBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: replaceResponseSchema } },
      description: 'Profile sets replaced',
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
      description: 'One or more cost profiles not found',
    },
    409: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'One or more cost profiles are archived',
    },
    422: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'One or more variants belong to a different organization, or validation failed',
    },
    429: Common429Response,
    503: CostWrite503Response,
  },
});

app.openapi(replaceRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId } = c.req.valid('param');
  const { variantIds, profileIds } = c.req.valid('json');
  // DATA_WRITE blocks VIEWER; accessibleStoreIds narrows a MEMBER to granted
  // stores (null = OWNER/ADMIN). Same gate as attach — see attach.route.ts.
  const role = await requireCapability(userId, orgId, CAPABILITIES.DATA_WRITE);
  const storeIds = await accessibleStoreIds(userId, orgId, role);

  const result = await attachmentService.replaceCostProfilesForVariants(
    orgId,
    variantIds,
    profileIds,
    userId,
    storeIds,
  );

  return c.json(result, 200);
});

export default app;
