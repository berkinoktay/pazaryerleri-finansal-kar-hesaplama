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
import { costLinkQuantityBodySchema } from '../../validators/cost-profile-attachment.validator';

const app = createSubApp<{ Variables: { userId: string } }>();

const costLinkParams = z.object({
  orgId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'orgId', in: 'path' } }),
  variantId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'variantId', in: 'path' } }),
  profileId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'profileId', in: 'path' } }),
});

const costLinkQuantityResponseSchema = z
  .object({
    quantity: z.number().int().positive().openapi({
      description: 'The quantity of the link after the request.',
      example: 10,
    }),
    changed: z.boolean().openapi({
      description: 'False when the link already had this quantity: nothing was written.',
      example: true,
    }),
  })
  .openapi('CostLinkQuantityResponse');

const setCostLinkQuantityRoute = createRoute({
  method: 'patch',
  path: '/organizations/{orgId}/variants/{variantId}/cost-profiles/{profileId}',
  tags: ['Variants'],
  summary: 'Set how many units of a purchase cost profile a product variant contains',
  description:
    'Sets the quantity of the existing link between the variant and a purchase cost (COGS) ' +
    "profile; the variant's cost is the profile's amount times the quantity. An order takes " +
    "the quantity in force at the end of its own business day: today's orders are " +
    'recalculated, earlier days keep their cost. ' +
    'It never creates a link and never removes a quick amount: a pair that is not linked ' +
    '(any more) answers 404. Attach with a quantity links and sets it at once.',
  security: [{ bearerAuth: [] }],
  request: {
    params: costLinkParams,
    body: {
      content: { 'application/json': { schema: costLinkQuantityBodySchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: costLinkQuantityResponseSchema } },
      description: 'The quantity is set, or was already this one',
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
      description:
        'The variant has no link to an active purchase cost profile with this id, or the ' +
        'variant is outside the organization or an accessible store (NOT_FOUND)',
    },
    422: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Validation failed (INVALID_QUANTITY on `quantity`)',
    },
    429: Common429Response,
    503: CostWrite503Response,
  },
});

app.openapi(setCostLinkQuantityRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId, variantId, profileId } = c.req.valid('param');
  const { quantity } = c.req.valid('json');
  // DATA_WRITE gate blocks VIEWER (read-only); accessibleStoreIds then narrows a
  // MEMBER to their granted stores (null = OWNER/ADMIN, no narrowing).
  const role = await requireCapability(userId, orgId, CAPABILITIES.DATA_WRITE);
  const storeIds = await accessibleStoreIds(userId, orgId, role);

  const result = await attachmentService.setCostLinkQuantity(
    orgId,
    variantId,
    profileId,
    quantity,
    storeIds,
  );

  return c.json(result, 200);
});

export default app;
