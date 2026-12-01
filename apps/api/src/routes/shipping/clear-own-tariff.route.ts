import { createRoute, z } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';

import { prisma } from '@pazarsync/db';
import { CAPABILITIES } from '@pazarsync/utils';

import { RATE_LIMITS } from '../../config/rate-limits';
import { createSubApp } from '../../lib/create-hono-app';
import { rateLimit } from '../../middleware/rate-limit.middleware';
import {
  requireStoreAccessContext,
  storeAccessMiddleware,
  type StoreAccessVariables,
} from '../../middleware/workbook-upload.middleware';
import {
  Common429Response,
  ProblemDetailsSchema,
  RateLimitHeaders,
  WORKBOOK_IMPORT_ERROR_RESPONSES,
} from '../../openapi';
import { clearOwnTariff, presentOwnTariff } from '../../services/own-shipping-tariff.service';
import { OwnShippingTariffSchema } from '../../validators/shipping-config.validator';

const app = createSubApp<{ Variables: StoreAccessVariables }>();

const pathParams = z.object({
  orgId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'orgId', in: 'path' } }),
  storeId: z
    .string()
    .uuid()
    .openapi({ param: { name: 'storeId', in: 'path' } }),
});

/**
 * The rate limit first (in-memory and cheapest; one bucket with the rename), then store access
 * with STORES_CONFIGURE, so the handler sees `storeAccess` typed. Typed as a mutable array:
 * `createRoute({ middleware })` does not take a readonly tuple.
 */
const CLEAR_MIDDLEWARE: MiddlewareHandler<{ Variables: StoreAccessVariables }>[] = [
  rateLimit(RATE_LIMITS.OWN_TARIFF_WRITE),
  storeAccessMiddleware(CAPABILITIES.STORES_CONFIGURE),
];

const clearOwnTariffRoute = createRoute({
  method: 'delete',
  path: '/organizations/{orgId}/stores/{storeId}/own-shipping-tariff',
  tags: ['Shipping'],
  summary: "Clear the store's own shipping tariff",
  description:
    "Empties the store's own shipping tariff by appending a version with no rows that keeps " +
    'the current title; earlier versions stay as they are. Answers 204 and writes nothing ' +
    'when the store has no tariff or its current version is already empty. Needs ' +
    'STORES_CONFIGURE on the store. Rate limited together with the rename (one per-user bucket).',
  security: [{ bearerAuth: [] }],
  middleware: CLEAR_MIDDLEWARE,
  request: { params: pathParams },
  responses: {
    200: {
      content: { 'application/json': { schema: OwnShippingTariffSchema } },
      description: "The store's new current own shipping tariff (no rows)",
      headers: RateLimitHeaders,
    },
    204: {
      description: 'The tariff was already empty or never existed; nothing was written',
      headers: RateLimitHeaders,
    },
    401: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Missing or invalid auth token',
    },
    403: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Not a member of this organization, or a role without STORES_CONFIGURE',
    },
    404: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Store not found or belongs to a different organization',
    },
    429: Common429Response,
    // The write transaction's busy answer, as on the import (same body and Retry-After).
    503: {
      ...WORKBOOK_IMPORT_ERROR_RESPONSES[503],
      description:
        'The write could not run right now: its transaction timed out or no database ' +
        'connection was free in time (IMPORT_BUSY)',
    },
  },
});

app.openapi(clearOwnTariffRoute, async (c) => {
  const { orgId, storeId } = c.req.valid('param');
  const { store } = requireStoreAccessContext(c, orgId, storeId);

  const cleared = await clearOwnTariff(prisma, {
    organizationId: store.organizationId,
    storeId: store.id,
    userId: c.get('userId'),
  });
  if (cleared === null) {
    return c.body(null, 204);
  }
  const body = await presentOwnTariff(prisma, {
    platform: store.platform,
    current: cleared,
    at: new Date(),
  });
  return c.json(body, 200);
});

export default app;
