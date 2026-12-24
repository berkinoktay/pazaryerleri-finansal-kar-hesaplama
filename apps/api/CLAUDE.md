# CLAUDE.md — PazarSync Backend

The backend is where tenant isolation and credential security are enforced (root `CLAUDE.md` and `docs/SECURITY.md`). Every route, service and query satisfies four rules:

1. Every query filters by the `organizationId` that `orgContextMiddleware` put in the request context; a cross-tenant leak is a critical bug.
2. A store-scoped query first verifies that the store belongs to the current org.
3. Marketplace credentials are decrypted only inside the marketplace adapters, never logged, never returned. The one exception is the operator script `rotate:encryption-key`, which re-encrypts them and which no code in `src/` may import.
4. Destructive or sensitive actions are gated by `requireRole()` here, on the backend; a frontend check is only UX.

Adding or changing a route, its schemas or an API error code: use the `add-api-route` skill, which holds the OpenAPI, codegen, changelog, error-code and test steps.

## Route structure

- A route (`src/routes/`) validates input and delegates to a service; it holds no business logic. Services (`src/services/`) own all Prisma access. Zod schemas with `.openapi()` metadata live in `src/validators/`.
- Every route is registered once, inside `createApp()` in `src/app.ts`. Both the runtime entry (`src/index.ts`) and the spec writer (`scripts/dump-openapi.ts`) import that factory, so there is nothing to keep in sync.
- Route sub-apps are built with `createSubApp()` from `src/lib/create-hono-app.ts`. A bare `new OpenAPIHono()` skips the shared default hook, and validation failures then return the library's raw 400 instead of `VALIDATION_ERROR`.
- Marketplace adapters do not live in this app: the `MarketplaceAdapter` interface, the Trendyol client and mappers and the `getAdapter` registry are in `@pazarsync/marketplace`, shared with `apps/sync-worker`. `getAdapter(store)` picks the platform implementation and decrypts the credentials internally; no code branches on `store.platform` to call a marketplace.

## Middleware chain

Every request runs `cors → logger → auth → orgContext → rateLimit → handler`. `authMiddleware` verifies the bearer token through `supabase.auth.getUser`. When GoTrue cannot answer (network, 5xx, 429) it responds 503, never 401, because a 401 signs the user out on the frontend.

`/v1/admin` routes run `cors → logger → auth → rateLimit → platformAdmin → handler`, with no org context. `platformAdminMiddleware` is mounted once on the parent app for `/admin/*`. It reads `platform_admins` on every request and lets through only an AAL2 session with a TOTP factor (`AdminAccessError`: `PLATFORM_ADMIN_REQUIRED` / `MFA_REQUIRED`, both 403; 503 `AUTH_UNAVAILABLE` when GoTrue cannot answer). A new admin route goes on the admin sub-app in `src/routes/admin/`, never elsewhere and never with its own copy of the gate. Its handler reads the caller through `requirePlatformAdminContext`, and every admin write calls `recordAdminAction` inside its own transaction. Admin rights are granted and revoked only with the `admin:platform` CLI.

## Errors (RFC 7807)

Routes, services and middleware never build a ProblemDetails body by hand. They throw a domain error from `src/lib/errors.ts`, and `app.onError` maps it through `src/lib/problem-details.ts`; anything else collapses to 500 `INTERNAL_ERROR` with `console.error`.

| Class                   | HTTP | `code`              | When                                                                              |
| ----------------------- | ---- | ------------------- | --------------------------------------------------------------------------------- |
| `UnauthorizedError`     | 401  | `UNAUTHENTICATED`   | Missing, expired or invalid bearer token                                          |
| `ForbiddenError`        | 403  | `FORBIDDEN`         | Role or membership check fails, or a cross-tenant access attempt                  |
| `NotFoundError`         | 404  | `NOT_FOUND`         | Resource does not exist, or the caller cannot see it (do not leak existence)      |
| `ConflictError`         | 409  | `CONFLICT`          | A uniqueness violation the user can fix                                           |
| `ValidationError`       | 422  | `VALIDATION_ERROR`  | Field-level validation failures (produced automatically from Zod)                 |
| `InvalidReferenceError` | 422  | `INVALID_REFERENCE` | A foreign-key target does not exist                                               |
| `RateLimitedError`      | 429  | `RATE_LIMITED`      | Our own rate limit, with `Retry-After`                                            |
| `WorkbookConflictError` | 409  | its reason          | A campaign workbook conflict; codes are the literal table in `problem-details.ts` |
| `AdminAccessError`      | 403  | its reason          | The `/v1/admin` gate refuses                                                      |
| `AuthUnavailableError`  | 503  | `AUTH_UNAVAILABLE`  | Supabase Auth could not answer; with `Retry-After`                                |

- `WorkbookConflictError` keeps `err.code` `CONFLICT` for `instanceof ConflictError` readers, but its wire `code` is the reason from the literal `WORKBOOK_CONFLICT_PROBLEMS` table, so `pnpm audit:errors` sees every code.
- `EncryptionKeyError` (in `@pazarsync/sync-core`) maps to 500 `SERVER_CONFIG_ERROR`. It is a boot-time config failure that `validateRequiredEnv()` catches before any request, so routes never throw it.
- Every response carries `X-Request-Id` from `requestIdMiddleware`, and `problemDetailsForError` stamps it into `body.meta.requestId`. A new logger call on an error path includes the request id in its structured fields, so a support ticket quoting the id finds the log line.
- Validator issue messages are SCREAMING_SNAKE_CASE codes, not sentences: the message becomes `errors[].code` in the 422 response, and the frontend's feature i18n namespace owns the Turkish text. Never put Turkish in a validator.

```typescript
name: z.string().trim().min(2, 'INVALID_NAME_TOO_SHORT').max(80, 'INVALID_NAME_TOO_LONG'),
// → 422 { code: 'VALIDATION_ERROR', errors: [{ field: 'name', code: 'INVALID_NAME_TOO_SHORT', meta: { zodCode: 'too_small' } }] }
```

- A Prisma call that can fail with a known code is wrapped with `mapPrismaError` from `src/lib/map-prisma-error.ts` (P2025 → `NotFoundError`, P2003 → `InvalidReferenceError`, P2002 → `ConflictError`); otherwise it falls through to a 500. Its return type is `never`, so call it without `throw`. `organization.service.ts::createForOwner` shows the slug-retry pattern.

## Wire conventions

- JSON bodies, query and path params and headers are camelCase; snake_case stays in the DB layer (`@@map`).
- Money is `Decimal` in services and a string on the wire (`"46.47"`). Dates are ISO 8601 UTC on the wire.
- Pagination reuses the helpers in `src/openapi/pagination.ts`: cursor (`paginated`) for infinite scroll, page-based (`tablePaginated`) for tables with page jumps. The server checks that a cursor's `sort` matches the request (`400 CURSOR_SORT_MISMATCH`).
- Spec paths are `/v1/...` because `basePath("/v1")` is baked in, so the frontend `baseUrl` must not include `/v1`.

## Completed business days

The orders list and its summary show only orders of completed Istanbul business days; today's orders stay on live performance until the day ends. Any endpoint that lists or aggregates orders or order profit (except live performance and order detail by id) builds its order-date filter with `completedOrderDateFilter` from `src/lib/completed-days.ts`, using one `completedDaysScope()` per request and passing that same scope to every where of the request (rows, totals, tab counts, aggregates). The boundary itself is `getCompletedDaysCutoff` in `@pazarsync/utils`. Never bucket `order_date` with SQL `AT TIME ZONE`: the cutoff is a bound JS `Date`. A new such endpoint ships a test where a today order is absent while a completed-day order is present (date fixtures from `tests/helpers/completed-day.ts`).

## Campaign workbooks (`src/workbooks/`)

Every campaign page that imports a marketplace `.xlsx` and exports it back with the seller's choices written in runs on one generic pipeline, and the generic code never knows which page it runs for. Security rules are in `docs/SECURITY.md` §6 ("File Uploads (Excel workbooks)"), test patterns in `docs/TESTING.md` §15. The read-only deploy audit of stored workbooks is `pnpm --filter @pazarsync/api audit:stored-workbooks`.

- One `WorkbookVerticalAdapter` per page, in `verticals/<page>.adapter.ts`, holds only what a page cannot express as data. `parentTable` is data for tests and logs and is never interpolated into SQL; `load` is one `findFirst` scoped by `{ id, organizationId, storeId }`; writes go through scoped `updateMany` (`assertScopedWrite`).
- A format is one marketplace file version, built with `defineFormat` (`formats/trendyol/<page>.format.ts`), which checks at module load that every write column's probe passes its own value rule. `id`, `platform`, `page` and `fingerprint` come from its summary in `formats/registry.ts`, so each value has one copy. `selectFormat` picks the format; when none fits, `diagnoseWorkbook` reports `WRONG_FILE_FOR_PAGE` with `meta.detectedPage`.
- The route factory (`route-factory.ts`) builds a page's import and export routes behind `WORKBOOK_IMPORT_MIDDLEWARE` / `WORKBOOK_EXPORT_MIDDLEWARE` with the store record that `requireStoreAccessContext` returns. `routes/<segment>/index.ts` mounts them where the page's old route was, so the OpenAPI path order stays stable.
- The import (`import-workbook.ts`) refuses early, before parsing, when the store's upload quota is reached (409 `UPLOAD_QUOTA_EXCEEDED` with `meta.limit`) and re-checks it inside the final transaction. A file with no column the export requires is refused (`NO_WRITEBACK_COLUMN`), and before anything is stored the import rehearses the export on the uploaded file (`buildRehearsal` + `patchWorkbook`, output dropped), so a file that could not be written back is refused at upload. That transaction takes `acquireImportLock` (the page try-lock) and then `acquireStoreQuotaLock` before summing bytes, so the sum sees a peer import to another page that committed meanwhile; past `lock_timeout` it answers 503 `IMPORT_BUSY`. File problems before persistence map to a 422 on `file` (`toUploadError`).
- The export (`export-workbook.ts`) refuses with a 409, before the engine runs, a name collision or a plan over `MAX_PATCH_OUTPUTS` files or `MAX_PATCH_CELLS` cells. Every engine call goes through `toStoredFileError`: a 409 with its own reason code, or 503 `ENGINE_BUSY` when the parse queue is busy.
- A new marketplace file for a page is a format file, its summary in `formats/registry.ts`, the format in its adapter's `formats` and a real fixture under `tests/fixtures/`; `tests/unit/workbooks/registry.test.ts` fails until `FIXTURE_PAGES` classifies the fixture. An adapter's formats share one layout, row and write-key type (`S`, `TRow`, `TWrite`), so a format whose layout the contract cannot express needs contract work first, and a second Trendyol version of one page changes the registry's shape (`TRENDYOL_FORMAT_SUMMARIES` holds one summary per page).
- Format files and the registry are ASCII. Every Turkish value they use comes from `formats/trendyol/labels.ts`, and column headers live in each page's `*.layout.ts`.
- `@pazarsync/spreadsheet/testing` patches in-process without the parse worker, so it is test-only. ESLint refuses it under `src/**` and `scripts/**` (static, re-export or literal dynamic `import()`), and test files may import it.

## Testing

| Change                                           | Required test                                                                |
| ------------------------------------------------ | ---------------------------------------------------------------------------- |
| New utility in `src/lib/`                        | Unit test, written first                                                     |
| New service function                             | Integration test with a real DB through factories                            |
| New route                                        | Integration test in `tests/integration/routes/`                              |
| New org-scoped route                             | Above, plus a tenant-isolation test in `tests/integration/tenant-isolation/` |
| New marketplace mapper (`packages/marketplace/`) | Unit test in that package with the HTTP client mocked                        |

- `tests/unit/**` runs under `vitest.unit.config.ts` (no DB, no `.env`); `tests/integration/**` runs under `vitest.config.ts`, each worker on its own clone of the test DB template. A test file anywhere else, such as `src/**/__tests__/`, matches neither config and never runs; `pnpm audit:test-config` fails on it.
- Import from `src/` through `@/...`; both vitest configs mirror the tsconfig alias. Cross-test helpers use short relative imports.
- A DB test calls `await ensureDbReachable()` in `beforeAll` and `await truncateAll()` in `beforeEach` (`tests/helpers/db.ts`), so every test starts from an empty database; never share state across tests.
- Build test data with the factories in `tests/helpers/factories.ts` (`createOrganization`, `createStore`, `createOrder`, …), never with hand-written Prisma payloads.
- Isolation pattern: two orgs, data written in one, queried from the other, empty result asserted (`tests/integration/tenant-isolation/data-layer-isolation.test.ts`).
- A new tenant-scoped table ships `tests/integration/rls/<table>.rls.test.ts` using `createRlsScopedClient` (`tests/helpers/rls-client.ts`) and adds its name to `TENANT_TABLES` in `coverage.rls.test.ts`. Prisma through `DATABASE_URL` bypasses RLS, so only the scoped Supabase client proves a policy. CI runs this suite; it is never run locally (root CLAUDE.md).
- Integration tests need `supabase start` and `pnpm db:test-setup` (see root CLAUDE.md); the root `.env` is loaded by `vitest.config.ts`. "Cannot reach test database" means a step was skipped, and `ensureDbReachable` prints the remedy.
- Integration tests never mock Prisma (they exist to test real SQL) and never hand-roll JWTs: `createAuthenticatedTestUser()` and `bearer()` from `tests/helpers/auth.ts` create a real Supabase Auth user, so the real `getUser` path runs.
- An integration config is wired with `configureWorkerDatabases()`, never pointed at a shared database: files run in parallel, and only per-worker clones keep one file's `truncateAll` from wiping another's rows.
- An auth-touching change also needs a manual end-to-end sign-in before merge (sign in as a seed user through Supabase's `/auth/v1/token?grant_type=password`, then confirm `GET /v1/organizations` returns 200 with real data); PR #25 shipped broken because this was skipped. Ask Berkin to run it, because the dev stack runs on Berkin's machine.
