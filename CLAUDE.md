# CLAUDE.md — PazarSync

Multi-tenant SaaS for Turkish marketplace sellers. It pulls orders, products and settlements from marketplace APIs (Trendyol today, Hepsiburada planned) and calculates real profit per order and per product, with expense management and settlement reconciliation. `apps/web` and `apps/api` have their own CLAUDE.md, which load when you work there.

## Security invariants

Read `docs/SECURITY.md` before writing code that touches user data, credentials or anything that crosses a tenant boundary. The product stores marketplace API keys, customer PII, orders and cost data for many independent businesses, so two rules hold everywhere:

1. Tenant isolation is absolute: a user never sees or changes data of an organization or store they are not authorized for. Every query filters by `organization_id`, and every store-scoped operation first checks that the store belongs to the current org. It is enforced in three layers (middleware, RLS, schema) and all three are required, because one missed filter in any single layer would otherwise leak data.
2. Credentials are never plaintext: marketplace keys are encrypted with AES-256-GCM at rest (`@pazarsync/crypto-core`), decrypted only in memory for the duration of one API call, never logged and never returned in a response.

A change in these areas must pass the Security Review Checklist in `docs/SECURITY.md` §9.

## Where the knowledge lives

`docs/` is gitignored and exists only locally, so code search can skip it: open these paths directly.

| Read                                    | When                                                                                                   |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `docs/SECURITY.md`                      | Before touching user data, credentials or tenant boundaries                                            |
| `docs/ARCHITECTURE.md`                  | Before designing a feature or changing the database                                                    |
| `docs/PRODUCT_VISION.md`                | Before a UX or feature-scope decision                                                                  |
| `docs/business-rules/profit-formula.md` | Before touching the profit engine, fees, commission, VAT, returns or stopaj: it is the Net Kâr formula |
| `docs/TESTING.md`                       | When writing or running tests                                                                          |
| `docs/api-changelog.md`                 | When changing a route: log it under `[Unreleased]`                                                     |
| `docs/plans/`                           | When designing or implementing a non-trivial feature (shipped plans under `docs/plans/archive/`)       |
| `supabase/sql/rls-policies.sql`         | When adding a tenant-scoped table or changing tenant access                                            |

Marketplace integration work starts from the vendor docs, because the APIs behave in ways the code alone does not explain:

- Trendyol, `docs/integrations/trendyol/`: authentication `2-authorization.md`; rate limits `1-servis-limitleri.md`; orders `7-trendyol-marketplace-entegrasyonu/siparis-entegrasyonlari.md`; products `7-…/urun-entegrasyonlari-v2.md`; returns `7-…/iade-entegrasyonu/`; error codes `7-…/hata-kodlari.md`; settlements and invoices `8-trendyol-muhasebe-ve-finans-entegrasyonu/`.
- Hepsiburada, `docs/integrations/hepsiburada/`: start from its `README.md` index (portal sidebar order). Guides are `NN-<category>/NN-<product>/NN-<guide>.md`, one file per operation under `endpoints/<tag>/`, and each product's `openapi.json` is the schema source of truth (some are Swagger 2.0). Every host there is the test environment (`*-sit.hepsiburada.com`); production drops `-sit`. Key areas: authentication `01-baslarken/03-api-authentication/`, orders and webhooks `05-siparis-yonetimi/01-siparis-entegrasyonu/`, listing/stock/price/buybox `03-listeleme-ve-satisa-acma/`, accounting `07-muhasebe-entegrasyonu/`.

## Commands that matter

- Verify a change with the tests that cover it: `pnpm --filter <pkg> exec vitest run <file>`, or `pnpm --filter <pkg> test:unit` for a logic change in a package. After a TypeScript change, run that package's `typecheck` and fix the errors without asking.
- Integration tests need `supabase start` and a one-time `pnpm db:test-setup`; rerun `db:test-setup` after a schema or `supabase/sql` change. Locally run only the integration files your change touches: CI runs the full suite on every backend PR.
- Before committing: `pnpm check:affected` (typecheck, lint and unit tests of changed packages and their dependents, format check, repo audits; no DB). `pnpm check:all` and `pnpm check:full` are heavy on-demand mirrors of CI; ask before running them.
- After a backend route or schema change: `pnpm api:sync` regenerates the OpenAPI spec and the typed `@pazarsync/api-client`.
- Schema change: create the migration with `pnpm db:migration:new <snake_case_name>` (`prisma migrate dev` needs a TTY, so agents do not use it), append any data backfill to the generated SQL by hand, apply it with `pnpm --filter @pazarsync/db exec prisma migrate deploy`, then `pnpm db:generate`. If the dev DB already has the change (for example from `pnpm db:push`), record it with `pnpm --filter @pazarsync/db exec prisma migrate resolve --applied <folder>` instead. `pnpm db:check-drift` must stay clean; CI enforces it.
- Never run the RLS suite (`tests/integration/rls/**`): it TRUNCATEs the dev database. Its config refuses to load without `PAZARSYNC_ALLOW_DEV_DB_TRUNCATE=1`, which only CI sets, and a deny rule stops that variable from being set here.
- Start a run that can exceed about 60 seconds in the background, one heavy run at a time: parallel heavy runs freeze the developer machine and turn green suites red.
- Test worker count comes from `PAZARSYNC_TEST_WORKERS` (`@pazarsync/vitest-config`). Do not set `VITEST_MAX_WORKERS`: vitest applies it after the config, and integration suites create exactly one database clone per configured worker.
- Do not start the dev server (`pnpm dev`): Berkin runs the stack, and a second one conflicts with it.

## Code rules the tools do not catch

ESLint, Prettier and the `pnpm audit:*` scripts already enforce formatting, `any`, `@ts-ignore`, feature boundaries, barrels, error codes and float money in the profit paths. The rest:

- No type assertions (`as`): use a type guard and runtime validation, because marketplace payloads and stored JSON do not always match their declared types and an assertion hides that until production. `as const` is fine.
- A `switch` over a union ends with `default: { const _exhaustive: never = value; throw … }`, so adding an enum member becomes a compile error instead of a silent fallthrough.
- Exported functions and hooks declare their return type.
- Money uses `decimal.js` end to end, never floating point (`100.10 - 23.64 - 29.99` is `46.46999…` in floats).
- Marketplace values (commission rates, fee thresholds, cargo types) live in DB tables or `apps/api/src/config/`, never inline: the marketplace changes them, and an inline copy silently goes stale. Other magic numbers become named constants.
- User-facing text is Turkish and goes only through next-intl on the frontend. Backend error `title`/`detail` stay English for logs; the frontend localizes from the error `code`.
- Errors follow RFC 7807 end to end and are never swallowed. The backend throws the domain error classes in `apps/api/src/lib/errors.ts` and wraps Prisma calls with `mapPrismaError`; every frontend `.api.ts` function throws with `throwApiError`, and hooks leave toasts to the global `onError`. The nested CLAUDE.md files hold the details.
- Prefer `Record` lookups and config arrays over switch chains and copy-pasted markup, and early returns over nesting.
- Names: kebab-case files, `use-` prefixed hooks, `PascalCase` types with a purpose suffix (`OrderListResponse`), `UPPER_SNAKE_CASE` constants.

## Where code goes

| Symbol used by                              | Lives in                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| One feature only                            | `apps/web/src/features/<X>/<lib\|components\|hooks>/`                                      |
| 2+ features (web only)                      | `apps/web/src/lib/` (utils/hooks) · `apps/web/src/components/patterns/` (composites)       |
| 2+ features (web and api)                   | `packages/utils/` (utils) · `@pazarsync/api-client` (cross-app request/response contracts) |
| Domain enums (Platform, OrderStatus, …)     | `@pazarsync/db/enums`, generated by `pnpm db:generate`; never duplicate them as literals   |
| Marketplace/business config (rates, limits) | `apps/api/src/config/` or DB tables                                                        |

- `apps/web/src/features/<X>/` is a vertical slice and nothing in it imports from `features/<Y>/`. When a second feature needs a symbol, promote it to the shared layer; two similar functions may stay apart until both call sites truly behave the same (promote on the third use at the latest). Type-only cross-feature imports are a smell too: a shared shape is a contract (`@pazarsync/api-client`, or `apps/web/src/lib/` if only web uses it).
- `pnpm audit:boundaries` enforces this in CI. Its policy is `scripts/audit-feature-boundaries.config.ts`: an intended cross-feature edge gets an explicit `'allow'` with a comment there, never a change to the script.
- One function lives in one place. Before writing a utility, check `packages/utils/src/`, `apps/web/src/lib/` and `apps/api/src/lib/`; if both apps need it, it goes to `packages/utils/`.
- There is no `packages/types`: request/response contracts are generated into `@pazarsync/api-client` from the backend Zod schemas (change the schema, then `pnpm api:sync`).

## Database

- Every table holding tenant data has an indexed `organization_id`. Platform tables (`platform_admins`, `admin_audit_logs`) are not tenant data.
- Hard delete with cascades; no soft delete.
- `created_at` and `updated_at` on every table; append-only tables (`admin_audit_logs`, `own_shipping_tariff_versions`, `own_shipping_tariff_rows`) carry only `created_at`. Prisma's `@updatedAt` has no database default, so raw SQL that inserts or updates rows writes it itself.
- Marketplace entities are deduplicated with composite unique constraints.
- Every schema change ships its migration in the same commit. A new tenant-scoped table ships its RLS policy and RLS test in the same PR.

## Testing

Pure logic is test-first; routes and services are tested together with the code. These are required, and `docs/TESTING.md` holds the patterns:

- Every org-scoped endpoint has a multi-tenancy isolation test in `apps/api/tests/integration/tenant-isolation/`, however trivial it looks: the isolation guarantee is only as good as its weakest endpoint.
- Every new endpoint ships at least one happy-path integration test in the same PR as the route.
- Every utility or pure function has unit tests, written before the implementation.
- Frontend data-fetching hooks have an MSW test; forms, modals and other interactive components have a component test.
- No commit with failing tests. A skipped test needs a comment explaining why and a tracked TODO with the plan to unskip it. If a test reveals a bug in your work, fix the bug rather than the test.

## Dependencies

- A new dependency is installed at its current latest version (check with `npm view <pkg> version`) without a pin; Dependabot keeps it current. Prefer a small custom hook or helper over adding a library.
- Do not run `pnpm update` ad hoc: Dependabot's grouped weekly PRs are the audit trail. For an urgent fix, comment `@dependabot recreate` on the open group PR.
- ESLint stays on 9.x. ESLint 10 removed `context.getFilename()`, which runtime-breaks `eslint-plugin-react` 7.37.x, pulled in through `eslint-config-next` together with `eslint-plugin-jsx-a11y` and `eslint-plugin-import`, none of which support ESLint 10 yet. Re-evaluate when `eslint-plugin-react` 8 ships ESLint 10 support.
- A pinned-major bump gets its own migration PR, never a ride inside a feature PR: mixing them makes both the security review and the migration review impossible.

## Git and language

- Branches are `feature/…`, `fix/…`, `refactor/…` or `chore/…`, and everything reaches `main` through a squash-merged PR.
- Commit messages and PR titles are English conventional commits (`feat`, `fix`, `refactor`, `docs`, `chore` + scope). The squash merge uses the PR title verbatim as the commit message, and CI checks it.
- The repo owner reads Turkish, not English. Chat replies, PR descriptions, plans in `docs/plans/` and memory notes are written in clear, complete Turkish sentences: say what and why first, and use identifiers or figures only to add precision, never as a replacement for the sentence (no chains of abbreviations, arrows or math symbols). Code, identifiers, code comments, commit messages, PR titles and backend error `title`/`detail` stay English.
- A new environment variable goes into `.env.example`, `turbo.json` and `.github/workflows/ci.yml` together, or CI and the turbo cache miss it.

## Before committing

1. Run `/code-review` on the changed code: it covers correctness bugs and the reuse, simplification and efficiency cleanups. Raise the effort for a large or risky diff.
2. Run `/vercel-react-best-practices` on changed React/Next.js code and `supabase-postgres-best-practices` on changed database code.
3. If `apps/web` changed, run `/frontend-pr-review`: it checks the diff against this repo's frontend conventions and design rules.
4. Run `pnpm check:affected` and fix every error.

`git push` reruns the affected typecheck, lint and unit tests. CI is the single authority for the component, integration and RLS suites: a PR is done when `gh pr checks <n> --watch` exits 0.

## Bug fixes

Read the relevant files, state the root cause and which layer is broken (data, rendering or layout), then fix it without waiting for approval.

## Library docs

Library APIs change monthly: fetch current docs before writing code against one, through the context7 MCP server or the llms files (Hono `https://hono.dev/llms-full.txt`, Supabase `https://supabase.com/llms.txt`, Next.js `https://nextjs.org/llms.txt`, Prisma `https://prisma.io/llms.txt`).
