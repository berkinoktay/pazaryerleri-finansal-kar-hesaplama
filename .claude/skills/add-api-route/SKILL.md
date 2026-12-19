---
name: add-api-route
description: Adds or changes a backend REST route in apps/api end to end. Covers the Zod schema with OpenAPI metadata, the createRoute definition and its required responses, registration in createApp, pnpm api:sync and the committed spec snapshot, the API changelog entry, a new API error code on both backend and frontend, and the tests a route ships with. Use whenever a route, its request or response schema, or an API error code is added or changed.
---

# Add or change an API route

The REST API documents itself through OpenAPI 3.1, generated from Zod schemas with `@hono/zod-openapi`. The spec feeds `@pazarsync/api-client`, which types every frontend call, so a route that skips a step here breaks the contract the frontend compiles against. Tenant and credential rules from the root and `apps/api` CLAUDE.md files apply throughout.

## Steps

1. Define or update the schema in `apps/api/src/validators/<feature>.validator.ts` with `.openapi(name, { description, example })`. Examples hold placeholder data only, never real customer data. Validator issue messages are SCREAMING_SNAKE_CASE codes.
2. Define the route in `apps/api/src/routes/<feature>.routes.ts` (or the feature's folder) with `createRoute(...)` and `app.openapi(route, handler)`, on a sub-app built with `createSubApp()`. The handler delegates to a service; the service owns Prisma access, filters by `organizationId`, and verifies store ownership for store-scoped routes.
3. Register it inside `createApp()` in `apps/api/src/app.ts`, the single factory that both `src/index.ts` and `scripts/dump-openapi.ts` import. Org-scoped paths are `/organizations/:orgId/...`, store-scoped ones `/organizations/:orgId/stores/:storeId/...`.
4. From the repo root run `pnpm api:sync`. It regenerates `packages/api-client/openapi.json` and `packages/api-client/src/generated/api.d.ts`. Commit the `openapi.json` snapshot (the types are gitignored and rebuilt from it). CI rejects a PR whose snapshot drifts from the registered routes.
5. Log the change in `docs/api-changelog.md` under `[Unreleased]`.
6. Write the tests in the same PR (below).

## What every route declares

- `tags`, `summary`, `description`.
- `security: [{ bearerAuth: [] }]` on authenticated endpoints.
- Every response status it can return (200, 400, 401, 403, 404, 422, 429, …), each error with `ProblemDetailsSchema`.
- On protected endpoints: `headers: RateLimitHeaders` on the 200 and `429: Common429Response`.
- `deprecated: true` on a route scheduled for removal.

Shared components in `apps/api/src/openapi/`:

- `ProblemDetailsSchema`: RFC 7807 with a machine-readable `code`; `ValidationErrorDetailSchema` nests in `errors` on a 422.
- `RateLimitHeaders`: a `z.object({...})` whose fields are header names (`X-RateLimit-Limit/Remaining/Reset`); pass it directly as `responses[200].headers`.
- `Common429Response`: a complete response with `Retry-After` and a `ProblemDetailsSchema` body.
- `CursorMetaSchema` + `paginated(itemSchema)` for cursor lists, `tablePaginated` for page-based tables (`pagination.ts`).
- `bearerAuthScheme`, registered on the document in `index.ts` and mirrored in `scripts/dump-openapi.ts`.

Outside production, `createApp()` serves the spec at `/v1/openapi.json` and the Scalar UI at `/v1/docs` (gated on `NODE_ENV !== "production"`). The design history is `docs/plans/archive/2026-04-16-api-docs-design.md`.

## Adding an error code

The frontend localizes every error from its `code`, and `pnpm audit:errors` cross-checks the backend classes, `problem-details.ts`, `KNOWN_CODES` and both message files, so all sides change in one commit:

1. Backend: a new error category is a new class in `apps/api/src/lib/errors.ts` plus a matching branch in `problemDetailsForError` (`apps/api/src/lib/problem-details.ts`), with a unit test for both. A new `WorkbookConflictError` reason is a literal in the `WORKBOOK_CONFLICT_PROBLEMS` table instead.
2. Translations in both `apps/web/messages/tr.json` and `en.json`, in the right namespace:
   - `common.errors.<CODE>` for pan-app codes (`UNAUTHENTICATED`, `FORBIDDEN`, `NOT_FOUND`, `CONFLICT`, `VALIDATION_ERROR`, …);
   - `<feature>.errors.<DOMAIN_CODE>` for feature-specific codes, including validator issue codes (`organizations.create.errors.INVALID_NAME_TOO_SHORT`);
   - `auth.errors.supabase.<subKey>` for a Supabase `AuthApiError.code`, `auth.callback.errors.<code>` for codes redirected by `app/auth/callback/route.ts`.
3. A pan-app code also goes into `KNOWN_CODES` in `apps/web/src/providers/query-provider.tsx`, or the global toast falls back to `generic`.
4. A Supabase code also goes into `CODE_MAP` in `apps/web/src/features/auth/lib/supabase-auth-error-key.ts`.
5. Run `pnpm audit:errors`.

## Tests the route ships with

- A happy-path integration test in `apps/api/tests/integration/routes/`.
- For an org-scoped route, a tenant-isolation test in `apps/api/tests/integration/tenant-isolation/`: two orgs, data in one, the request from the other, an empty or 404 result asserted.
- A route that lists or aggregates orders uses the completed-business-day filter and ships the test described under "Completed business days" in `apps/api/CLAUDE.md`.
- If the frontend gains a hook for it, an MSW hook test (`apps/web/CLAUDE.md`).
- Run the touched integration files locally (`pnpm --filter @pazarsync/api exec vitest run <file>`); CI runs the full suite.
