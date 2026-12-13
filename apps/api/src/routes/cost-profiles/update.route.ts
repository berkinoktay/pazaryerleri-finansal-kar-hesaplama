import { createRoute, z } from '@hono/zod-openapi';
import { CAPABILITIES } from '@pazarsync/utils';

import { assertProfileStoreAccess } from '../../lib/cost-profile-store-access';
import { createSubApp } from '../../lib/create-hono-app';
import { requireCapability } from '../../lib/require-capability';
import { requireSharedProfileName } from '../../lib/shared-cost-profile';
import {
  Common429Response,
  CostWrite503Response,
  ProblemDetailsSchema,
  RateLimitHeaders,
} from '../../openapi';
import * as costProfileService from '../../services/cost-profile.service';
import {
  CostProfileSchema,
  updateCostProfileSchema,
} from '../../validators/cost-profile.validator';

const app = createSubApp<{ Variables: { userId: string } }>();

const profileParams = z.object({
  orgId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'orgId', in: 'path' } }),
  id: z
    .string()
    .uuid()
    .openapi({ param: { name: 'id', in: 'path' } }),
});

const updateCostProfileRoute = createRoute({
  method: 'patch',
  path: '/organizations/{orgId}/cost-profiles/{id}',
  tags: ['CostProfiles'],
  summary: 'Update a cost profile',
  description:
    'Partial update. Only the provided fields are changed. Appends a version row with the ' +
    'diff of changed fields. Uses SELECT FOR UPDATE to serialize concurrent PATCHes. ' +
    'A type change that crosses the COGS role boundary (COGS to another type, or another ' +
    'type to COGS) is refused with 409 COST_PROFILE_ROLE_IMMUTABLE; changes among the ' +
    'non-COGS types are allowed. A null note clears the saved note. A patch that changes no ' +
    'field returns the profile unchanged: it writes no version and recomputes nothing.',
  security: [{ bearerAuth: [] }],
  request: {
    params: profileParams,
    body: {
      content: { 'application/json': { schema: updateCostProfileSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: CostProfileSchema } },
      description: 'Updated cost profile',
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
      description: 'Cost profile not found',
    },
    409: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description:
        'New name is already taken within the store (COST_PROFILE_NAME_TAKEN), or the type ' +
        'change crosses the COGS role boundary (COST_PROFILE_ROLE_IMMUTABLE)',
    },
    422: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description:
        'Validation failed (e.g. AMOUNT_INVALID_FORMAT, AMOUNT_TOO_LARGE, NOTE_TOO_LONG on their fields)',
    },
    429: Common429Response,
    503: CostWrite503Response,
  },
});

app.openapi(updateCostProfileRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId, id } = c.req.valid('param');
  const patch = c.req.valid('json');
  // DATA_WRITE gate — a VIEWER (read-only) must not update cost profiles.
  const role = await requireCapability(userId, orgId, CAPABILITIES.DATA_WRITE);
  // Store-access gate — a MEMBER may only edit a profile in a store they were
  // granted (404 non-disclosure). OWNER/ADMIN see every store.
  await assertProfileStoreAccess(userId, orgId, id, role);

  const profile = await costProfileService.updateCostProfile(orgId, id, patch, userId);

  const body: z.infer<typeof CostProfileSchema> = {
    id: profile.id,
    organizationId: profile.organizationId,
    storeId: profile.storeId,
    name: requireSharedProfileName(profile),
    type: profile.type,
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
