import { createRoute, z } from '@hono/zod-openapi';
import { can, CAPABILITIES } from '@pazarsync/utils';

import { requireCostProfileStoreAccess } from '../../lib/cost-profile-store-access';
import { createSubApp } from '../../lib/create-hono-app';
import { requireSharedProfileName } from '../../lib/shared-cost-profile';
import { Common429Response, ProblemDetailsSchema, RateLimitHeaders } from '../../openapi';
import * as costProfileService from '../../services/cost-profile.service';
import {
  CostProfileVersionSchema,
  ListCostProfileVersionsResponseSchema,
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

const paginationQuery = z.object({
  cursor: z.string().optional().openapi({ description: 'Opaque cursor from previous page.' }),
  limit: z.coerce.number().int().min(1).max(100).default(25).openapi({ example: 25 }),
});

const listVersionsRoute = createRoute({
  method: 'get',
  path: '/organizations/{orgId}/cost-profiles/{id}/versions',
  tags: ['CostProfiles'],
  summary: 'List version history for a cost profile',
  description:
    'Returns all version snapshots for the profile, ordered newest-first. Each version ' +
    'records which fields changed (changedFields[]) and who made the change (changedBy). ' +
    'changedByKind says who that is for the caller; changedByName is set only for a current ' +
    'member, and only for a caller who can read the member roster (members:read).',
  security: [{ bearerAuth: [] }],
  request: {
    params: profileParams,
    query: paginationQuery,
  },
  responses: {
    200: {
      content: { 'application/json': { schema: ListCostProfileVersionsResponseSchema } },
      description: 'Paginated version history',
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
    429: Common429Response,
  },
});

app.openapi(listVersionsRoute, async (c) => {
  const userId = c.get('userId');
  const { orgId, id } = c.req.valid('param');
  const { cursor, limit } = c.req.valid('query');
  // Membership → 403; store-access → 404 for a profile in an ungranted store
  // (cost profiles are store-scoped; non-disclosure).
  const role = await requireCostProfileStoreAccess(userId, orgId, id);
  const reader = { userId, canReadMembers: can(role, CAPABILITIES.MEMBERS_READ) };

  const { items, nextCursor } = await costProfileService.getCostProfileVersions(orgId, id, reader, {
    cursor,
    limit,
  });

  const data = items.map(
    (v): z.infer<typeof CostProfileVersionSchema> => ({
      id: v.id,
      profileId: v.profileId,
      organizationId: v.organizationId,
      version: v.version,
      name: requireSharedProfileName({ id: v.profileId, name: v.name }),
      type: v.type,
      amountGross: v.amountGross.toString(),
      vatRate: Number(v.vatRate),
      note: v.note,
      archivedAt: v.archivedAt?.toISOString() ?? null,
      changedFields: v.changedFields,
      // The id would let a reader without members:read tell the other changers apart.
      changedBy: v.changedByKind === 'UNDISCLOSED' ? null : v.changedBy,
      changedByKind: v.changedByKind,
      changedByName: v.changedByName,
      changedAt: v.changedAt.toISOString(),
      changeReason: v.changeReason,
    }),
  );

  return c.json(
    {
      data,
      meta: {
        nextCursor,
        hasMore: nextCursor !== null,
        limit,
      },
    },
    200,
  );
});

export default app;
