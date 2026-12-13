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
import { attachmentBodySchema } from '../../validators/cost-profile-attachment.validator';

const app = createSubApp<{ Variables: { userId: string } }>();

const orgIdParam = z.object({
  orgId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'orgId', in: 'path' } }),
});

const attachResponseSchema = z
  .object({
    attached: z.number().int().openapi({ description: 'Number of new link rows created.' }),
    changedVariantCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        description:
          'Listed variants whose cost links changed: a new link, or a quick amount removed ' +
          'by a purchase cost set. 0 when nothing changed.',
      }),
    bufferEntriesPromoted: z.number().int().openapi({
      description:
        'Live Performance buffer entries flipped PENDING → PROMOTING because this attach made their order fully calculable.',
    }),
  })
  .openapi('AttachResponse');

const attachRoute = createRoute({
  method: 'post',
  path: '/organizations/{orgId}/cost-profile-attachments/attach',
  tags: ['CostProfileAttachments'],
  summary: 'Attach cost profiles to product variants',
  description:
    'Links every profileId to every variantId (Cartesian product). Idempotent — ' +
    'duplicate pairs are silently skipped. Returns the count of new link rows created ' +
    'and the count of listed variants whose cost links changed (0 when nothing changed). ' +
    'All profileIds must belong to the organization and must not be archived. ' +
    'All variantIds must belong to the organization. A variant has one purchase cost ' +
    'source: a set holding a purchase cost (COGS) profile deletes the quick amount of ' +
    'the target variants; a set without one leaves their quick amount untouched.',
  security: [{ bearerAuth: [] }],
  request: {
    params: orgIdParam,
    body: {
      content: { 'application/json': { schema: attachmentBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: attachResponseSchema } },
      description: 'Profiles attached (or already linked)',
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

app.openapi(attachRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId } = c.req.valid('param');
  const { profileIds, variantIds } = c.req.valid('json');
  // DATA_WRITE gate blocks VIEWER (read-only); accessibleStoreIds then narrows a
  // MEMBER to their granted stores so they cannot mutate cost links on variants
  // in stores they were not granted (null = OWNER/ADMIN, no narrowing).
  const role = await requireCapability(userId, orgId, CAPABILITIES.DATA_WRITE);
  const storeIds = await accessibleStoreIds(userId, orgId, role);

  const result = await attachmentService.attachCostProfiles(
    orgId,
    profileIds,
    variantIds,
    userId,
    storeIds,
  );

  return c.json(result, 200);
});

export default app;
