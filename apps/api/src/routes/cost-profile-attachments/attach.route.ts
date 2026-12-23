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
import { attachBodySchema } from '../../validators/cost-profile-attachment.validator';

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
    updated: z.number().int().nonnegative().openapi({
      description:
        'Number of existing links whose quantity changed. 0 when the request sent no quantity.',
    }),
    changedVariantCount: z
      .number()
      .int()
      .nonnegative()
      .openapi({
        description:
          'Listed variants whose cost links changed: a new link, a changed link quantity, ' +
          'or a quick amount removed by a purchase cost set. 0 when nothing changed.',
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
    'duplicate pairs are silently skipped. Returns the count of new link rows created, ' +
    'the count of existing links whose quantity changed and the count of listed variants ' +
    'whose cost links changed (0 when nothing changed). ' +
    'All profileIds must belong to the organization and must not be archived. ' +
    'All variantIds must belong to the organization. A variant has one purchase cost ' +
    'source: a set holding a purchase cost (COGS) profile deletes the quick amount of ' +
    'the target variants; a set without one leaves their quick amount untouched. ' +
    'An optional `quantity` says how many units of the profile each variant contains: new ' +
    'links get it (1 when omitted) and existing links are changed to it (kept when ' +
    'omitted). Only purchase cost (COGS) profiles take one.',
  security: [{ bearerAuth: [] }],
  request: {
    params: orgIdParam,
    body: {
      content: { 'application/json': { schema: attachBodySchema } },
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
      description:
        'One or more variants are outside the organization, an accessible store or the ' +
        "profiles' store (COST_PROFILE_VARIANT_ORG_MISMATCH), or validation failed " +
        '(INVALID_QUANTITY on `quantity`; QUANTITY_ONLY_FOR_PURCHASE_COST on `quantity` when ' +
        'the set holds an extra expense profile)',
    },
    429: Common429Response,
    503: CostWrite503Response,
  },
});

app.openapi(attachRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId } = c.req.valid('param');
  const { profileIds, variantIds, quantity } = c.req.valid('json');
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
    quantity,
  );

  return c.json(result, 200);
});

export default app;
