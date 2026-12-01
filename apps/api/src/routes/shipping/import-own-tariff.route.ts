import { createRoute, z } from '@hono/zod-openapi';
import type { MiddlewareHandler } from 'hono';

import { prisma } from '@pazarsync/db';
import { CAPABILITIES } from '@pazarsync/utils';

import {
  OWN_SHIPPING_TARIFF_MAX_DESI,
  OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS,
  OWN_SHIPPING_TARIFF_MIN_DESI,
} from '../../config/own-shipping-tariff';
import { RATE_LIMITS } from '../../config/rate-limits';
import { createSubApp } from '../../lib/create-hono-app';
import { ValidationError } from '../../lib/errors';
import { rateLimit } from '../../middleware/rate-limit.middleware';
import {
  requireMultipart,
  requireStoreAccessContext,
  storeAccessMiddleware,
  workbookBodyLimit,
  type StoreAccessVariables,
} from '../../middleware/workbook-upload.middleware';
import {
  Common429Response,
  ProblemDetailsSchema,
  RateLimitHeaders,
  WORKBOOK_IMPORT_ERROR_RESPONSES,
} from '../../openapi';
import { parseOwnTariffWorkbook } from '../../services/own-shipping-tariff-file';
import {
  KEEP_CURRENT_TITLE,
  ownTariffTitle,
  presentOwnTariff,
  replaceOwnTariff,
} from '../../services/own-shipping-tariff.service';
import {
  ImportOwnShippingTariffFormSchema,
  OwnShippingTariffSchema,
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
 * The workbook import guard chain with STORES_CONFIGURE instead of the campaign imports'
 * DATA_WRITE: rate limit, store access + capability (so a caller who may not configure
 * the store never has the body read), content type, then the body size. Typed as a
 * mutable array: `createRoute({ middleware })` does not take a readonly tuple.
 */
const IMPORT_MIDDLEWARE: MiddlewareHandler<{ Variables: StoreAccessVariables }>[] = [
  rateLimit(RATE_LIMITS.FILE_IMPORT),
  storeAccessMiddleware(CAPABILITIES.STORES_CONFIGURE),
  requireMultipart(),
  workbookBodyLimit(),
];

const importOwnTariffRoute = createRoute({
  method: 'post',
  path: '/organizations/{orgId}/stores/{storeId}/own-shipping-tariff/import',
  tags: ['Shipping'],
  summary: 'Upload the own shipping tariff Excel file',
  description:
    "Replaces the store's own shipping tariff with the rows of the uploaded .xlsx (the " +
    'template from the template route, filled in) by appending a new version under the ' +
    'optional `title` (without a `title` field the current title is kept; a title empty ' +
    'after trimming clears it); earlier versions stay as they are. A row with an empty ' +
    `price is skipped. The desi must be an integer from ${OWN_SHIPPING_TARIFF_MIN_DESI} to ` +
    `${OWN_SHIPPING_TARIFF_MAX_DESI} and appear once; the price must be ` +
    'a decimal >= 0 with at most 2 fraction digits (a number cell is read at 15 significant ' +
    'digits, so float noise is ignored; a text cell takes `12,50` or `12.50`). Any invalid ' +
    'row refuses the whole file with nothing written. Needs STORES_CONFIGURE on the store; ' +
    'without it the request is refused before the body is read.',
  security: [{ bearerAuth: [] }],
  middleware: IMPORT_MIDDLEWARE,
  request: {
    params: pathParams,
    body: {
      content: { 'multipart/form-data': { schema: ImportOwnShippingTariffFormSchema } },
      required: true,
    },
  },
  responses: {
    201: {
      content: { 'application/json': { schema: OwnShippingTariffSchema } },
      description: "The store's new current own shipping tariff",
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
      description:
        'VALIDATION_ERROR. On `file`: FILE_REQUIRED (no file part), OWN_TARIFF_FILE_INVALID ' +
        '(not an xlsx, no tariff sheet, or a header row without both headers) or ' +
        'OWN_TARIFF_FILE_EMPTY (no priced row). On `rows.<row>.desi` (the 1-based spreadsheet ' +
        'row): OWN_TARIFF_DESI_INVALID (meta.row, meta.max) or OWN_TARIFF_DESI_DUPLICATE ' +
        '(meta.row, the later row). On `rows.<row>.price`: OWN_TARIFF_PRICE_INVALID (meta.row). ' +
        `At most ${OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS} row issues, in row order. ` +
        'On `title`: NAME_TOO_LONG or ' +
        'NAME_INVALID_CHARACTERS.',
    },
    ...WORKBOOK_IMPORT_ERROR_RESPONSES,
    429: Common429Response,
  },
});

app.openapi(importOwnTariffRoute, async (c) => {
  const { orgId, storeId } = c.req.valid('param');
  const { store } = requireStoreAccessContext(c, orgId, storeId);
  const form = c.req.valid('form');

  const parsed = await parseOwnTariffWorkbook(Buffer.from(await form.file.arrayBuffer()));
  if (parsed.kind === 'issues') {
    throw new ValidationError([...parsed.issues]);
  }

  const current = await replaceOwnTariff(prisma, {
    organizationId: store.organizationId,
    storeId: store.id,
    userId: c.get('userId'),
    // No `title` field keeps the current title; a sent one, empty after trimming, clears it.
    title: form.title === undefined ? KEEP_CURRENT_TITLE : ownTariffTitle(form.title),
    rows: parsed.rows,
  });
  const body = await presentOwnTariff(prisma, {
    platform: store.platform,
    current,
    at: new Date(),
  });
  return c.json(body, 201);
});

export default app;
