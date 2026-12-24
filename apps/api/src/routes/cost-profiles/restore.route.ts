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
  RestoreCostProfileResponseSchema,
  restoreCostProfileSchema,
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

const restoreCostProfileRoute = createRoute({
  method: 'post',
  path: '/organizations/{orgId}/cost-profiles/{id}/restore',
  tags: ['CostProfiles'],
  summary: 'Restore an archived cost profile',
  description:
    "Clears archivedAt, making the profile active again, and appends a version row with changedFields: ['archivedAt']. " +
    'The optional body chooses what happens to the links the profile still has: ' +
    "links KEEP (the default, also for a request without a body) keeps them, so today's orders of the linked variants are priced again; " +
    "a restore prices only today's orders, and earlier days stay as they ended. " +
    'links REMOVE removes every link of the profile in the same transaction (each removal is logged); ' +
    'from the archive on the profile is in force at no day end, and earlier day ends keep its cost through the link removal history, ' +
    'so no order of any day changes. ' +
    'A profile that is not archived answers 409 COST_PROFILE_NOT_ARCHIVED in both modes and nothing is written.',
  security: [{ bearerAuth: [] }],
  request: {
    params: profileParams,
    body: {
      content: { 'application/json': { schema: restoreCostProfileSchema } },
      required: false,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: RestoreCostProfileResponseSchema } },
      description: 'Restored cost profile and the number of variants whose links it touched',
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
      description: 'The profile is not archived (COST_PROFILE_NOT_ARCHIVED)',
    },
    422: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Validation failed (an unknown links value)',
    },
    429: Common429Response,
    503: CostWrite503Response,
  },
});

app.openapi(restoreCostProfileRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId, id } = c.req.valid('param');
  // The body is optional: a bodiless request (or one without `links`) keeps the links.
  const { links } = c.req.valid('json');
  // DATA_WRITE gate — a VIEWER (read-only) must not restore cost profiles.
  const role = await requireCapability(userId, orgId, CAPABILITIES.DATA_WRITE);
  // Store-access gate — a MEMBER may only restore a profile in a granted store
  // (404 non-disclosure). OWNER/ADMIN see every store.
  await assertProfileStoreAccess(userId, orgId, id, role);

  const { profile, changedVariantCount } = await costProfileService.restoreCostProfile(
    orgId,
    id,
    userId,
    links ?? 'KEEP',
  );

  const body: z.infer<typeof RestoreCostProfileResponseSchema> = {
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
    changedVariantCount,
  };

  return c.json(body, 200);
});

export default app;
