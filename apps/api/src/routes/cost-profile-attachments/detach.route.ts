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

const detachResponseSchema = z
  .object({
    detached: z.number().int().openapi({ description: 'Number of link rows removed.' }),
    changedVariantCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({ description: 'Listed variants that lost at least one link.' }),
  })
  .openapi('DetachResponse');

const detachRoute = createRoute({
  method: 'post',
  path: '/organizations/{orgId}/cost-profile-attachments/detach',
  tags: ['CostProfileAttachments'],
  summary: 'Detach cost profiles from product variants',
  description:
    'Removes all links between the provided profileIds and variantIds. ' +
    'Non-existent links are silently ignored. Returns the count of removed rows and the ' +
    'count of listed variants that lost at least one link (0 when no link existed). ' +
    'All profileIds and variantIds must belong to the organization and to one store. ' +
    'Archived profiles can be detached; attach and replace still refuse them.',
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
      content: { 'application/json': { schema: detachResponseSchema } },
      description: 'Links removed',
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
    422: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description:
        'One or more variants belong to a different organization, the profiles and variants span more than one store, or validation failed',
    },
    429: Common429Response,
    503: CostWrite503Response,
  },
});

app.openapi(detachRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId } = c.req.valid('param');
  const { profileIds, variantIds } = c.req.valid('json');
  // DATA_WRITE blocks VIEWER; accessibleStoreIds narrows a MEMBER to granted
  // stores (null = OWNER/ADMIN). Same gate as attach — see attach.route.ts.
  const role = await requireCapability(userId, orgId, CAPABILITIES.DATA_WRITE);
  const storeIds = await accessibleStoreIds(userId, orgId, role);

  const result = await attachmentService.detachCostProfiles(
    orgId,
    profileIds,
    variantIds,
    storeIds,
  );

  return c.json(result, 200);
});

export default app;
