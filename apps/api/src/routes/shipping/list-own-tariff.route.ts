import { createRoute, z } from '@hono/zod-openapi';

import { prisma } from '@pazarsync/db';
import { CAPABILITIES } from '@pazarsync/utils';

import { createSubApp } from '../../lib/create-hono-app';
import {
  requireStoreAccessContext,
  storeAccessMiddleware,
  type StoreAccessVariables,
} from '../../middleware/workbook-upload.middleware';
import { Common429Response, ProblemDetailsSchema, RateLimitHeaders } from '../../openapi';
import { getCurrentOwnTariff, presentOwnTariff } from '../../services/own-shipping-tariff.service';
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

const listOwnTariffRoute = createRoute({
  method: 'get',
  path: '/organizations/{orgId}/stores/{storeId}/own-shipping-tariff',
  tags: ['Shipping'],
  summary: "Get the store's own shipping tariff",
  description:
    "Returns the store's current own shipping tariff: the desi -> price table used when the " +
    'store is on OWN_CONTRACT, maintained by the seller through the Excel template. The ' +
    "table is versioned: every upload, clear or rename appends a version, and the store's " +
    'highest version is the current one (`version` is null when the store never had one). ' +
    'Each row carries its VAT-excluded price and its VAT-included price at `vatRate`, the ' +
    "VAT rate of the SHIPPING fee definition in force now for the store's platform; both " +
    'are null when no such definition is in force. Rows are ascending by desi. Needs ' +
    'DATA_READ on the store.',
  security: [{ bearerAuth: [] }],
  middleware: storeAccessMiddleware(CAPABILITIES.DATA_READ),
  request: { params: pathParams },
  responses: {
    200: {
      content: { 'application/json': { schema: OwnShippingTariffSchema } },
      description: "The store's current own shipping tariff",
      headers: RateLimitHeaders,
    },
    401: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Missing or invalid auth token',
    },
    403: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Not a member of this organization, or no access to the store',
    },
    404: {
      content: { 'application/json': { schema: ProblemDetailsSchema } },
      description: 'Store not found or belongs to a different organization',
    },
    429: Common429Response,
  },
});

app.openapi(listOwnTariffRoute, async (c) => {
  const { orgId, storeId } = c.req.valid('param');
  const { store } = requireStoreAccessContext(c, orgId, storeId);

  const current = await getCurrentOwnTariff(prisma, {
    organizationId: store.organizationId,
    storeId: store.id,
  });
  const body = await presentOwnTariff(prisma, {
    platform: store.platform,
    current,
    at: new Date(),
  });
  return c.json(body, 200);
});

export default app;
