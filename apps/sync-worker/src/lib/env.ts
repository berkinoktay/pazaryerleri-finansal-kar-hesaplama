/**
 * Sync-worker environment reading + numeric validation.
 *
 * SYNC_HISTORICAL_BACKFILL_DAYS — how many days backward the initial
 * sync window walks. Production default = 0 (strict forward-only —
 * only orders created after store.createdAt). Dev/stage may set 90
 * for settlement testing against historical orders. A positive value is
 * fail-closed: validateRequiredEnv() rejects it unless
 * ALLOW_HISTORICAL_BACKFILL=true is also set (see below), so it can never
 * be enabled by accident in production.
 *
 * ALLOW_HISTORICAL_BACKFILL — explicit acknowledgement that a positive
 * SYNC_HISTORICAL_BACKFILL_DAYS is intended. Must be the literal 'true'.
 * Dev/stage-only: backfilled pre-connect orders carry cost snapshots from
 * before the store's costs existed, so their profit numbers are wrong — this
 * opt-in exists so that footgun is never armed silently.
 *
 * SYNC_SAFETY_NET_HOURS — cron's per-tick lookback window. Webhook
 * is the primary ingest path; cron sweeps the trailing N hours to
 * catch anything the webhook missed (delivery failure, our downtime).
 *
 * SYNC_WORKER_CONCURRENCY — how many claimed sync jobs the worker runs at
 * once in its in-process bounded pool (apps/sync-worker/src/index.ts).
 * Optional; a positive integer, defaults to 4. Each concurrent job holds a
 * Postgres connection for the duration of a chunk, so this must stay under
 * the Prisma/pg pool ceiling — raise it only alongside the pool size. An
 * unset/blank value falls back to the default; an invalid value throws at
 * read time so a typo fails fast at boot.
 *
 * WEBHOOK_PRUNE_EXTRA_BASE_URLS — optional, runtime-only (read directly by the
 * webhook-reconcile handler, not validated here): a comma-separated list of
 * RETIRED public base URLs whose leftover Trendyol subscriptions the reconciler
 * should additionally prune after PUBLIC_API_BASE_URL changed. Unset in normal
 * setups; no boot/test-env wiring needed.
 *
 * WEBHOOK_REGISTER_PRODUCTION_STORES: optional, read once per tick by the
 * webhook-reconcile handler. The literal "false" (trimmed, case-insensitive)
 * stops this deployment from registering webhooks for PRODUCTION stores and
 * makes the reconciler remove the ones it created; unset keeps the default
 * (registration on). validateRequiredEnv() only logs the gated state at boot.
 *
 * WEBHOOK_INGRESS_PROBE: optional, read once per tick by the webhook-reconcile
 * handler (`isIngressProbeEnabled`). Before registering a subscription the
 * reconciler probes its own public URL (at most once per tick) and, while the
 * probe fails, holds new registrations back and keeps each store's tracked
 * subscription; secret rotations still run and nothing is deleted because of
 * the probe. Only the literal "false" (trimmed, case-insensitive) turns the
 * probe off; unset or any other value keeps it on. Turn it off only where the
 * worker cannot reach its own PUBLIC_API_BASE_URL even though Trendyol can
 * (restricted egress): subscriptions are then registered as if the probe always
 * passed. validateRequiredEnv() only logs the disabled state at boot.
 *
 * WEBHOOK_EVENT_RETENTION_DAYS — how many days of `webhook_events` rows
 * the daily cleanup tick keeps. Optional; defaults to 90. Read directly by
 * the webhook-event-cleanup handler (not via readSyncEnv), so it is not
 * validated here — an unset/invalid value falls back to the default (an
 * invalid value additionally warns once).
 */

import {
  WEBHOOK_REGISTER_PRODUCTION_STORES_ENV,
  isWebhookRegistrationAllowed,
} from '@pazarsync/marketplace';
import { syncLog } from '@pazarsync/sync-core';
import { requireEnv } from '@pazarsync/utils';

interface SyncEnv {
  historicalBackfillDays: number;
  safetyNetHours: number;
}

/** Switch for the webhook reconciler's ingress probe; see the header above. */
export const WEBHOOK_INGRESS_PROBE_ENV = 'WEBHOOK_INGRESS_PROBE';

/**
 * Whether the webhook reconciler probes its own ingress. False only for the
 * literal "false" (trimmed, case-insensitive) in `WEBHOOK_INGRESS_PROBE`.
 */
export function isIngressProbeEnabled(): boolean {
  return process.env[WEBHOOK_INGRESS_PROBE_ENV]?.trim().toLowerCase() !== 'false';
}

function parseNonNegativeInt(varName: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`${varName} must be a non-negative integer, got "${value}"`);
  }
  return parsed;
}

function parsePositiveInt(varName: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${varName} must be a positive integer, got "${value}"`);
  }
  return parsed;
}

export function readSyncEnv(): SyncEnv {
  return {
    historicalBackfillDays: parseNonNegativeInt(
      'SYNC_HISTORICAL_BACKFILL_DAYS',
      process.env['SYNC_HISTORICAL_BACKFILL_DAYS'],
      0,
    ),
    safetyNetHours: parsePositiveInt(
      'SYNC_SAFETY_NET_HOURS',
      process.env['SYNC_SAFETY_NET_HOURS'],
      8,
    ),
  };
}

// Default in-process worker-pool size. Four keeps peak connection demand
// (the pool jobs plus the handful of background ticks — watchdog,
// buffer-promote, webhook-reconcile, variant-resolution, event-cleanup)
// comfortably under the pg adapter's default pool ceiling.
const DEFAULT_WORKER_CONCURRENCY = 4;

/**
 * How many claimed sync jobs the worker runs concurrently in its bounded
 * in-process pool. Reads SYNC_WORKER_CONCURRENCY (positive integer, default
 * 4). Kept separate from readSyncEnv so its consumer (the poll loop in
 * index.ts) reads only what it needs, and so validateRequiredEnv stays
 * unchanged — an unset value is valid (falls back to the default), while an
 * invalid one throws here and is caught by the boot config-invalid guard.
 */
export function readWorkerConcurrency(): number {
  return parsePositiveInt(
    'SYNC_WORKER_CONCURRENCY',
    process.env['SYNC_WORKER_CONCURRENCY'],
    DEFAULT_WORKER_CONCURRENCY,
  );
}

// Worker-specific required vars — deliberately NARROWER than apps/api's:
// the worker uses Prisma (DATABASE_URL) + credential decryption
// (ENCRYPTION_KEY) + the Trendyol adapter base URLs, but never touches
// SUPABASE_URL / SUPABASE_SECRET_KEY (no Supabase Auth or JS client calls).
const REQUIRED_ENV = [
  'DATABASE_URL',
  'ENCRYPTION_KEY',
  'TRENDYOL_PROD_BASE_URL',
  'TRENDYOL_SANDBOX_BASE_URL',
] as const;

/**
 * Fail fast at worker boot if a required env var is missing. Called first
 * thing in `main()` so a misconfigured deployment (or a forgotten local
 * `.env`) surfaces immediately with a clear message, instead of throwing a
 * Prisma/crypto error deep inside the first sync.
 *
 * `PUBLIC_API_BASE_URL` is recommended-not-required: without it the webhook
 * reconcile tick is disabled (the hourly cron is the safety net), so a
 * missing value is a one-time warning rather than a boot failure.
 */
export function validateRequiredEnv(): void {
  for (const key of REQUIRED_ENV) {
    requireEnv(key);
  }

  // SYNC_HISTORICAL_BACKFILL_DAYS is a dev/stage-only escape hatch for testing
  // settlement reconciliation against historical orders. Backfilling pre-connect
  // orders predates the store's cost snapshots, so their profit would be computed
  // against costs that did not exist yet — silently wrong numbers. This is
  // fail-closed and does NOT key off NODE_ENV: production images do not set
  // NODE_ENV (verified in the worker Dockerfile), so a NODE_ENV gate would fail
  // OPEN in prod. Instead any positive backfill requires an explicit
  // ALLOW_HISTORICAL_BACKFILL=true acknowledgement — absent it, boot fails.
  const historicalBackfillDays = parseNonNegativeInt(
    'SYNC_HISTORICAL_BACKFILL_DAYS',
    process.env['SYNC_HISTORICAL_BACKFILL_DAYS'],
    0,
  );
  if (historicalBackfillDays > 0 && process.env['ALLOW_HISTORICAL_BACKFILL'] !== 'true') {
    throw new Error(
      `SYNC_HISTORICAL_BACKFILL_DAYS is a dev/stage-only escape hatch and is set to ` +
        `"${process.env['SYNC_HISTORICAL_BACKFILL_DAYS']}". Historical backfill reads pre-connect ` +
        `orders whose cost snapshots would be wrong (silently incorrect profit), so it must NEVER ` +
        `be enabled in production. To acknowledge this in dev/stage, set ` +
        `ALLOW_HISTORICAL_BACKFILL=true; otherwise leave SYNC_HISTORICAL_BACKFILL_DAYS at 0.`,
    );
  }

  const publicApiBaseUrl = process.env['PUBLIC_API_BASE_URL'];
  if (publicApiBaseUrl === undefined || publicApiBaseUrl.length === 0) {
    syncLog.warn('worker.config.webhook-disabled', {
      hint:
        'PUBLIC_API_BASE_URL is not set — Trendyol webhook reconcile is disabled ' +
        '(the hourly cron remains the safety net). Set it to your public https URL to enable webhooks.',
    });
  }

  if (
    !isWebhookRegistrationAllowed({
      environment: 'PRODUCTION',
      registerProductionStores: process.env[WEBHOOK_REGISTER_PRODUCTION_STORES_ENV],
    })
  ) {
    syncLog.info('worker.config.webhook-production-stores-disabled', {
      hint: `${WEBHOOK_REGISTER_PRODUCTION_STORES_ENV}=false: this deployment registers no Trendyol webhook for PRODUCTION stores. While PUBLIC_API_BASE_URL is an https URL the webhook reconciler also removes the ones it created; the hourly order poll keeps those stores in sync.`,
    });
  }

  if (!isIngressProbeEnabled()) {
    syncLog.info('worker.config.webhook-ingress-probe-disabled', {
      hint: `${WEBHOOK_INGRESS_PROBE_ENV}=false: the webhook reconciler skips its ingress probe and registers subscriptions even when the public URL is unreachable.`,
    });
  }
}
