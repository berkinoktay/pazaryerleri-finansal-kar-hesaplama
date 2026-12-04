import {
  WEBHOOK_REGISTER_PRODUCTION_STORES_ENV,
  isWebhookRegistrationAllowed,
} from '@pazarsync/marketplace';
// `requireEnv` is shared with apps/sync-worker, so it lives in
// `@pazarsync/utils` (single source of truth). Re-exported here so existing
// `import { requireEnv } from '../lib/env'` callers in this app keep working.
import { requireEnv } from '@pazarsync/utils';

export { requireEnv };

const ALLOWED_NODE_ENVS = ['production', 'staging', 'development', 'test'] as const;
type NodeEnv = (typeof ALLOWED_NODE_ENVS)[number];

function isNodeEnv(value: string): value is NodeEnv {
  return ALLOWED_NODE_ENVS.some((allowed) => allowed === value);
}

/**
 * Validate NODE_ENV at boot. Defense-in-depth for `apps/api/src/app.ts`,
 * which gates the OpenAPI docs surface on an explicit `development`/
 * `staging` allowlist (fail-closed against anything else).
 *
 * Asymmetric strictness:
 *   - Unset → warn only. We do NOT mutate `process.env.NODE_ENV` so the
 *     docs gate stays closed if a production deploy ever boots with the
 *     var unset (broken deploy script, forgotten platform config). Local
 *     dev still boots; the developer sees the warning and either lives
 *     with docs at /v1/docs being 404 or adds NODE_ENV=development to
 *     their .env (recommended).
 *   - Set to an unrecognised value → throw. A typo like 'prod' or
 *     'PRODUCTION' would silently flip the docs gate the wrong way, so
 *     fail-fast wins here.
 *
 * Production hosting platforms (Vercel, Render, Docker images, etc.)
 * inject NODE_ENV=production automatically, so the unset path is
 * realistically a local-dev concern.
 */
function readNodeEnv(): NodeEnv | undefined {
  const raw = process.env['NODE_ENV'];
  if (raw === undefined || raw.length === 0) {
    console.warn(
      `[env] NODE_ENV is not set. OpenAPI docs (/v1/docs, /v1/openapi.json) ` +
        `will stay off (fail-closed). To enable docs locally, add ` +
        `NODE_ENV=development to your workspace-root .env. Production ` +
        `deployments MUST set NODE_ENV=production explicitly.`,
    );
    return undefined;
  }
  if (!isNodeEnv(raw)) {
    throw new Error(
      `NODE_ENV='${raw}' is not recognised. Must be one of: ${ALLOWED_NODE_ENVS.join(', ')}. ` +
        `Common typos: 'prod' → 'production', 'dev' → 'development'.`,
    );
  }
  return raw;
}

/**
 * Fail fast at startup if any required env var is missing. Called from
 * `index.ts` before `createApp()` so misconfigured deployments surface
 * during process boot, not on the first authenticated request.
 *
 * Deliberately outside `createApp()` itself: tests that exercise the
 * factory do not need to mock every env var, and the build-time OpenAPI
 * dump script can import `createApp()` without a full env setup.
 */
export function validateRequiredEnv(): void {
  const required = [
    'DATABASE_URL',
    'ENCRYPTION_KEY',
    'SUPABASE_URL',
    'SUPABASE_SECRET_KEY',
    'TRENDYOL_PROD_BASE_URL',
    'TRENDYOL_SANDBOX_BASE_URL',
    // PR-C2: webhook receiver callback URL builder reads this to construct
    // /v1/webhooks/orders/:storeId per-store endpoint. Trendyol register
    // call rejects http://, localhost, 127.0.0.1 — see webhook design §13.
    'PUBLIC_API_BASE_URL',
  ] as const;
  for (const key of required) {
    requireEnv(key);
  }
  // NODE_ENV gets its own helper because we also validate the value, not
  // just presence — unknown modes (e.g. 'prod', 'PRODUCTION') would still
  // pass a non-empty presence check but flip the docs gate the wrong way.
  const nodeEnv = readNodeEnv();

  // The production-store webhook gate is meant for dev/ngrok deployments. On a
  // production deployment it silently drops real-time order delivery, so say
  // so at boot.
  if (
    nodeEnv === 'production' &&
    !isWebhookRegistrationAllowed({
      environment: 'PRODUCTION',
      registerProductionStores: process.env[WEBHOOK_REGISTER_PRODUCTION_STORES_ENV],
    })
  ) {
    console.warn(
      `[env] ${WEBHOOK_REGISTER_PRODUCTION_STORES_ENV}=false while NODE_ENV=production: this deployment registers no Trendyol webhook for PRODUCTION stores and the sync-worker removes the existing ones, so orders arrive only through the hourly poll. Unset it unless this is intentional.`,
    );
  }
}
