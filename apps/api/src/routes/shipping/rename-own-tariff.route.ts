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
import {
  ownTariffTitle,
  presentOwnTariff,
  renameOwnTariff,
} from '../../services/own-shipping-tariff.service';
import {
  OwnShippingTariffSchema,
  UpdateOwnShippingTariffSchema,
} from '../../validators/shipping-config.validator';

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
 * The rate limit first (in-memory and cheapest; one bucket with the clear), then store access
 * with STORES_CONFIGURE, so the handler sees `storeAccess` typed and a refused caller never has
 * the body read. Typed as a mutable array: `createRoute({ middleware })` does not take a
 * readonly tuple.
 */
const RENAME_MIDDLEWARE: MiddlewareHandler<{ Variables: StoreAccessVariables }>[] = [
  rateLimit(RATE_LIMITS.OWN_TARIFF_WRITE),
  storeAccessMiddleware(CAPABILITIES.STORES_CONFIGURE),
];

const renameOwnTariffRoute = createRoute({
  method: 'patch',
  path: '/organizations/{orgId}/stores/{storeId}/own-shipping-tariff',
  tags: ['Shipping'],
  summary: "Rename the store's own shipping tariff",
  description:
    "Sets the title of the store's own shipping tariff by appending a version that copies the " +
    'current rows under the new title (an empty version carrying the title when the store has ' +
    'none yet); earlier versions stay as they are. A null title, or one empty after trimming, ' +
    'clears it. Writes nothing when the title is already the current one. Needs ' +
    'STORES_CONFIGURE on the store; without it the request is refused before the body is read. ' +
    'Rate limited together with the clear (one per-user bucket).',
  security: [{ bearerAuth: [] }],
  middleware: RENAME_MIDDLEWARE,
  request: {
    params: pathParams,
    body: {
      content: { 'application/json': { schema: UpdateOwnShippingTariffSchema } },
      required: true,
    },
  },
  responses: {
    200: {
      content: { 'application/json': { schema: OwnShippingTariffSchema } },
      description: "The store's current own shipping tariff after the rename",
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
    422: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'VALIDATION_ERROR on `title`: NAME_TOO_LONG or NAME_INVALID_CHARACTERS',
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

app.openapi(renameOwnTariffRoute, async (c) => {
  const { orgId, storeId } = c.req.valid('param');
  const { store } = requireStoreAccessContext(c, orgId, storeId);
  const { title } = c.req.valid('json');

  const current = await renameOwnTariff(prisma, {
    organizationId: store.organizationId,
    storeId: store.id,
    userId: c.get('userId'),
    title: ownTariffTitle(title),
  });
  const body = await presentOwnTariff(prisma, {
    platform: store.platform,
    current,
    at: new Date(),
  });
  return c.json(body, 200);
});

export default app;
