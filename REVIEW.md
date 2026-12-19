# REVIEW.md — what a PazarSync review looks for

PazarSync holds marketplace credentials, customer data, orders and cost data for many independent sellers, and sellers make pricing decisions from the profit it shows. Review for the failures that hurt them, prove each one, and keep everything else short.

## Important: report these first

- One organization or store can see or change another's data: a query without the `organization_id` filter, a store-scoped path that skips the ownership check, a new tenant table without an RLS policy, or an org-scoped endpoint without a tenant-isolation test.
- A credential leaves its envelope: a decrypted marketplace key logged, returned in a response, stored in plaintext or decrypted outside a marketplace adapter.
- Wrong money: floating-point math on amounts, a profit, fee, commission, VAT, return or stopaj result that disagrees with `docs/business-rules/profit-formula.md`, or a profit calculated in the frontend.
- Data loss or corruption: a migration that drops or rewrites data without a backfill, a sync or webhook path that is not idempotent (duplicate orders, double-counted settlements), or a job claim that two workers can take at once.
- A user-visible failure the global error pipeline does not cover: a swallowed error, a hand-built ProblemDetails body, a 401 where the session is still valid (it signs the user out).

## How to report

- Every claim about behavior names a file and line, and the input or state in which it breaks. A suspicion that cannot be shown that way is marked unverified.
- When a bug is one instance of a pattern, search for the siblings and report all of them, so the fix covers every case.
- Review the change against these risky areas, which have broken before: `apps/api/src/middleware/` and org-scoped routes, `supabase/sql/rls-policies.sql`, `packages/crypto-core` and the credential wrappers in `packages/sync-core`, `packages/profit`, `packages/order-sync`, `packages/webhook-ingest`, the job claim and watchdog in `apps/sync-worker`, the campaign workbook pipeline in `apps/api/src/workbooks/`, and `packages/db/prisma/migrations/`.

## Skip

- `pnpm-lock.yaml`, `packages/api-client/openapi.json`, anything under `generated/`, and other generated code.
- What CI already checks: types, lint, formatting, the `pnpm audit:*` scripts (feature boundaries, barrels, error-code drift, float money in the profit core, test config), migration drift and the PR title.

## Nits

Style, naming and taste are Nit, at most five per review, and never block. On a re-review, look only at what changed since the last round, and stop after one round of fixes: every extra nit is another commit and another round.
