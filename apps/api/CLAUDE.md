# CLAUDE.md — PazarSync Backend

> See also: root `CLAUDE.md` for shared coding standards, and `docs/ARCHITECTURE.md` for system architecture.

## CRITICAL: Security First

> **`docs/SECURITY.md` is mandatory reading.** The backend is the enforcement point for tenant isolation and credential security. Every route, service, and DB query you write must satisfy:
>
> 1. **Tenant isolation** — every query filters by `organizationId` from the request context (set by `orgContextMiddleware`). Cross-tenant data leak = critical bug.
> 2. **Store authorization** — store-scoped queries verify the store belongs to the current org before returning data.
> 3. **Credential encryption** — marketplace API keys are stored encrypted (AES-256-GCM), decrypted only inside marketplace adapters, never logged, never returned in API responses.
> 4. **Role enforcement** — destructive or sensitive actions are gated by `requireRole()` middleware on the backend, not the frontend.
>
> See [`docs/SECURITY.md`](../../docs/SECURITY.md) for full rules, enforcement patterns, and the Security Review Checklist.

## Marketplace Integration References

**Before writing ANY Trendyol-related code, you MUST read the relevant documentation:**

| Task               | Read First                                                                                  |
| ------------------ | ------------------------------------------------------------------------------------------- |
| Order sync         | `docs/integrations/trendyol/7-trendyol-marketplace-entegrasyonu/siparis-entegrasyonlari.md` |
| Product sync       | `docs/integrations/trendyol/7-trendyol-marketplace-entegrasyonu/urun-entegrasyonlari-v2.md` |
| Settlement/finance | `docs/integrations/trendyol/8-trendyol-muhasebe-ve-finans-entegrasyonu/`                    |
| Returns/refunds    | `docs/integrations/trendyol/7-trendyol-marketplace-entegrasyonu/iade-entegrasyonu/`         |
| Auth/API keys      | `docs/integrations/trendyol/2-authorization.md`                                             |
| Rate limits        | `docs/integrations/trendyol/1-servis-limitleri.md`                                          |
| Error codes        | `docs/integrations/trendyol/7-trendyol-marketplace-entegrasyonu/hata-kodlari.md`            |

## Route Architecture

Feature-based folder structure. Each route module has its own route, service, validator, and types:

```
apps/api/
├── src/
│   ├── app.ts                   # createApp() factory — registers every route; imported by index.ts AND the spec dumper
│   ├── index.ts                 # Runtime entry: builds the app, hands it to @hono/node-server's serve()
│   ├── routes/                  # Route modules — flat `*.routes.ts`, or a folder per feature for larger areas
│   │   ├── store.routes.ts      #   (e.g. orders/, products/, commission-rates/, shipping/, webhooks/, live-performance/)
│   │   └── ...                  #   each route delegates to a service; never holds business logic
│   ├── services/                # Business logic, owns all Prisma access
│   │   └── order.service.ts
│   ├── validators/              # Zod request/response schemas (with `.openapi()` metadata)
│   │   └── order.validator.ts
│   ├── openapi/                 # Shared OpenAPI components (errors, pagination, rate-limit, security)
│   ├── middleware/              # auth, org-context, rate-limit, request-id
│   ├── config/                  # Static backend config (e.g. rate-limits.ts)
│   ├── workbooks/               # Campaign workbook pipeline: adapters, formats, generic import/export, route factory
│   └── lib/                     # Backend-only utilities (crypto, errors, problem-details, map-prisma-error, …)
└── scripts/
    ├── audit-stored-workbooks.ts # Read-only deploy audit of stored campaign workbooks
    └── dump-openapi.ts          # Build-time spec writer → packages/api-client/openapi.json
```

> **Marketplace adapters do NOT live in this app.** Trendyol/Hepsiburada HTTP clients, mappers, the `MarketplaceAdapter` interface, and the `getAdapter` registry are in **`@pazarsync/marketplace`** (`packages/marketplace`), shared with `apps/sync-worker`. The api imports from there: `import { getAdapter } from '@pazarsync/marketplace'`.

> **Campaign workbooks live in `src/workbooks/`**: the adapter contract, one format file per marketplace file, the generic import and export, and the route factory that mounts each page's two workbook routes into its `routes/<segment>/index.ts`. Their read-only deploy audit is `scripts/audit-stored-workbooks.ts` (`pnpm --filter @pazarsync/api audit:stored-workbooks`); its gate mode also prints a package census of the relationship types and content types the accepted files carry (schema URIs and counts only, the tally in `src/workbooks/package-census.ts`), the data for a future allow list, and never changes the exit code. See [Campaign workbooks](#campaign-workbooks-appsapisrcworkbooks) below.

```typescript
// ❌ Bad — business logic in route handler
app.get('/orders', async (c) => {
  const orgId = c.get('organizationId');
  const orders = await prisma.order.findMany({
    where: { organizationId: orgId },
    include: { items: true },
  });
  const withProfit = orders.map((o) => ({
    ...o,
    profit: Number(o.totalAmount) - Number(o.commissionAmount) - Number(o.shippingCost),
  }));
  return c.json({ data: withProfit });
});

// ✅ Good — route delegates to service
// routes/order.routes.ts
app.get('/orders', zValidator('query', orderListSchema), async (c) => {
  const filters = c.req.valid('query');
  const orgId = c.get('organizationId');
  const storeId = c.req.param('storeId');
  const result = await orderService.list(orgId, storeId, filters);
  return c.json(result);
});

// services/order.service.ts
export async function list(
  orgId: string,
  storeId: string,
  filters: OrderListInput,
): Promise<PaginatedResponse<OrderWithProfit>> {
  const orders = await prisma.order.findMany({
    where: { organizationId: orgId, storeId, ...buildFilters(filters) },
    include: { items: true },
    ...buildPagination(filters),
  });
  return toPaginatedResponse(orders.map(calculateOrderProfit), filters);
}
```

## Middleware Chain

Every request passes through this middleware chain in order:

```
cors → logger → auth → orgContext → rateLimit → handler
```

```typescript
// ❌ Bad — auth check inside route handler
app.get('/orders', async (c) => {
  const token = c.req.header('Authorization');
  if (!token) return c.json({ error: 'Unauthorized' }, 401);
  const user = await verifyToken(token);
  if (!user) return c.json({ error: 'Invalid token' }, 401);
  // ... then check org membership manually
});

// ✅ Good — middleware handles auth + org context
// middleware/auth.middleware.ts (delegates to Supabase SDK)
export const authMiddleware = createMiddleware(async (c, next) => {
  const token = c.req.header('Authorization')?.replace('Bearer ', '');
  if (!token) throw new UnauthorizedError();
  const { data, error } = await supabase.auth.getUser(token);
  // GoTrue could not answer (network, 5xx, 429): 503, never 401 — a 401 signs the user out.
  if (error !== null && isGoTrueUnavailable(error)) {
    throw goTrueUnavailableError('getUser', error, requestId);
  }
  if (error !== null || data.user === null) throw new UnauthorizedError('Invalid or expired token');
  c.set('userId', data.user.id);
  c.set('email', data.user.email);
  await next();
});

// middleware/org-context.middleware.ts
export const orgContextMiddleware = createMiddleware(async (c, next) => {
  const orgId = c.req.param('orgId');
  const userId = c.get('userId');
  const membership = await prisma.organizationMember.findUnique({
    where: { organizationId_userId: { organizationId: orgId, userId } },
  });
  if (!membership) throw new ForbiddenError('Not a member of this organization');
  c.set('organizationId', orgId);
  c.set('memberRole', membership.role);
  await next();
});
```

### Platform admin routes (`/v1/admin`)

`/v1/admin` routes run `cors → logger → auth → rateLimit → platformAdmin → handler`; there is no org context. `platformAdminMiddleware` is mounted ONCE on the parent app for `/admin/*`: it reads `platform_admins` on every request, then asks GoTrue to re-verify the bearer token and allows only an AAL2 session with a TOTP factor (`AdminAccessError` `PLATFORM_ADMIN_REQUIRED` / `MFA_REQUIRED`, both 403). When GoTrue cannot answer the assurance check, the gate refuses with 503 `AUTH_UNAVAILABLE` (`AuthUnavailableError`), never a 401.

A new admin route goes on the admin sub-app (`src/routes/admin/`), never on another router and never with its own copy of the gate. Its handler reads the caller through `requirePlatformAdminContext`, and every admin write calls `recordAdminAction` inside its own transaction. Admin rights are granted and revoked only with the `admin:platform` CLI.

## Multi-Tenancy Enforcement

**Every database query MUST filter by `organization_id`.** This is enforced by the `orgContext` middleware injecting it into context.

```typescript
// ❌ Bad — no org filter, data leak across tenants
async function getProducts(storeId: string) {
  return prisma.product.findMany({
    where: { storeId },
  });
}

// ✅ Good — always filter by organizationId
async function getProducts(orgId: string, storeId: string) {
  return prisma.product.findMany({
    where: {
      organizationId: orgId,
      storeId,
    },
  });
}
```

## API Design

### Request Validation

Every route validates input with Zod. Never trust raw request data.

```typescript
// validators/order.validator.ts
export const orderListSchema = z.object({
  status: z.nativeEnum(OrderStatus).optional(),
  from: z.coerce.date().optional(),
  to: z.coerce.date().optional(),
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  sort: z.string().default('order_date:desc'),
});

export type OrderListInput = z.infer<typeof orderListSchema>;
```

### Error Responses (RFC 7807)

**Never build ProblemDetails by hand in a route handler. Throw a domain error class — `app.onError` maps it to the response via `apps/api/src/lib/problem-details.ts`.**

Domain error vocabulary (`apps/api/src/lib/errors.ts`) — every error thrown in a route/service/middleware must be one of these (or bubble up to INTERNAL_ERROR):

| Class                   | HTTP | `code`              | When to use                                                                                                                      |
| ----------------------- | ---- | ------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `UnauthorizedError`     | 401  | `UNAUTHENTICATED`   | Auth middleware — missing/expired/invalid Bearer token                                                                           |
| `ForbiddenError`        | 403  | `FORBIDDEN`         | Role/membership check fails, or cross-tenant access attempt                                                                      |
| `NotFoundError`         | 404  | `NOT_FOUND`         | Resource doesn't exist (or user cannot see it — don't leak existence)                                                            |
| `ConflictError`         | 409  | `CONFLICT`          | Uniqueness violation user can fix (duplicate slug, already-invited email)                                                        |
| `ValidationError`       | 422  | `VALIDATION_ERROR`  | Semantic validation failures with field-level issues (auto from Zod)                                                             |
| `InvalidReferenceError` | 422  | `INVALID_REFERENCE` | FK target doesn't exist (e.g. posting an order under a non-member store)                                                         |
| `RateLimitedError`      | 429  | `RATE_LIMITED`      | Our own rate limit hit — paired with `Retry-After` header                                                                        |
| `WorkbookConflictError` | 409  | its reason          | A campaign workbook conflict; its codes are the literal table in `problem-details.ts`                                            |
| `AdminAccessError`      | 403  | its reason          | The `/v1/admin` gate refuses: no platform admin row, or the session is not AAL2                                                  |
| `AuthUnavailableError`  | 503  | `AUTH_UNAVAILABLE`  | Auth middleware and the admin assurance check: Supabase Auth could not answer; paired with `Retry-After`; the request is refused |

`WorkbookConflictError` keeps `err.code` `CONFLICT` for `instanceof ConflictError` readers, but the wire `code` is its reason, taken from the literal `WORKBOOK_CONFLICT_PROBLEMS` table so `pnpm audit:errors` sees every code. A new reason needs, in the same commit, its literal there, its `tr`/`en` translation under `common.errors` and its `KNOWN_CODES` entry in `apps/web/src/providers/query-provider.tsx`.

Unknown throws collapse to 500 `INTERNAL_ERROR` via `problemDetailsForError` with `console.error` logging.

> **Config-level exception:** `EncryptionKeyError` (in `@pazarsync/sync-core`, not `lib/errors.ts`) also maps — to 500 `SERVER_CONFIG_ERROR`. Lives in `@pazarsync/sync-core` because it's a config/boot failure, not a business-domain error routes should throw. `validateRequiredEnv()` catches it at boot, so in practice it never reaches a live request; the branch exists as defense-in-depth for any future caller that loads the key lazily.

> **Request correlation:** Every response carries an `X-Request-Id` header stamped by `requestIdMiddleware` — either echoed from an inbound header or freshly generated. `app.onError` reads it back out of `c.res.headers` and passes it as `problemDetailsForError(err, { requestId })`, which stamps it into `body.meta.requestId`. Server-side error logs include the same id so support tickets quoting the header can find the exact log line. When adding a new logger call in an error path, include the request id in the structured fields.

```typescript
// ❌ Bad — hand-rolled response, drifts from the helper
return c.json({ error: 'Not found' }, 404);
return c.json({ type: '...', title: '...', status: 404, detail: '...' }, 404);

// ✅ Good — throw a typed domain error
import { NotFoundError } from '../lib/errors';

const order = await prisma.order.findFirst({ where: { id: orderId, organizationId: orgId } });
if (order === null) throw new NotFoundError('Order', orderId);
```

**Adding a new error category:** extend `apps/api/src/lib/errors.ts` with a new class AND add a matching branch to `problemDetailsForError` in `apps/api/src/lib/problem-details.ts`. Ship the unit test for both in the same PR. Both files live in `lib/` together so the compiler catches one-sided changes.

### Zod validation → `VALIDATION_ERROR` (automatic)

Route sub-apps must be built via `createSubApp()` from `apps/api/src/lib/create-hono-app.ts`:

```typescript
// ❌ Bad — bypasses the shared defaultHook; validation returns the library's raw 400
const app = new OpenAPIHono<{ Variables: { userId: string } }>();

// ✅ Good — inherits the Zod → ValidationError hook
import { createSubApp } from '../lib/create-hono-app';
const app = createSubApp<{ Variables: { userId: string } }>();
```

Validator schemas set the issue `message` to a SCREAMING_SNAKE_CASE code — that string becomes `errors[].code` in the response:

```typescript
// validators/organization.validator.ts
export const CreateOrganizationInputSchema = z.object({
  name: z
    .string()
    .trim()
    .min(2, 'INVALID_NAME_TOO_SHORT') // code, not a sentence
    .max(80, 'INVALID_NAME_TOO_LONG')
    .regex(/[\p{L}\p{N}]/u, 'INVALID_NAME_NO_ALPHANUMERIC'),
});

// Wire-level response on POST { name: "A" }:
// 422 { type, title, status: 422, code: 'VALIDATION_ERROR',
//       errors: [{ field: 'name', code: 'INVALID_NAME_TOO_SHORT', meta: { zodCode: 'too_small' } }] }
```

The frontend's feature-specific `i18n` namespace (e.g. `organizations.create.errors.INVALID_NAME_TOO_SHORT`) owns the Turkish translation. Never put raw Turkish in validator messages.

### Prisma → domain errors (`mapPrismaError`)

Every Prisma call in a service that can fail with a known code MUST be wrapped. Use `mapPrismaError` from `apps/api/src/lib/map-prisma-error.ts`:

```typescript
// ❌ Bad — Prisma's P2025 falls through to 500 INTERNAL_ERROR
await prisma.order.update({ where: { id }, data: { status } });

// ✅ Good — P2025 → NotFoundError, P2003 → InvalidReferenceError, P2002 → ConflictError
import { mapPrismaError } from '../lib/map-prisma-error';

try {
  return await prisma.order.update({ where: { id }, data: { status } });
} catch (err) {
  mapPrismaError(err); // throws a domain error or rethrows the original
}
```

`mapPrismaError` has `: never` — TypeScript knows it always throws. Call it without `throw`. See `organization.service.ts::createForOwner` for the slug-retry pattern (structural pre-check + helper fallthrough on the last attempt).

### Monetary Values

All money values use `Decimal` in the service layer and string representation in API responses:

```typescript
// ❌ Bad — floating point in API response
return c.json({ profit: 46.46999999999999 });

// ✅ Good — string representation preserving precision
return c.json({ profit: order.netProfit.toString() }); // "46.47"
```

### Dates

ISO 8601 format (UTC) across all API boundaries:

```typescript
// ❌ Bad — locale-specific date format
return c.json({ orderDate: '15/04/2026' });

// ✅ Good — ISO 8601 UTC
return c.json({ orderDate: '2026-04-15T14:30:00.000Z' });
```

### Completed business days

The orders list and its summary show only orders of completed Istanbul business days; today's orders stay on live performance until the day ends. Any endpoint that lists or aggregates orders or order profit (except live performance and order detail by id) builds its order-date filter with `completedOrderDateFilter` from `src/lib/completed-days.ts`, using one `completedDaysScope()` per request and passing that same scope to every where of the request (rows, totals, tab counts, aggregates). The boundary itself is `getCompletedDaysCutoff` in `@pazarsync/utils`. Never bucket `order_date` with SQL `AT TIME ZONE`: the cutoff is a bound JS `Date`. A new such endpoint ships a test where a today order is absent while a completed-day order is present (date fixtures with `tests/helpers/completed-day.ts`).

## Marketplace Adapters (Strategy Pattern)

Adapters live in **`@pazarsync/marketplace`** (`packages/marketplace`), not in this app — they're shared with `apps/sync-worker`. Each marketplace implements a common interface; new marketplaces are added by implementing it and registering the platform in the package registry:

```typescript
// @pazarsync/marketplace — packages/marketplace/src/types.ts
export interface MarketplaceAdapter {
  testConnection(): Promise<boolean>;
  fetchOrders(params: SyncParams): Promise<MarketplaceOrder[]>;
  fetchProducts(params: SyncParams): Promise<MarketplaceProduct[]>;
  fetchSettlements(params: SyncParams): Promise<MarketplaceSettlement[]>;
}

// ❌ Bad — marketplace-specific logic scattered everywhere
if (store.platform === 'TRENDYOL') {
  const orders = await fetchTrendyolOrders(store.credentials);
} else if (store.platform === 'HEPSIBURADA') {
  const orders = await fetchHepsiburadaOrders(store.credentials);
}

// ✅ Good — adapter pattern. `getAdapter` is the registry in @pazarsync/marketplace;
//   it picks the platform implementation and decrypts the store's credentials internally.
import { getAdapter } from '@pazarsync/marketplace';

const adapter = getAdapter(store);
const orders = await adapter.fetchOrders({ since: lastSyncAt });
```

## Campaign workbooks (`apps/api/src/workbooks/`)

Every campaign page that imports a marketplace `.xlsx` and exports it back with the seller's choices written in runs on one generic pipeline. The generic code never knows which page it runs for. Security rules: `docs/SECURITY.md` section 6, "File Uploads (Excel workbooks)". Tests: `docs/TESTING.md` section 15.

- **Adapter contract** (`adapter.ts`): one `WorkbookVerticalAdapter` per page, in `verticals/<page>.adapter.ts`, holding what a page cannot express as data: `page`; `parentTable` (the `@@map` name, data for tests and logs, never interpolated into SQL); `formats`; `formSchema` and `readForm`; `inspect` (the page's own checks, before the rehearsal); `persist` (the parent and item rows, inside the import transaction); `load` (one `findFirst` scoped by `{ id, organizationId, storeId }`); `pick` and `resolveWriteBack` (what each written cell holds); `touchExported` (a scoped `updateMany`); `countLists` (a typed scoped count for the quota). Its `http` block holds the OpenAPI texts and path schemas of the two routes.
- **Formats** (`format.ts`, `formats/trendyol/<page>.format.ts`): one format per marketplace file version, built with `defineFormat`, which checks at module load that every write column's probe passes its own value rule and that no `exportRequires` group is empty. A format names its `sheet` (a strict selector), `layout` (its `*.layout.ts`), `keep` rule, `anchor` column, `fingerprint`, `mapRow`, `writeBack` columns with their value rules, `defaultName` and `filename` policy. It takes `id`, `platform`, `page` and `fingerprint` from its summary in `formats/registry.ts`, so each value has one copy.
- **Registry and selection** (`formats/registry.ts`, `select-format.ts`): `FORMAT_SUMMARIES` lists every registered format (id, platform, page, fingerprint) as static data. `selectFormat` takes the first of the page's formats for the store's platform whose sheet exists, has a data row and resolves the format's layout. When none does, `diagnoseWorkbook` looks for another page whose fingerprint the header row carries (`WRONG_FILE_FOR_PAGE` on every page, with `meta.detectedPage`); the other outcomes and their order are in the `selectFormat` doc comment.
- **Route factory** (`route-factory.ts`): `createWorkbookImportRoute(adapter)` and `createWorkbookExportRoute(adapter)` build a page's two routes behind `WORKBOOK_IMPORT_MIDDLEWARE` and `WORKBOOK_EXPORT_MIDDLEWARE`, and run the pipeline with the ids and platform of the store record `requireStoreAccessContext` returns. `routes/<segment>/index.ts` mounts each where the page's old route was, so the OpenAPI path order is stable.
- **Generic import** (`importWorkbook`, `import-workbook.ts`), in order:
  1. refuse early when the store's upload quota is already reached (`assertUploadQuota` before the file is parsed; 409 `UPLOAD_QUOTA_EXCEEDED` with `meta.limit`), still re-checked in step 9;
  2. pick the format (`selectFormat`);
  3. read the rows (`readRows`: keep rule, anchor, `mapRow`) and resolve the write columns (`resolveWriteColumns`); a file with no column the export requires is refused (`NO_WRITEBACK_COLUMN` on `file`);
  4. count the rows a seller already filled in (`countPrefilled`);
  5. `adapter.inspect`;
  6. rehearse the export on the upload (`buildRehearsal` and `patchWorkbook`, output dropped);
  7. match the anchors to the store's product variants;
  8. derive the stored name (`deriveName`);
  9. one transaction: `acquireImportLock` (the page try-lock), `acquireStoreQuotaLock` (a blocking store-wide lock, so the byte sum sees a peer import to another page that committed meanwhile; keep it before the sum; its wait is bounded by `lock_timeout`, past which it answers 503 `IMPORT_BUSY`), `adapter.countLists`, `assertUploadQuota`, `adapter.persist`;
  10. `adapter.toResponse`.

  Steps 2 to 6 map every file problem to a 422 on `file` (`toUploadError`).

- **Generic export** (`exportWorkbook`, `export-workbook.ts`), in order:
  1. `adapter.load` with the store's scope;
  2. the stored file's format by `source_format_id` (`selectFormat` when it is null), its sheet read strictly, its write columns (`resolveStoredWorkbook`);
  3. the patch plan (`planExport`, `export-plan.ts`; a stored value its write rule refuses is a 409);
  4. the download names, the file count and the cell count (`plannedDownloadNames`): a name collision, more than `MAX_PATCH_OUTPUTS` files or more than `MAX_PATCH_CELLS` patch cells in all is a 409, before the engine runs;
  5. one `patchWorkbook` call for every planned file, then the download (`download.ts`);
  6. `adapter.touchExported` through `assertScopedWrite`.

  Every engine call goes through `toStoredFileError`: a 409 with its own `code` (a `WorkbookConflictError` reason), or a 503 when the parse queue is busy (`ENGINE_BUSY`).

- **A new marketplace file for a page** is a format file, its summary in `formats/registry.ts`, the format in its adapter's `formats`, and a real fixture under `tests/fixtures/`. The registry test (`tests/unit/workbooks/registry.test.ts`) fails until its `FIXTURE_PAGES` classifies the fixture. The limit: an adapter's formats share one layout type, row type and write keys (`S`, `TRow`, `TWrite` in `adapter.ts`), so a format whose layout type the contract does not yet express needs contract work first. `TRENDYOL_FORMAT_SUMMARIES` holds one summary per page, so a second Trendyol version of one page changes the registry's shape too.
- **Turkish text**: format files and the registry are ASCII. Every Turkish value they use (sheet names, default names, written labels, yes-flags, fingerprints) comes from `formats/trendyol/labels.ts`; column headers live in each page's `*.layout.ts`.
- **Test-only engine entry**: `@pazarsync/spreadsheet/testing` (`patchFixture`, the fixture builders) patches in-process, without the parse worker. The last block of `packages/eslint-config/base.js` refuses it under `src/**` and `scripts/**`, as a static import, a re-export or a dynamic `import()` with a literal specifier, and refuses relative paths into the engine's `src/testing` folder from other packages; `packages/spreadsheet/eslint.config.mjs` refuses them from inside the engine (`./testing`, `../testing`); test files (`*.test.ts`, `tests/**`) may import it.

## Prisma 7 Conventions

- Generator: `prisma-client` (not `prisma-client-js`)
- Output: `../generated/prisma` (relative to schema dir)
- Datasource URL: configured in `prisma.config.ts`, not in schema
- Driver adapter: `@prisma/adapter-pg` required
- ESM default: `"type": "module"` in package.json
- Schema: `@@map` for snake_case table names
- All tenant tables: `organization_id` with index
- Hard delete with cascading (no soft delete)
- `created_at` + `updated_at` on all tables (append-only tables such as `admin_audit_logs`, `own_shipping_tariff_versions` and `own_shipping_tariff_rows`: `created_at` only)

```typescript
// ❌ Bad — importing from old Prisma path
import { PrismaClient } from '@prisma/client';
const prisma = new PrismaClient();

// ✅ Good — Prisma 7 with adapter (note: output dir has no index, import client.ts directly)
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from '../generated/prisma/client';

const adapter = new PrismaPg({ connectionString: process.env['DATABASE_URL'] });
export const prisma = new PrismaClient({ adapter });
```

## REST API Documentation

The REST API is self-documenting via OpenAPI 3.1, auto-generated from Zod schemas using `@hono/zod-openapi@1.x`. Every route in `apps/api/src/routes/` is defined with `createRoute()`. Schemas live in `apps/api/src/validators/` with `.openapi()` metadata. Shared error/pagination/rate-limit/security components live in `apps/api/src/openapi/`.

### Required per route

- `tags: [...]`, `summary`, `description`
- `security: [{ bearerAuth: [] }]` for authenticated endpoints
- All possible response status codes (200, 400, 401, 403, 404, 422, 429, …)
- `headers: RateLimitHeaders` on 200s of protected endpoints
- `429: Common429Response` on protected endpoints
- Examples on schemas via `.openapi({ example })` — placeholder data only, never real customer data
- `deprecated: true` on routes scheduled for removal

### Shared OpenAPI components (apps/api/src/openapi/)

- `ProblemDetailsSchema` (RFC 7807 with machine-readable `code`) — use as the schema on every error response
- `ValidationErrorDetailSchema` — nested inside `ProblemDetails.errors` on 422
- `RateLimitHeaders` — **a `z.object({...})` whose fields are header names** (`X-RateLimit-Limit/Remaining/Reset`). Pass it directly as `responses[200].headers: RateLimitHeaders`; the library accepts `AnyZodObject | HeadersObject` there.
- `Common429Response` — complete `{ description, headers, content }` with `Retry-After` header and `ProblemDetailsSchema` body
- `CursorMetaSchema` + `paginated(itemSchema)` — paginated list response shape
- `bearerAuthScheme` — HTTP Bearer JWT, registered on the document via `openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", bearerAuthScheme)` in `index.ts` (and mirrored in `scripts/dump-openapi.ts`)

### Adding or changing a route

1. Define/update the Zod schema in `apps/api/src/validators/<feature>.validator.ts` with `.openapi(name, { description, example })`.
2. Define the route in `apps/api/src/routes/<feature>.routes.ts` using `createRoute(...)` + `app.openapi(route, handler)`.
3. Mount in `apps/api/src/index.ts` via `app.route("/", <feature>Routes)`.
4. Route registrations live inside `createApp()` in `apps/api/src/app.ts`. `index.ts` (runtime entry that calls `serve()`) and `scripts/dump-openapi.ts` (build-time spec writer) both import this single factory, so there is no duplication to keep in sync — edit the factory once.
5. From the repo root: `pnpm api:sync` — regenerates `packages/api-client/openapi.json` and `packages/api-client/src/generated/api.d.ts`.
6. Commit the regenerated `openapi.json` snapshot. Types are gitignored and rebuilt from the snapshot.
7. Log the change in `docs/api-changelog.md` under `[Unreleased]`.

CI rejects PRs where the spec snapshot drifts from the registered routes (see `.github/workflows/ci.yml`).

### Serving the docs

- Dev/staging: `/v1/openapi.json` (spec) and `/v1/docs` (Scalar UI) are mounted inside `createApp()` gated on `NODE_ENV !== "production"`. Production does not expose either.
- Local: `pnpm dev --filter api` runs `src/index.ts`, which calls `createApp()` and hands the app to `@hono/node-server`'s `serve()` to bind port 3001.

### Conventions

- **Casing**: camelCase in all JSON request/response bodies, query/path params, and headers. Snake_case is confined to the DB layer (Prisma `@@map`).
- **Pagination**: cursor (`paginated`) for infinite-scroll surfaces; offset/page-based (`tablePaginated`) for table-driven endpoints with page-jump UX. Both helpers live in `apps/api/src/openapi/pagination.ts` — reuse, don't re-roll. Cursor encodes `{ v, sort, values: { …, id } }` and server validates `sort` matches the request param; mismatch returns `400 CURSOR_SORT_MISMATCH`.
- **Errors**: RFC 7807 `ProblemDetails` with a stable `code` field (SCREAMING_SNAKE_CASE). English `title`/`detail` for logs; `code` is what the frontend translates.
- **Money**: `Decimal` in services, string representation in API responses.
- **Dates**: ISO 8601 (UTC) on the wire.
- **Path keys in the spec are version-prefixed** (`/v1/organizations`) because `OpenAPIHono().basePath("/v1")` bakes the prefix into the paths. Pair with a frontend `baseUrl` that does NOT include `/v1`.

See `docs/plans/2026-04-16-api-docs-design.md` for the full design and `docs/plans/2026-04-16-api-docs-implementation.md` for the implementation history.

## Testing

Backend tests live in `apps/api/tests/`, organized by category:

```
apps/api/tests/
├── unit/                       # Pure logic — no DB, no I/O. Strict TDD.
├── integration/
│   ├── routes/                 # Hono routes via app.request() — uses real DB
│   └── tenant-isolation/       # CRITICAL — multi-tenancy invariants
└── helpers/                    # db, factories, (future) auth
```

### When tests are required

| Change                                            | Required test                                                          |
| ------------------------------------------------- | ---------------------------------------------------------------------- |
| New utility function (`apps/api/src/lib/`)        | Unit test, TDD                                                         |
| New service function (`apps/api/src/services/`)   | Integration test (real DB via factories)                               |
| New route (`apps/api/src/routes/`)                | Integration test in `tests/integration/routes/`                        |
| New org-scoped route                              | Above + tenant-isolation test in `tests/integration/tenant-isolation/` |
| New marketplace adapter (`packages/marketplace/`) | Unit test for mapper logic in that package; mock the HTTP client       |

### Pattern reference

Full patterns in `docs/TESTING.md`. The most important ones:

- **Two configs, two folders**: `tests/unit/**` runs under `vitest.unit.config.ts` (no DB, no `.env`, files in parallel — `pnpm --filter @pazarsync/api test:unit`); `tests/integration/**` runs under `vitest.config.ts` (files in parallel, each worker on its own clone of the test DB template — run `pnpm db:test-setup` after schema or `supabase/sql` changes). A test file anywhere else — e.g. `src/**/__tests__/` — matches neither config and never runs; `pnpm audit:test-config` fails on it.
- **Path alias**: import from `src/` via `@/...` (not `../../../src/...`). `tsconfig.json` declares `paths: { "@/*": ["./src/*"] }` and both vitest configs mirror it under `resolve.alias` so both typecheck and runtime resolve the alias. Relative imports are still the norm for cross-test helpers (`../../helpers/db`) since they're short and local.
- **DB integration pattern**: every DB test does `await ensureDbReachable()` in `beforeAll`, `await truncateAll()` in `beforeEach` (see `tests/helpers/db.ts`)
- **Test data factories**: use `createOrganization`, `createStore`, `createOrder`, etc. from `tests/helpers/factories.ts` — never hand-construct Prisma create payloads in tests
- **Multi-tenancy isolation pattern**: create two orgs, write data in one, query in the other, assert empty result. See `tests/integration/tenant-isolation/data-layer-isolation.test.ts` for the canonical example.
- **RLS tests**: every new tenant-scoped table ships an integration test in `tests/integration/rls/<table>.rls.test.ts` using `createRlsScopedClient` from `tests/helpers/rls-client.ts`. Prisma via `DATABASE_URL` bypasses RLS (superuser), so only the scoped Supabase JS client can prove a policy actually enforces. See existing `user-profiles.rls.test.ts` / `org-scoped-tables.rls.test.ts` for the pattern. The coverage test (`coverage.rls.test.ts`) asserts that every entry in its `TENANT_TABLES` list has `ENABLE ROW LEVEL SECURITY` + at least one SELECT policy — add your table's name to that list when you add the policy.

### Pre-requisites for running integration tests

```bash
supabase start             # local Postgres on port 54322
pnpm db:push               # apply Prisma schema to local DB
pnpm --filter @pazarsync/api test:integration
```

The workspace-root `.env` is auto-loaded by `apps/api/vitest.config.ts` via dotenv, so `DATABASE_URL` and `DIRECT_URL` don't need to be exported in your shell. If integration tests error with "Cannot reach test database", you skipped one of the steps above (or your `.env` is missing). The `ensureDbReachable` helper prints the exact remediation.

### Forbidden patterns

- ❌ Mocking Prisma in integration tests — they exist to test real SQL
- ❌ Sharing state across tests — every test starts with empty DB via `truncateAll`
- ❌ Hand-rolled JWTs in tests — use `createAuthenticatedTestUser()` and `bearer()` from `tests/helpers/auth.ts`. The helper creates a real Supabase Auth user via the admin API and returns a real access token, so tests exercise the actual `supabase.auth.getUser` verification path.
- ❌ Shipping auth-touching changes without the manual smoke test — `pnpm dev --filter @pazarsync/api`, sign in via the `/auth/v1/token?grant_type=password` Supabase endpoint as a seed user, confirm `GET /v1/organizations` returns 200 with real data. Integration tests mint their own tokens; only an end-to-end sign-in catches drift between what Supabase emits and what the backend accepts. PR #25 shipped broken because this step was skipped.
- ❌ Skipping the tenant-isolation test for a "trivial" endpoint — there is no trivial multi-tenant endpoint
- ❌ Pointing an integration config at a shared database instead of wiring it with `configureWorkerDatabases()` — files run in parallel, and only the per-worker clones keep one file's `truncateAll` from wiping another file's rows

## No Utility Duplication

Before writing a new utility, check `packages/utils/src/` first. If it's backend-only (e.g., encryption, JWT verification), put it in `apps/api/src/lib/`. If it's shared (currency, date, validation), it goes in `@pazarsync/utils`.

```typescript
// ❌ Bad — redefining formatCurrency in the backend
// apps/api/src/lib/format.ts
export function formatCurrency(val: number) { ... }

// ✅ Good — import from shared package
import { formatCurrency } from '@pazarsync/utils';
```
