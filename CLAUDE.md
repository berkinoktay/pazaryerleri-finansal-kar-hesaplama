# CLAUDE.md — PazarSync

## CRITICAL: Read Security Rules First

> **Before writing ANY code that touches user data, credentials, or cross-tenant boundaries, read [`docs/SECURITY.md`](docs/SECURITY.md).**
>
> PazarSync stores marketplace API credentials, customer PII, order data, and competitive cost intelligence for multiple independent businesses. Two non-negotiable invariants:
>
> 1. **Tenant isolation is absolute.** A user MUST NEVER see or modify data from an organization or store they are not authorized for. Enforced at three layers: middleware → RLS → schema. All three required.
> 2. **Credentials are never plaintext.** Marketplace API keys/secrets are encrypted with AES-256-GCM at rest, decrypted only in-memory for the duration of an API call, never logged, never returned in responses.
>
> Every query must filter by `organization_id`. Every store-scoped operation must verify the store belongs to the current org. Every PR involving these areas must pass the [Security Review Checklist](docs/SECURITY.md#9-security-review-checklist).

## Project Overview

Multi-tenant SaaS platform for Turkish e-commerce marketplace sellers. Connects to marketplace APIs (Trendyol, Hepsiburada), pulls financial data, and calculates real profitability at order and product level. Handles expense management, automatic settlement reconciliation, and cross-store reporting.

## Tech Stack

> **Always use the current latest version when adding a new dependency.** Run `npm view <pkg> version` (or check the package's docs site / `llms.txt`) to verify before installing. The versions below are the floor that the codebase is known-good against — Dependabot keeps minors/patches current automatically. Anything pinned to a specific major has a reason recorded in the **Version Pinning & Migration Roadmap** section right below this table; consult it before bumping.

| Layer               | Technology                                                                                                                |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| **Monorepo**        | Turborepo 2.x + pnpm workspaces (pnpm 10.33)                                                                              |
| **Frontend**        | Next.js 16 (App Router), React 19.2, TypeScript 6.0                                                                       |
| **Styling**         | Tailwind CSS 4 (token-first), shadcn/ui, Hugeicons                                                                        |
| **Backend**         | Hono 4.x on Node.js (`@hono/node-server`)                                                                                 |
| **API Pattern**     | REST + Zod 4 validation                                                                                                   |
| **OpenAPI**         | `@hono/zod-openapi` 1.x — generates spec → `openapi-typescript` → typed `openapi-fetch` client in `@pazarsync/api-client` |
| **Data Fetching**   | TanStack React Query v5 (frontend), typed `openapi-fetch` client                                                          |
| **Database**        | Supabase (PostgreSQL 15)                                                                                                  |
| **ORM**             | Prisma 7 (`prisma-client` generator + `@prisma/adapter-pg`)                                                               |
| **Auth**            | Supabase Auth (email/password, OAuth); backend delegates token verification to `supabase.auth.getUser`                    |
| **Background Jobs** | pg_cron (enqueues jobs) + the long-running `apps/sync-worker` (claims jobs and runs periodic ticks)                       |
| **Crypto**          | Node `crypto` (AES-256-GCM envelope in `@pazarsync/crypto-core`, key wrappers in `@pazarsync/sync-core`)                  |
| **Money**           | `decimal.js` end-to-end — never floating point                                                                            |
| **Testing**         | Vitest 4 + React Testing Library + MSW v2 + happy-dom (NOT jsdom — see `apps/web/CLAUDE.md`)                              |
| **Package Manager** | pnpm 10.33 (Node ≥ 20.19)                                                                                                 |
| **Lint / Format**   | ESLint 9 (flat config) + Prettier 3 — ESLint 10 migration in roadmap                                                      |

## Version Pinning & Migration Roadmap

One major below is currently held back. It has a reason — do not bump on a whim, and do not let a fresh AI session reach for the latest just because it is "current." (pnpm 9→10, TypeScript 5.9→6, and the Zod 3→4 + `@hono/zod-openapi` 0.19→1 coupled bump were on this list; all migrated — see commit history.)

### Pinned

| Package  | Current | Latest | Why pinned                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| -------- | ------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `eslint` | 9.x     | 10.x   | **Blocked on upstream, not schedulable.** ESLint 10 removed `context.getFilename()` (now `context.filename`), which runtime-breaks `eslint-plugin-react@7.37.5` (`resolveBasedir` in its React version detector). That plugin is pulled in transitively through `eslint-config-next@16.2.4` along with `eslint-plugin-jsx-a11y@6.10.2` and `eslint-plugin-import@2.32.0` — none of them declare ESLint 10 peer support yet, and `eslint-plugin-react`'s `next` dist-tag (7.8.0-rc.0) is older than `latest`. For a Next.js codebase this blocks the whole migration; the only way forward is wait for the ecosystem to catch up (historically ~6 months after an ESLint major). Re-evaluate when `eslint-plugin-react@8.x` ships with ESLint 10 support. |

### Anti-pattern: bumping a pinned major in a feature PR

Pin removals get their own dedicated PR with the migration in the body. Mixing a Zod 4 bump into a "feat: add stores route" PR makes both the security review and the migration review impossible. If you find yourself reaching for a pinned major mid-feature, stop and open a separate migration PR first.

### Anti-pattern: chasing every patch

Dependabot opens grouped PRs for non-major bumps weekly (see `.github/dependabot.yml`). Do not run `pnpm update` ad-hoc — the grouped PRs are the audit trail. If a single bug fix is urgent, comment `@dependabot recreate` on the existing dev/prod-deps group PR rather than bypassing it.

### What "use the latest" means in practice

When adding a NEW dependency: install whatever `latest` resolves to (no `@x.y.z` pinning) and let Dependabot keep it current. When working with an EXISTING dependency from the table above: assume it is at the version listed unless you just ran `pnpm install` and read the lockfile. Use `pnpm --filter <pkg> ls <dep>` to confirm at any moment.

## Monorepo Structure

```
├── apps/
│   ├── web/              # Next.js 16 frontend (see apps/web/CLAUDE.md)
│   ├── api/              # Hono backend server (see apps/api/CLAUDE.md)
│   └── sync-worker/      # Long-running worker: polls the SyncLog queue, claims jobs,
│                         #   runs marketplace sync handlers (orders/products/settlements)
├── packages/
│   ├── db/               # Prisma 7 schema, client (→ generated/prisma), migrations, domain enums
│   ├── utils/            # Shared utilities (currency, date, business-timezone, cursor, permissions, validation)
│   ├── api-client/       # Generated typed API contracts (OpenAPI → openapi-fetch); cross-app types live here
│   ├── marketplace/      # Marketplace adapters (Trendyol; Hepsiburada planned) + MarketplaceAdapter interface + registry
│   ├── sync-core/        # Sync primitives: job claim, checkpoint, crypto wrappers, logger, sync-log service
│   ├── crypto-core/      # Dependency-free AES-256-GCM envelope (shared by sync-core + db seed)
│   ├── order-sync/       # Idempotent order upsert (marketplace payload → domain Order)
│   ├── profit/           # Profit engine: formula, on-create estimates, settlement reconcile, fee resolution
│   └── vitest-config/    # Shared test-runner policy (worker cap via PAZARSYNC_TEST_WORKERS) for every vitest config
├── supabase/
│   └── sql/              # RLS policies, pg_cron setup, DB functions
├── docs/                 # Local-only knowledge base (gitignored)
│   ├── SECURITY.md       # CRITICAL: Tenant isolation, encryption, auth rules
│   ├── ARCHITECTURE.md   # System architecture, DB schema, API design
│   ├── PRODUCT_VISION.md # Product vision and requirements
│   ├── business-rules/   # Durable domain rules (e.g. profit-formula.md) — valid until the marketplace changes its system
│   └── integrations/
│       ├── trendyol/     # Trendyol API documentation (Turkish)
│       └── hepsiburada/  # Hepsiburada developer portal mirror (Turkish) — start at README.md
├── turbo.json
├── pnpm-workspace.yaml
└── tsconfig.base.json
```

> There is no `packages/types` package. Cross-app **request/response contracts** come from `@pazarsync/api-client` (generated from the backend OpenAPI spec); cross-app **domain enums** (Platform, OrderStatus, …) come from `@pazarsync/db`.

## Documentation References

| Document                 | Path                                    | When to Read                                                                                                                                             |
| ------------------------ | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Security Rules**       | **`docs/SECURITY.md`**                  | **MUST READ before touching user data, credentials, or cross-tenant code**                                                                               |
| Architecture & DB Schema | `docs/ARCHITECTURE.md`                  | Before designing new features or modifying the DB                                                                                                        |
| Product Vision           | `docs/PRODUCT_VISION.md`                | Before making UX or feature scope decisions                                                                                                              |
| Trendyol API Docs        | `docs/integrations/trendyol/`           | **MUST READ** before any Trendyol integration work                                                                                                       |
| Hepsiburada API Docs     | `docs/integrations/hepsiburada/`        | **MUST READ** before any Hepsiburada integration work — start from its `README.md` (index in portal sidebar order)                                       |
| Profit & Fee Rules       | `docs/business-rules/profit-formula.md` | **MUST READ** before touching the profit engine, fees, commission, VAT, returns, or stopaj — authoritative Net Kâr formula (durable, marketplace-driven) |
| Frontend Rules           | `apps/web/CLAUDE.md`                    | When working in `apps/web/`                                                                                                                              |
| Backend Rules            | `apps/api/CLAUDE.md`                    | When working in `apps/api/`                                                                                                                              |
| API Changelog            | `docs/api-changelog.md`                 | When changing any route — log under `[Unreleased]`                                                                                                       |
| Design Plans             | `docs/plans/`                           | When designing or implementing a non-trivial feature (shipped plans under `docs/plans/archive/`)                                                         |
| Testing Patterns         | `docs/TESTING.md`                       | When writing OR running tests                                                                                                                            |
| RLS Policies             | `supabase/sql/rls-policies.sql`         | When adding a tenant-scoped table or changing tenant access patterns                                                                                     |

**Trendyol integration:** Before writing any Trendyol-related code, read the relevant files under `docs/integrations/trendyol/`. Key files:

- `2-authorization.md` — API authentication
- `7-trendyol-marketplace-entegrasyonu/siparis-entegrasyonlari.md` — Order sync
- `7-trendyol-marketplace-entegrasyonu/urun-entegrasyonlari-v2.md` — Product sync
- `8-trendyol-muhasebe-ve-finans-entegrasyonu/` — Settlement & invoice data

**Hepsiburada integration:** Before writing any Hepsiburada-related code, read the relevant files under `docs/integrations/hepsiburada/` (a mirror of developers.hepsiburada.com, laid out in the portal's sidebar order). Start from its `README.md` index. Layout:

- `NN-<category>/NN-<product>/NN-<guide>.md` — narrative guides: business rules, webhook models, field descriptions
- `NN-<category>/NN-<product>/endpoints/<tag>/*.md` — one file per API operation: parameters, request/response schemas
- `NN-<category>/NN-<product>/openapi.json` — the product's raw spec and the schema source of truth (some products are Swagger 2.0: schemas under `definitions`, host under `host`)
- Every host in these docs is the test environment (`*-sit.hepsiburada.com`); the production host drops `-sit`

Key files:

- `01-baslarken/03-api-authentication/` — API authentication (integrator service key)
- `05-siparis-yonetimi/01-siparis-entegrasyonu/` — Order integration and order webhooks
- `03-listeleme-ve-satisa-acma/` — Listing, stock, price, and buybox
- `07-muhasebe-entegrasyonu/` — Accounting / settlement data

## Commands

```bash
# Install
pnpm install

# Development
pnpm dev                    # Start all apps (web + api)
pnpm dev --filter web       # Start frontend only
pnpm dev --filter api       # Start backend only

# Build
pnpm build                  # Build all apps
pnpm build --filter web     # Build frontend only
pnpm build --filter api     # Build backend only

# Database
pnpm db:generate            # Generate Prisma client
pnpm db:migration:new <name> # Create the migration for a schema change (non-interactive, scratch DB)
pnpm db:check-drift         # Fail if replaying prisma/migrations does not rebuild schema.prisma
pnpm db:migrate             # Create + apply a migration interactively (needs a TTY)
pnpm db:push                # Push schema changes (dev)
pnpm db:test-setup          # Bootstrap the isolated integration-test DB (one-time)
pnpm db:seed                # Seed database
pnpm db:studio              # Open Prisma Studio

# Type checking
pnpm typecheck              # Type check all packages
pnpm lint                   # Lint all packages
pnpm format                 # Format all files

# API contract codegen (run after backend route/schema changes)
pnpm api:sync               # Regenerate OpenAPI spec + typed @pazarsync/api-client

# Gates (CI is the single authority; see docs/TESTING.md §14)
pnpm check:affected         # Daily pre-commit gate — typecheck + lint + unit tests for changed packages (+ dependents), format check, repo audits; no DB. The pre-push hook runs only its typecheck + lint + unit part.
pnpm check:all              # On demand — every package incl. component tests, bounded (3 tasks × 2 workers); no DB
pnpm check:full             # On demand — check:all + integration suite + migration drift check (needs `supabase start`)

# Supabase (CLI, not a pnpm script)
supabase start              # Start local Supabase (Postgres on port 54322)
```

## Architecture Principles

### Multi-Tenancy Model

```
User (auth.users)
  └── has many → OrganizationMember
        └── belongs to → Organization (tenant boundary)
              └── has many → Store (marketplace connection)
                    └── has many → Orders, Products, Settlements, SyncLogs
```

- **Organization** = tenant boundary. ALL data queries MUST include `organization_id`.
- **Store** = a marketplace account (e.g., one Trendyol seller account). Operational views are always store-scoped.
- **RLS** policies enforce organization isolation at the database level as defense-in-depth.
- Backend middleware handles auth + org context injection on every request.

### API URL Pattern

All org-scoped endpoints follow: `/api/v1/organizations/:orgId/...`
Store-scoped endpoints follow: `/api/v1/organizations/:orgId/stores/:storeId/...`

### Data Flow

```
Marketplace API → webhook (apps/api) + sync-worker (pg_cron-enqueued jobs) → PostgreSQL
PostgreSQL → Hono API (Prisma) → Next.js Frontend (React Query)
```

Sync is queue-driven: a `SyncLog` row is enqueued (PENDING), and `apps/sync-worker` (a long-running process) polls, claims, and drives each job through chunks with a watchdog reclaiming stale claims. Marketplace order/product/settlement sync (Trendyol) is owned entirely by `apps/sync-worker`.

## Coding Standards (Shared)

These rules apply to ALL code in the monorepo — frontend, backend, and shared packages.

### TypeScript Discipline

- strict mode, no `any`, no `@ts-ignore`
- No type assertions (`as`) — prefer type guards and discriminated unions
- Explicit return types on exported functions/hooks
- Exhaustive switch/case with `default: never` for union types
- `as const` for static config objects

```typescript
// ❌ Bad — type assertion hides potential runtime errors
function getStoreCredentials(store: Store) {
  const creds = JSON.parse(store.credentials as string) as TrendyolCredentials;
  return creds;
}

// ✅ Good — type guard with runtime validation
function isTrendyolCredentials(value: unknown): value is TrendyolCredentials {
  return (
    typeof value === 'object' &&
    value !== null &&
    'apiKey' in value &&
    'apiSecret' in value &&
    'sellerId' in value
  );
}

function getStoreCredentials(store: Store): TrendyolCredentials {
  const parsed: unknown = JSON.parse(store.credentials);
  if (!isTrendyolCredentials(parsed)) {
    throw new StoreCredentialError(store.id, 'Invalid Trendyol credentials format');
  }
  return parsed;
}
```

```typescript
// ❌ Bad — non-exhaustive switch, missing cases silently ignored
function getOrderStatusLabel(status: OrderStatus): string {
  switch (status) {
    case 'DELIVERED':
      return 'Teslim Edildi';
    case 'SHIPPED':
      return 'Kargoda';
    default:
      return 'Bilinmiyor';
  }
}

// ✅ Good — exhaustive switch with never guard
function getOrderStatusLabel(status: OrderStatus): string {
  switch (status) {
    case 'PENDING':
      return t('order.status.pending');
    case 'PROCESSING':
      return t('order.status.processing');
    case 'SHIPPED':
      return t('order.status.shipped');
    case 'DELIVERED':
      return t('order.status.delivered');
    case 'CANCELLED':
      return t('order.status.cancelled');
    case 'RETURNED':
      return t('order.status.returned');
    default: {
      const _exhaustive: never = status;
      throw new Error(`Unhandled order status: ${_exhaustive}`);
    }
  }
}
```

### No Hard-Coded Values

- No magic numbers or strings — extract to named constants or enums
- Marketplace-specific values (commission rates, cargo types) go in config/DB
- API URLs, feature flags, limits from env vars or shared constants
- Turkish text always through i18n (next-intl), never inline

```typescript
// ❌ Bad — magic numbers and inline strings
function calculateProfit(order: Order): number {
  const commission = order.totalAmount * 0.2364;
  const shippingCost = order.desi > 3 ? 42.99 : 29.99;
  if (order.totalAmount < 150) {
    return order.totalAmount - commission - shippingCost - 5.99;
  }
  return order.totalAmount - commission - shippingCost;
}

// ✅ Good — named constants, configurable values
const MARKETPLACE_CONFIG = {
  TRENDYOL: {
    SERVICE_FEE_THRESHOLD: 150,
    DEFAULT_SERVICE_FEE: new Decimal('5.99'),
  },
} as const;

function calculateProfit(
  order: Order,
  commissionRate: Decimal,
  shippingTariff: ShippingTariff,
): Decimal {
  const commission = order.totalAmount.mul(commissionRate);
  const shippingCost = shippingTariff.getCost(order.desi);
  const serviceFee = order.totalAmount.lt(MARKETPLACE_CONFIG.TRENDYOL.SERVICE_FEE_THRESHOLD)
    ? MARKETPLACE_CONFIG.TRENDYOL.DEFAULT_SERVICE_FEE
    : new Decimal(0);

  return order.totalAmount.sub(commission).sub(shippingCost).sub(serviceFee);
}
```

### Simplicity First

- Early returns over deep nesting
- Single responsibility per function
- Flat over nested data structures
- No clever code — write for readability

```typescript
// ❌ Bad — deeply nested, hard to follow
async function syncOrders(store: Store): Promise<SyncResult> {
  if (store.isActive) {
    const credentials = await getCredentials(store.id);
    if (credentials) {
      try {
        const orders = await fetchOrders(credentials);
        if (orders.length > 0) {
          const saved = await saveOrders(store.id, orders);
          if (saved) {
            await updateSyncStatus(store.id, 'COMPLETED');
            return { success: true, count: orders.length };
          }
        }
        return { success: true, count: 0 };
      } catch (error) {
        await updateSyncStatus(store.id, 'FAILED');
        return { success: false, count: 0 };
      }
    }
    throw new Error('No credentials');
  }
  throw new Error('Store inactive');
}

// ✅ Good — early returns, flat structure
async function syncOrders(store: Store): Promise<SyncResult> {
  if (!store.isActive) {
    throw new StoreInactiveError(store.id);
  }

  const credentials = await getCredentials(store.id);
  if (!credentials) {
    throw new MissingCredentialsError(store.id);
  }

  const orders = await fetchOrders(credentials);
  if (orders.length === 0) {
    return { success: true, count: 0 };
  }

  try {
    await saveOrders(store.id, orders);
    await updateSyncStatus(store.id, 'COMPLETED');
    return { success: true, count: orders.length };
  } catch (error) {
    await updateSyncStatus(store.id, 'FAILED');
    throw new SyncFailedError(store.id, error);
  }
}
```

### Dynamic Mapping Over Repetition

- `Record<Key, Value>` lookup objects over switch chains
- Config-driven rendering — define shape once, vary data
- Map arrays for repeated structures, never copy-paste

```typescript
// ❌ Bad — switch chain for lookup
function getPlatformIcon(platform: Platform): string {
  switch (platform) {
    case 'TRENDYOL':
      return '/icons/trendyol.svg';
    case 'HEPSIBURADA':
      return '/icons/hepsiburada.svg';
    default:
      return '/icons/default.svg';
  }
}

// ✅ Good — Record lookup
const PLATFORM_ICONS: Record<Platform, string> = {
  TRENDYOL: '/icons/trendyol.svg',
  HEPSIBURADA: '/icons/hepsiburada.svg',
};

function getPlatformIcon(platform: Platform): string {
  return PLATFORM_ICONS[platform];
}
```

### Error Handling

- Never swallow errors (no empty catch blocks, no `console.log(err); return null`)
- API errors follow RFC 7807 Problem Details end-to-end — machine-readable `code`, English `title`/`detail` for logs, frontend localizes from the `code`
- Zod validation errors returned field-level via `VALIDATION_ERROR` with `errors: [{ field, code, meta? }]`
- User-facing copy ALWAYS in Turkish via next-intl on the frontend — NEVER in backend error messages, NEVER inline in components

Full error handling contract:

- **Backend** — throw one of the domain error classes from `apps/api/src/lib/errors.ts` (`UnauthorizedError`, `ForbiddenError`, `NotFoundError`, `ConflictError`, `ValidationError`, `InvalidReferenceError`, `RateLimitedError`). Wrap Prisma calls with `mapPrismaError`. Never build ProblemDetails by hand. See `apps/api/CLAUDE.md` — "Error Responses (RFC 7807)" for the full vocabulary table and examples.
- **Frontend** — every `.api.ts` function uses `throwApiError(error, response)` from `@/lib/api-error`. React Query hooks do NOT hand-roll generic toasts — the global `onError` on `QueryCache`/`MutationCache` in `apps/web/src/providers/query-provider.tsx` translates `ApiError.code` to `common.errors.<CODE>` and toasts. Opt out with `meta.silent` only when the hook owns its own UI. `UNAUTHENTICATED` and `VALIDATION_ERROR` are pre-silenced (handled by the session-expired flow and form-level inline errors respectively). See `apps/web/CLAUDE.md` — "Error Handling" for the full pipeline.

```typescript
// ❌ Bad — swallowed error, user sees nothing
async function connectStore(data: CreateStoreInput) {
  try {
    return await apiClient.POST('/v1/.../stores', { body: data });
  } catch (error) {
    console.log(error);
    return null;
  }
}

// ❌ Bad — hand-rolled generic toast, stacks on top of the global onError, loses the code
function useConnectStore() {
  return useMutation({
    mutationFn: connectStore,
    onError: () => toast.error('Bağlanamadı'),
  });
}

// ✅ Good — api function throws via throwApiError; hook lets the global onError translate
// apps/web/src/features/stores/api/connect-store.api.ts
export async function connectStore(body: ConnectStoreBody): Promise<Store> {
  const { data, error, response } = await apiClient.POST('/v1/.../stores', { body });
  if (error !== undefined) throwApiError(error, response);
  return data;
}

// apps/web/src/features/stores/hooks/use-connect-store.ts — no custom onError
export function useConnectStore() {
  return useMutation({ mutationFn: connectStore });
}
```

### File & Naming Conventions

- Files: `kebab-case.ts` / `kebab-case.tsx`
- Components: `PascalCase` name, `kebab-case` file
- Hooks: `use-` prefix, kebab-case file
- Types: `PascalCase` with purpose suffix (`OrderListResponse`, `CreateStoreInput`)
- Constants: `UPPER_SNAKE_CASE`
- No barrel exports except at package boundaries

```
// ❌ Bad
OrdersTable.tsx          → component file in PascalCase
useOrders.ts             → hook without kebab-case
types.ts                 → generic name
helpers.ts               → vague name

// ✅ Good
orders-table.tsx         → kebab-case file, exports OrdersTable
use-orders.ts            → kebab-case with use- prefix
order.types.ts           → domain-specific name
format-currency.ts       → descriptive name
```

## Testing

PazarSync uses a hybrid testing strategy — strict TDD for pure logic, test-with-code for routes/services, pragmatic for UI, MANDATORY for multi-tenancy invariants. See `docs/TESTING.md` for the full pattern library.

Non-negotiable rules:

- Every org-scoped endpoint MUST have a multi-tenancy isolation test in `apps/api/tests/integration/tenant-isolation/`. No exceptions.
- Every utility/pure function MUST have unit tests. TDD discipline (write test → see it fail → implement → see it pass).
- Every new endpoint MUST have at least one happy-path integration test in the SAME PR as the route code.
- Frontend hooks that fetch data MUST have a test using MSW. Components with user interaction (forms, modals) MUST have a component test.
- Never commit with failing tests, never commit with `it.skip` without a comment + tracked TODO.

Commands:

- `pnpm --filter <pkg> exec vitest run <file>` — the files your change touches; the default way to verify a change
- `pnpm --filter <pkg> test:unit` — one package's DB-free tests
- `pnpm test:integration` — the whole integration suite (needs `supabase start` + `pnpm db:test-setup`); CI runs it on every PR that touches backend code, so locally run only the integration files your change touches
- `pnpm test:watch` — watch mode
- `pnpm check:affected` — daily pre-commit gate: affected typecheck + lint + unit tests, format check, repo audits; no DB
- `pnpm check:all` / `pnpm check:full` — on-demand full local mirrors of CI (without / with the integration suite)
- Worker count: every vitest config reads `PAZARSYNC_TEST_WORKERS` (default 2 in CI, 50% locally). Never set `VITEST_MAX_WORKERS` — vitest applies it after the config, overriding `maxWorkers` (integration suites create exactly one database clone per configured worker) and `fileParallelism: false` where a suite still needs it.

## No Utility Duplication

The same function must NEVER be defined in more than one place. Before writing a new utility:

1. Check `packages/utils/src/` — shared across the entire monorepo
2. Check `apps/web/src/lib/` — frontend-only utilities
3. Check `apps/api/src/lib/` — backend-only utilities

**Rules:**

- If both frontend and backend need it → `packages/utils/`
- If only frontend needs it → `apps/web/src/lib/`
- If only backend needs it → `apps/api/src/lib/`

```typescript
// ❌ Bad — formatCurrency defined in both apps
// apps/web/src/lib/format.ts
export function formatCurrency(val: number) { ... }
// apps/api/src/lib/format.ts
export function formatCurrency(val: number) { ... }

// ✅ Good — single source of truth
// packages/utils/src/currency.ts
export function formatCurrency(value: Decimal | string | number): string { ... }
// Used in both apps via: import { formatCurrency } from '@pazarsync/utils';
```

## Feature Boundaries & Promotion Rules

`apps/web/src/features/<X>/` is a **vertical slice**: it owns its own `api/`, `components/`, `hooks/`, `lib/`, and `validation/`. The entire slice is feature-private. **No file inside `features/<X>/` may import from `features/<Y>/`.** When two features need the same symbol, the symbol does not belong to either feature — it belongs to the shared layer.

### The location decision

| Symbol used by                              | Lives in                                                                                   |
| ------------------------------------------- | ------------------------------------------------------------------------------------------ |
| One feature only                            | `apps/web/src/features/<X>/<lib\|components\|hooks>/`                                      |
| 2+ features (web only)                      | `apps/web/src/lib/` (utils/hooks) · `apps/web/src/components/patterns/` (composites)       |
| 2+ features (web AND api)                   | `packages/utils/` (utils) · `@pazarsync/api-client` (cross-app request/response contracts) |
| Domain enums (Platform, OrderStatus, …)     | `@pazarsync/db` (Prisma 7 emits them during `pnpm db:generate`) — never duplicate          |
| Marketplace/business config (rates, limits) | `apps/api/src/config/` or DB tables — never inline in feature code                         |

### When to promote

Promote the moment a second feature needs the symbol — not earlier, not later.

- **Earlier (premature)** is also wrong: two similar functions in two features may not actually be the same abstraction yet. Write twice, then promote on the third use, OR when both call sites genuinely behave identically. WET (Write Everything Twice) is fine; WET+1 is the promotion trigger.
- **Later (rotting)** is what audit catches: any cross-feature import is a violation, period. Either the symbol belongs in shared, or the second feature is reaching into the wrong place.

### Cross-feature types

Type-only imports across features are softer than runtime imports — no bundle dependency, only a compile-time shape — but still a smell. If feature A and feature B both depend on the same `Organization` shape, that shape is a **shared contract**, not feature-A's private detail. Move it to:

- `@pazarsync/api-client` if it's a request/response contract both web and api consume (it's generated from the backend OpenAPI spec — change the Zod schema, then `pnpm api:sync`)
- `apps/web/src/lib/` (or a dedicated `apps/web/src/types/` later) if only web consumes it

The audit downgrades type-only edges to `warn` by default; treat the warn list as a backlog, not as "no problem".

### Enforcement: the audit script

Enforced in CI (lint job, via `pnpm audit:all`) and run locally by `pnpm check:affected` / `check:all`:

```bash
pnpm audit:boundaries          # human-readable report
pnpm audit:boundaries --json   # machine-readable
```

The script lives at `scripts/audit-feature-boundaries.ts`. The policy (what counts as `error` vs `warn` vs `allow`) is in `scripts/audit-feature-boundaries.config.ts` — **policy lives in one file, edit there to tune strictness or add aggregator exemptions**. Do not silence by editing the script itself.

If you genuinely need a cross-feature edge (e.g. a `dashboard` feature that aggregates domains by design), express it in the config with an explicit `'allow'` decision and a comment naming the reason. An audited exception in code beats an unaudited one in someone's head.

## Shared Packages

- `@pazarsync/db` — Prisma 7 client (generated to `../generated/prisma`), driver adapter (`@prisma/adapter-pg`), migration scripts, domain enums (`@pazarsync/db/enums`)
- `@pazarsync/utils` — Currency formatting (TRY), date + business-timezone helpers, cursor, permissions, Zod schemas shared between frontend and backend
- `@pazarsync/api-client` — Generated typed API contracts (backend OpenAPI → `openapi-fetch`); the home for cross-app request/response types
- `@pazarsync/marketplace` — Marketplace adapters: Trendyol adapter (Hepsiburada planned; the registry rejects it today), the `MarketplaceAdapter` interface, and the platform registry. Consumed by both `apps/api` and `apps/sync-worker`
- `@pazarsync/crypto-core` — Dependency-free AES-256-GCM envelope (`encrypt`/`decrypt`) shared by `@pazarsync/sync-core` and the db seed — single source of truth for the credential wire format, importable by any package without a workspace cycle
- `@pazarsync/sync-core` — Sync engine primitives: job claim, checkpoint, credential-crypto wrappers (envelope in `@pazarsync/crypto-core`), logger, `sync-log` service, `mapPrismaError`
- `@pazarsync/order-sync` — Idempotent order upsert (marketplace payload → domain `Order`)
- `@pazarsync/profit` — Profit calculation engine: formula, on-order-create estimates, settlement reconciliation, fee resolution, calculability inference
- `@pazarsync/vitest-config` — Shared test-runner policy: `testWorkers()` sizes every vitest pool from `PAZARSYNC_TEST_WORKERS` (2 in CI, 50% locally) and neutralizes `VITEST_MAX_WORKERS`. Every vitest config sets `maxWorkers: testWorkers()`

**API request/response contracts** are generated into `@pazarsync/api-client` from backend Zod schemas (see `docs/plans/archive/2026-04-16-api-docs-design.md`). **Domain enums** (Platform, OrderStatus, MemberRole, …) come from `@pazarsync/db` — Prisma 7 emits them as TypeScript types during `pnpm db:generate`.

### Database (packages/db)

- Prisma 7: Generator is `prisma-client` (not `prisma-client-js`), output to `../generated/prisma`
- Prisma 7: Datasource config in `prisma.config.ts`, not in schema file
- Prisma 7: Driver adapter required — use `@prisma/adapter-pg` for PostgreSQL
- Prisma 7: ESM default — `"type": "module"` in package.json
- Prisma schema uses `@@map` for snake_case table names
- All tables with tenant data MUST have `organization_id` column with index (platform tables such as `platform_admins` and `admin_audit_logs` are not tenant data)
- Soft delete not used — hard delete with cascading
- `created_at` and `updated_at` on all tables (an append-only table such as `admin_audit_logs`, `own_shipping_tariff_versions` or `own_shipping_tariff_rows` carries only `created_at`)
- Credentials stored as encrypted JSON (encryption at application layer)
- Use composite unique constraints for marketplace entity deduplication
- `Decimal.js` for monetary calculations, never floating point
- Every schema change ships its migration in the same commit. Create it with `pnpm db:migration:new <snake_case_name>`: it replays `prisma/migrations` on a scratch database, diffs that against `schema.prisma` and writes the difference as a new migration folder (`prisma migrate dev` needs a TTY, so agents do not use it). Append any data backfill to the generated SQL by hand.
- Apply a new migration to the dev DB with `pnpm --filter @pazarsync/db exec prisma migrate deploy`, then run `pnpm db:generate`. If the dev DB already has the change (for example from `pnpm db:push`), record it with `pnpm --filter @pazarsync/db exec prisma migrate resolve --applied <folder>` instead. `pnpm db:check-drift` must report no drift; CI enforces it.

```typescript
// ❌ Bad — floating point for money
const profit = order.totalAmount - order.commissionAmount - order.shippingCost;
// 100.10 - 23.64 - 29.99 = 46.46999999999999

// ✅ Good — Decimal.js for precision
const profit = order.totalAmount.sub(order.commissionAmount).sub(order.shippingCost);
// 100.10 - 23.64 - 29.99 = 46.47
```

## Environment Variables

```bash
# apps/web
NEXT_PUBLIC_SUPABASE_URL=
NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY=   # sb_publishable_*, safe client-side
NEXT_PUBLIC_API_URL=           # Hono backend URL

# apps/api
DATABASE_URL=                  # Supabase PostgreSQL connection string
DIRECT_URL=                    # Supabase direct connection (for migrations)
SUPABASE_URL=
SUPABASE_SECRET_KEY=           # sb_secret_*, server-only (bypasses RLS)
TRENDYOL_BASE_URL=             # Marketplace API base URLs
HEPSIBURADA_BASE_URL=
ENCRYPTION_KEY=                # For encrypting store credentials
```

## Git Conventions

- Branch naming: `feature/xxx`, `fix/xxx`, `refactor/xxx`
- Commit messages: conventional commits (feat, fix, refactor, docs, chore) — **kept in English** (machine/tooling convention; the type prefix and scope stay English)
- PR title: a **conventional commit in English** (`feat`/`fix`/… + scope) — squash-merge uses the PR title verbatim as the main commit message, and CI enforces it (`PR title is conventional`), so it follows the same rule as commit messages. PR description (body): **clear Turkish** so the owner can read it directly. See "Communication & Written Content Language" below
- PR required for main branch
- No force push to main

## Communication & Written Content Language

The repo owner reads Turkish, not English. Anything a human reads as prose MUST be written in **clear, complete, meaningful Turkish sentences** — never a dense soup of abbreviations, code identifiers, arrows, and math symbols (`Σ`, `×`, `÷`, `→`) that buries the meaning. State the "what" and the "why" in plain language first; use code identifiers and figures inline only to add precision, not as a substitute for the sentence.

This applies to:

- **Chat replies to the owner** — explanations, summaries, status updates, and questions. Full Turkish sentences, the same care as everything below.
- **PR descriptions (the body)** — written in Turkish so the owner can read them directly. Lead with a plain-language summary of what changed and why. (The PR _title_ is the exception — it is an English conventional commit, see below.)
- **Design plans and findings notes meant for a human** (`docs/plans/`, memory topic files) — same rule; readability over shorthand density.

What stays in English:

- **Commit messages and PR titles** — English conventional commits (`feat`/`fix`/`refactor`/`docs`/`chore` + scope). The PR title belongs here because squash-merge turns it into the main commit message and CI gates it (`PR title is conventional`); only the PR _description_ is Turkish.
- **Code** — identifiers, variable/type names, and code comments.
- **Backend error `title`/`detail`** — English for logs; the frontend localizes to Turkish from the error `code` via next-intl.

Rule of thumb: if a person reads it as prose, write clear Turkish sentences. If a tool or another developer parses it as structured technical tokens, English is correct.

## Verification

- After editing any source file, run the tests that exercise the change:
  - the test files you touched or that cover the changed code: `pnpm --filter <package> exec vitest run <file>`
  - `pnpm --filter <package> test:unit` — for a logic change in a package
  - for a route, service, or DB query change: the matching integration files (needs `supabase start`). The full integration suite is CI's job.
- After adding a new endpoint, write the integration test in the same PR. Do NOT merge route code without its test.
- After adding a new org-scoped endpoint, write the multi-tenancy isolation test in the same PR (see `docs/TESTING.md` § "Multi-Tenancy Test Pattern").
- **Before committing**: run `pnpm check:affected` — typecheck, lint and unit tests for the changed packages (and their dependents), format check, repo audits. No DB required.
- **Before opening a PR**: `git push` re-runs the affected typecheck + lint + unit part (format and audits are enforced again in CI); CI is the single authority for the component, integration and RLS suites. Wait for CI to be green (`gh pr checks <n> --watch` must exit 0).
- **Never run the RLS suite** (`tests/integration/rls/**`) — it TRUNCATEs the dev database; its config refuses to load without `PAZARSYNC_ALLOW_DEV_DB_TRUNCATE=1`, which only CI sets.
- Start any test run that can exceed ~60 s in the background, one heavy run at a time — parallel heavy runs freeze the developer machine and turn green suites red.
- Never commit with failing tests. If a test reveals a bug in your work, fix the bug — don't disable the test.
- Never commit with skipped tests (`it.skip`, `describe.skip`) without:
  - A code comment explaining why it's skipped, AND
  - A tracked issue/TODO with the unskip plan
- After ANY code edit to TypeScript/TSX files, run `npx tsc --noEmit` for the affected package before proceeding. Fix errors immediately — do not ask the user.

## Pre-Commit Skill Workflow

Before running `pnpm check:affected`, apply skills in this order on all changed code:

1. Run `/code-review` on all changed code. It covers correctness bugs AND the reuse / simplification / efficiency cleanups, so it supersedes the old `/simplify` step (which was quality-only and never hunted bugs). Apply findings with `--fix` (or by hand); raise the effort (`high` / `ultra`) for a deeper, broader pass on larger or higher-risk diffs. `/simplify` stays available for a cleanup-only pass when you explicitly do NOT want bug-hunting, but `/code-review` is the default pre-commit gate.
2. After `/code-review` finishes, run `/vercel-react-best-practices` on changed React/Next.js code, and `supabase-postgres-best-practices` on changed database code (if applicable).
3. If the change touches `apps/web` (frontend), run `/frontend-pr-review` before opening the PR — do not skip this just because the diff looks small. It is the PazarSync-specific convention & UI/UX gate (defined in `.claude/skills/frontend-pr-review/`): it reviews the changed frontend diff against this repo's own living rules (root + `apps/web/CLAUDE.md`, `docs/SECURITY.md`, and the design memories), reports violations by severity (blocker / warning / suggestion), and auto-fixes only the unambiguous ones. It complements `/code-review` (general bug hunting) — it does not replace it.
4. After all skill fixes are done, run `pnpm check:affected` and fix every error.

## Bug Fix Workflow

For any bug fix:

1. Read all relevant files first.
2. State the root cause and which layer (data vs rendering vs layout) is broken.
3. Fix autonomously — no approval needed.

## LLM Reference Docs

Pull current docs via `WebFetch` or the `context7` MCP server before writing code that touches a library API — Anthropic's training cutoff is January 2026 and these libs ship monthly.

- Hono: https://hono.dev/llms-full.txt
- Supabase: https://supabase.com/llms.txt
- Next.js: https://nextjs.org/llms.txt
- Prisma: https://prisma.io/llms.txt
- For everything else: `mcp__context7__query-docs` with the library name (React Query, Zod, Tailwind, Vitest, MSW, jose, react-hook-form, decimal.js, etc.) — do not rely on training-time memory for API shapes.
