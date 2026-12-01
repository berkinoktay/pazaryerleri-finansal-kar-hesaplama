import { createRoute, z } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';

import { prisma } from '@pazarsync/db';
import { CAPABILITIES } from '@pazarsync/utils';

import {
  OWN_SHIPPING_TARIFF_MIN_DESI,
  OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI,
} from '../../config/own-shipping-tariff';
import { OWN_SHIPPING_TARIFF_LABELS } from '../../config/own-shipping-tariff.labels';
import { RATE_LIMITS } from '../../config/rate-limits';
import { createSubApp } from '../../lib/create-hono-app';
import { rateLimit } from '../../middleware/rate-limit.middleware';
import {
  requireStoreAccessContext,
  storeAccessMiddleware,
  type StoreAccessVariables,
} from '../../middleware/workbook-upload.middleware';
import { Common429Response, ProblemDetailsSchema, RateLimitHeaders } from '../../openapi';
import { buildOwnTariffTemplate } from '../../services/own-shipping-tariff-file';
import { getCurrentOwnTariff } from '../../services/own-shipping-tariff.service';
import { downloadHeaders, XLSX_MIME } from '../../workbooks/download';

const app = createSubApp<{ Variables: StoreAccessVariables }>();

/** How many leading characters of the store id name the downloaded file. */
const STORE_ID_FILENAME_CHARS = 8;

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
 * The rate limit first (in-memory and cheapest), then store access with DATA_READ, so the
 * handler sees `storeAccess` typed. Typed as a mutable array: `createRoute({ middleware })`
 * does not take a readonly tuple.
 */
const TEMPLATE_MIDDLEWARE: MiddlewareHandler<{ Variables: StoreAccessVariables }>[] = [
  rateLimit(RATE_LIMITS.FILE_EXPORT),
  storeAccessMiddleware(CAPABILITIES.DATA_READ),
];

const binary = z.string().openapi({ type: 'string', format: 'binary' });

const ownTariffTemplateRoute = createRoute({
  method: 'get',
  path: '/organizations/{orgId}/stores/{storeId}/own-shipping-tariff/template',
  tags: ['Shipping'],
  summary: 'Download the own shipping tariff Excel template',
  description:
    'Returns the own shipping tariff as an .xlsx template: one sheet with a desi column and a ' +
    'VAT-excluded price column (sheet name and headers are the Turkish labels the upload ' +
    `reads). It lists every desi from ${OWN_SHIPPING_TARIFF_MIN_DESI} to ` +
    `${OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI}, then every desi above ` +
    `${OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI} the current version ` +
    'holds, ascending; a price cell holds the current price, or is empty when the current ' +
    'version has none for that desi. Uploading the file unchanged writes the same rows. ' +
    'Needs DATA_READ on the store.',
  security: [{ bearerAuth: [] }],
  middleware: TEMPLATE_MIDDLEWARE,
  request: { params: pathParams },
  responses: {
    200: {
      content: { [XLSX_MIME]: { schema: binary } },
      description: 'The template workbook, sent as an attachment',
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

app.openapi(ownTariffTemplateRoute, async (c) => {
  const { orgId, storeId } = c.req.valid('param');
  const { store } = requireStoreAccessContext(c, orgId, storeId);

  const current = await getCurrentOwnTariff(prisma, {
    organizationId: store.organizationId,
    storeId: store.id,
  });
  // A copy into a fresh ArrayBuffer, the body type the response takes; the template is small.
  const bytes = new Uint8Array(buildOwnTariffTemplate(current));
  const filename = `${OWN_SHIPPING_TARIFF_LABELS.fileNameStem}-${store.id.slice(0, STORE_ID_FILENAME_CHARS)}.xlsx`;
  return c.body(
    bytes,
    200,
    downloadHeaders({ body: Buffer.from(bytes.buffer), filename, contentType: XLSX_MIME }),
  );
});

export default app;
