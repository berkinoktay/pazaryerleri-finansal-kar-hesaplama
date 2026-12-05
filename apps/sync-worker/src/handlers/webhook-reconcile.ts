/**
 * Self-healing Trendyol webhook reconcile tick.
 *
 * For every ACTIVE TRENDYOL store, ensures exactly one healthy webhook
 * subscription points at `${PUBLIC_API_BASE_URL}/v1/webhooks/orders/{storeId}`,
 * and prunes Trendyol-side orphans (subscriptions whose storeId is no longer
 * active) — fully automatically, surviving db resets, sandbox testing, failed
 * connects, and base-URL/ngrok changes. Invisible to end users.
 *
 * Idempotent: in steady state each tick is one GET per distinct seller, with no
 * ingress probe and no writes. Per-seller failures are isolated and logged
 * so one bad seller never blocks the others, and the tick wrapper keeps the
 * worker from ever crashing.
 *
 * Trendyol webhooks are per-seller-per-environment (one subscription set per
 * `externalAccountId` == supplierId, keyed additionally by PROD vs SANDBOX so a
 * shared supplierId in two environments never fights over one remote list), so
 * stores are grouped by `${externalAccountId}::${environment}` and reconciled
 * one group at a time.
 *
 * SAFETY: `planWebhookReconcile` only ever updates/prunes subscriptions whose
 * callback URL is under our own `PUBLIC_API_BASE_URL` (or an operator-listed
 * RETIRED base via `WEBHOOK_PRUNE_EXTRA_BASE_URLS`) — see its safety invariant.
 * A dev/ngrok reconciler can never delete a production deployment's webhooks,
 * even when they share the same Trendyol seller.
 *
 * PRODUCTION-STORE GATE: when `WEBHOOK_REGISTER_PRODUCTION_STORES` is "false"
 * (see `isWebhookRegistrationAllowed`), PRODUCTION stores are kept out of the
 * plan. The hooks this deployment created for them become unclaimed and are
 * pruned like any orphan, nothing is registered or rotated for them, and their
 * webhook fields are cleared once the remote hook is gone. This stops a dev
 * deployment whose tunnel is down from making Trendyol email a real seller
 * about failed deliveries every hour. SANDBOX stores are never affected; the
 * hourly order poll keeps gated stores in sync.
 *
 * INGRESS GATE: the worker probes its own public URL (`probeIngress`, GET
 * `${PUBLIC_API_BASE_URL}/v1/health`) only when the probe can change what a
 * tick does: at most once per tick, and only for a seller whose plan registers
 * a hook or would prune the hook an eligible store tracks. A steady-state tick
 * sends no probe. While the probe fails:
 * - registers wait, so no new hook points Trendyol at a dead tunnel or ingress
 *   (each failed delivery makes Trendyol e-mail the seller);
 * - updates (secret rotations) still run: the planner only rotates the live
 *   hook at the store's own callback URL and the PUT rewrites that same URL, so
 *   it never points Trendyol anywhere new, while deferring it would leave a hook
 *   our DB cannot authenticate, and on a false negative probe that hook would
 *   drift through 401s to PASSIVE and a seller e-mail instead of healing;
 * - the hook a store tracks (`hook.id === store.webhookId`) is kept even when
 *   PASSIVE, so the store's pointer names a hook that exists for the whole
 *   outage: rotating the secret by hand can PUT to it and deleting the store
 *   can DELETE it. Once the probe passes, the planner prunes it again and the
 *   same tick registers a fresh one. The same holds for a tracked ACTIVE hook
 *   under a retired base listed in `WEBHOOK_PRUNE_EXTRA_BASE_URLS`: the planner
 *   puts it in the prune list as a retired-base orphan and registers the store
 *   afresh, and the gate keeps it, holding that register, until the probe passes.
 * Nothing is deleted because of the probe: orphan, duplicate and untracked
 * PASSIVE hooks are pruned whatever it says, and so are the hooks of stores the
 * production-store gate keeps out of the plan (their release runs unchanged).
 * A PASSIVE hook is replaced by a prune plus a fresh register, which passes
 * through this gate and mints new credentials, rather than revived in place
 * with Trendyol's PUT .../activate. The gate covers this reconciler only:
 * connecting a store and rotating its webhook secret by hand in the API are
 * user-initiated and do not pass through it. `WEBHOOK_INGRESS_PROBE` set to
 * "false" (`isIngressProbeEnabled`) skips the probe and treats the ingress as
 * reachable, for networks where the worker cannot reach its own public URL even
 * though Trendyol can.
 */

import { prisma } from '@pazarsync/db';
import type { Store } from '@pazarsync/db';
import {
  TrendyolWebhookListShapeError,
  WEBHOOK_REGISTER_PRODUCTION_STORES_ENV,
  buildWebhookCallbackUrl,
  decryptStoreCredentials,
  getTrendyolWebhooks,
  isWebhookRegistrationAllowed,
  planWebhookReconcile,
  registerStoreWebhook,
  rotateStoreWebhookSecret,
  unregisterStoreWebhook,
  type ReconcileStore,
  type RemoteWebhook,
  type TrendyolCredentials,
  type TrendyolWebhookList,
} from '@pazarsync/marketplace';
import { syncLog } from '@pazarsync/sync-core';

import { isIngressProbeEnabled } from '../lib/env';
import { probeIngress, type IngressProbeResult } from '../lib/ingress-probe';

/** Trendyol caps a seller at this many webhook subscriptions (PASSIVE ones included). */
const TRENDYOL_WEBHOOK_CAP = 15;
/**
 * Emit an observability warning once a seller's remote subscription count
 * reaches this threshold — a couple of slots below the hard cap — so orphan
 * accumulation is visible before a register starts failing with cap-exceeded.
 */
const WEBHOOK_SELLER_CAP_WARN_AT = 13;

/**
 * Consecutive failed ingress probes at which the "unreachable" warning first
 * fires. Logging only: a single failed probe already holds back that tick's
 * registers.
 */
const INGRESS_UNREACHABLE_WARN_AFTER_FAILURES = 2;
/**
 * While the probe keeps failing, the "unreachable" warning repeats at most this
 * often per base URL, so a long outage stays visible without a warning every
 * tick. Also the staleness bound of a failure: a failed probe more than this
 * long after the previous one opens a new episode (see `probeAndRecord`).
 */
const INGRESS_UNREACHABLE_REWARN_INTERVAL_MS = 60 * 60_000;

/**
 * Our public base URL, normalized. `null` when unset or non-HTTPS — Trendyol
 * rejects non-HTTPS callbacks, and registering against a wrong/empty base would
 * create webhooks we can never receive, so the tick skips entirely in that case.
 */
function readPublicApiBaseUrl(): string | null {
  const raw = (process.env['PUBLIC_API_BASE_URL'] ?? '').replace(/\/$/, '');
  return raw.startsWith('https://') ? raw : null;
}

// Fire-once guard: this tick runs every 5 min, so warning on each skip spams
// the log. Boot's validateRequiredEnv already covers the missing case; this
// one-time warning additionally catches a present-but-non-https value.
let baseUrlSkipWarned = false;

// Fire-once guard for the same reason: a non-https entry in the
// WEBHOOK_PRUNE_EXTRA_BASE_URLS list is a config typo, not a per-tick event.
let extraPruneBaseSkipWarned = false;

// Fire-once guard, keyed by store id: a gated store whose tracked hook sits
// under a foreign base is a lasting condition, not a per-tick event, so warning
// every 5 minutes would drown the log.
const gatedForeignBaseWarned = new Set<string>();

// Fire-once guard, keyed by store id: a gated store whose release waits on a
// complete list can wait for good when the list stays malformed, so warn once
// instead of every 5 minutes. The id is removed once its fields are cleared.
const gatedReleaseDeferredWarned = new Set<string>();

// Fire-once guard, keyed by `${sellerId}::${environment}`: a malformed entry in
// a seller's list (often another integrator's subscription) is a lasting
// condition, so warning every 5 minutes would drown the log. The key is removed
// once the list comes back complete, so a recurrence warns again.
const listIncompleteWarned = new Set<string>();

// Consecutive failed ingress probes, when the last of them happened, and when
// the "unreachable" warning last fired (Date.now() ms), all keyed by base URL.
// Kept for the life of the process; a passing probe, or a tick with the probe
// switched off, clears all three.
const ingressProbeFailures = new Map<string, number>();
const ingressLastFailureAt = new Map<string, number>();
const ingressUnreachableWarnedAt = new Map<string, number>();

/** Forget the failure episode of `baseUrl`: its count, last failure and last warning. */
function clearIngressEpisode(baseUrl: string): void {
  ingressProbeFailures.delete(baseUrl);
  ingressLastFailureAt.delete(baseUrl);
  ingressUnreachableWarnedAt.delete(baseUrl);
}

/**
 * Log fields of a failed probe: why it failed, the HTTP status when there is
 * one, and the fetch error message for a network or timeout failure.
 */
function probeFailureFields(
  probe: Extract<IngressProbeResult, { ok: false }>,
): Record<string, string | number> {
  return {
    reason: probe.reason,
    ...(probe.httpStatus === undefined ? {} : { httpStatus: probe.httpStatus }),
    ...(probe.errorMessage === undefined ? {} : { errorMessage: probe.errorMessage }),
  };
}

/**
 * Probe our own ingress once and report whether it answered. Every failed probe
 * is logged with its running count. Reaching
 * `INGRESS_UNREACHABLE_WARN_AFTER_FAILURES` warns, and while the probe keeps
 * failing the warning repeats at most once per
 * `INGRESS_UNREACHABLE_REWARN_INTERVAL_MS`. The first passing probe after a
 * warning logs the recovery; a pass after fewer failures logs nothing.
 *
 * The probe is lazy, so hours can pass between two failed probes with no probe
 * in between, and nothing says the ingress stayed down meanwhile. A failure
 * more than `INGRESS_UNREACHABLE_REWARN_INTERVAL_MS` after the previous one
 * therefore opens a new episode: the count restarts at 1 instead of counting
 * the two as consecutive. The last warning time is kept, so a pass that follows
 * still logs the recovery of a warned episode; it is older than that failure
 * gap, so it never holds back the new episode's warning.
 */
async function probeAndRecord(baseUrl: string): Promise<boolean> {
  const probe = await probeIngress(baseUrl);
  if (probe.ok) {
    const wasWarned = ingressUnreachableWarnedAt.has(baseUrl);
    clearIngressEpisode(baseUrl);
    if (wasWarned) {
      syncLog.info('webhook.ingress-recovered', { syncType: 'webhook-reconcile', baseUrl });
    }
    return true;
  }

  const now = Date.now();
  const lastFailureAt = ingressLastFailureAt.get(baseUrl);
  if (lastFailureAt !== undefined && now - lastFailureAt > INGRESS_UNREACHABLE_REWARN_INTERVAL_MS) {
    ingressProbeFailures.delete(baseUrl);
  }
  const consecutiveFailures = (ingressProbeFailures.get(baseUrl) ?? 0) + 1;
  ingressProbeFailures.set(baseUrl, consecutiveFailures);
  ingressLastFailureAt.set(baseUrl, now);
  syncLog.info('webhook.ingress-probe-failed', {
    syncType: 'webhook-reconcile',
    baseUrl,
    consecutiveFailures,
    ...probeFailureFields(probe),
  });

  if (consecutiveFailures < INGRESS_UNREACHABLE_WARN_AFTER_FAILURES) return false;
  const lastWarnedAt = ingressUnreachableWarnedAt.get(baseUrl);
  if (lastWarnedAt !== undefined && now - lastWarnedAt < INGRESS_UNREACHABLE_REWARN_INTERVAL_MS) {
    return false;
  }
  ingressUnreachableWarnedAt.set(baseUrl, now);
  syncLog.warn('webhook.ingress-unreachable', {
    syncType: 'webhook-reconcile',
    baseUrl,
    consecutiveFailures,
    ...probeFailureFields(probe),
    hint: 'The worker cannot reach its own PUBLIC_API_BASE_URL (tunnel or ingress down). New webhook registrations are on hold and each store keeps its current subscription; nothing is deleted because of the probe. Set WEBHOOK_INGRESS_PROBE=false only if Trendyol can reach that URL while the worker cannot.',
  });
  return false;
}

/** Answers "is our ingress reachable?" for one tick; see `createTickIngressCheck`. */
type IngressCheck = () => Promise<boolean>;

/**
 * Build the tick's lazy ingress check, shared by every seller group. The first
 * call probes (`probeAndRecord`); later calls in the same tick reuse that
 * answer, so a tick sends at most one probe, and a tick that never calls it
 * sends none. With the probe switched off (`WEBHOOK_INGRESS_PROBE=false`, read
 * here once per tick) nothing is probed or logged, the ingress counts as
 * reachable, and the count, last failure and warning time for `baseUrl` are
 * cleared right away, whether or not any seller asks, so switching the probe
 * back on starts from zero instead of jumping straight to the warning on one
 * failure.
 */
function createTickIngressCheck(baseUrl: string): IngressCheck {
  if (!isIngressProbeEnabled()) {
    clearIngressEpisode(baseUrl);
    return () => Promise.resolve(true);
  }
  let reachable: Promise<boolean> | undefined;
  return () => {
    reachable ??= probeAndRecord(baseUrl);
    return reachable;
  };
}

/**
 * Parse `WEBHOOK_PRUNE_EXTRA_BASE_URLS` — a comma-separated list of RETIRED
 * public base URLs (old domains / rotated ngrok hosts) whose leftover Trendyol
 * subscriptions the reconciler should additionally prune. Each entry is trimmed
 * and trailing-slash-stripped; non-https entries are silently dropped (with a
 * one-time warning) since Trendyol callbacks are always https. The currently
 * active base is filtered out so a stale copy of it can never fight the live
 * claim logic. Runtime-only + optional: unset → empty list → default behaviour.
 */
function readExtraPruneBaseUrls(activeBaseUrl: string): string[] {
  const raw = process.env['WEBHOOK_PRUNE_EXTRA_BASE_URLS'];
  if (raw === undefined || raw.trim().length === 0) return [];

  const result: string[] = [];
  let sawNonHttps = false;
  for (const part of raw.split(',')) {
    const normalized = part.trim().replace(/\/$/, '');
    if (normalized.length === 0) continue;
    if (!normalized.startsWith('https://')) {
      sawNonHttps = true;
      continue;
    }
    // The active base's hooks are governed by the live claim logic, never the
    // retired-prune path — filter it out even if an operator left it in the list.
    if (normalized === activeBaseUrl) continue;
    result.push(normalized);
  }

  if (sawNonHttps && !extraPruneBaseSkipWarned) {
    extraPruneBaseSkipWarned = true;
    syncLog.warn('webhook.reconcile-extra-prune-base-skipped', {
      syncType: 'webhook-reconcile',
      reason: 'WEBHOOK_PRUNE_EXTRA_BASE_URLS contained one or more non-https entries (ignored)',
      hint: 'Every Trendyol callback base is https; fix or remove the offending entry.',
    });
  }

  return result;
}

export async function processWebhookReconcile(): Promise<void> {
  const baseUrl = readPublicApiBaseUrl();
  if (baseUrl === null) {
    if (!baseUrlSkipWarned) {
      baseUrlSkipWarned = true;
      syncLog.warn('webhook.reconcile-skipped', {
        reason: 'PUBLIC_API_BASE_URL missing or not https',
        hint: 'Set PUBLIC_API_BASE_URL to your public https URL to enable Trendyol webhooks.',
      });
    }
    return;
  }
  baseUrlSkipWarned = false;

  const extraPruneBaseUrls = readExtraPruneBaseUrls(baseUrl);
  // Raw flag, read once per tick so every seller group sees the same policy.
  const registerProductionStores = process.env[WEBHOOK_REGISTER_PRODUCTION_STORES_ENV];
  // At most one probe per tick, sent only if a seller group needs the answer
  // (see INGRESS GATE above).
  const isIngressReachable = createTickIngressCheck(baseUrl);

  const stores = await prisma.store.findMany({
    where: { platform: 'TRENDYOL', status: 'ACTIVE' },
  });

  // Group by seller AND environment — Trendyol webhooks are per-seller, and a
  // single supplierId can be connected in both PROD and SANDBOX. Mixing the two
  // into one group would reconcile a sandbox store against the production
  // remote list (and vice versa), re-creating duplicates every tick.
  const bySeller = new Map<string, Store[]>();
  for (const store of stores) {
    const key = `${store.externalAccountId}::${store.environment}`;
    const group = bySeller.get(key) ?? [];
    group.push(store);
    bySeller.set(key, group);
  }

  for (const sellerStores of bySeller.values()) {
    const first = sellerStores[0];
    if (first === undefined) continue;
    try {
      await reconcileSeller(
        sellerStores,
        baseUrl,
        extraPruneBaseUrls,
        registerProductionStores,
        isIngressReachable,
      );
    } catch (err) {
      // Isolate per-seller failures: a Trendyol error or an all-credentials-dead
      // seller must not block the others; retried next tick.
      syncLog.error('webhook.reconcile-seller-error', {
        syncType: 'webhook-reconcile',
        sellerId: first.externalAccountId,
        environment: first.environment,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

async function reconcileSeller(
  sellerStores: Store[],
  baseUrl: string,
  extraPruneBaseUrls: string[],
  registerProductionStores: string | undefined,
  isIngressReachable: IngressCheck,
): Promise<void> {
  // Deterministic order: never rely on findMany's ordering. A stable sort by id
  // makes the credential-fallback sequence and the register order reproducible.
  const stores = [...sellerStores].sort((a, b) => a.id.localeCompare(b.id));
  const first = stores[0];
  if (first === undefined) return;

  const sellerId = first.externalAccountId;
  const env = first.environment;

  // Per-seller GET with credential fallback: try each store's credentials in
  // order until one succeeds. A single store's DEAD credential (corrupt blob or
  // revoked key) must never block the whole shared-seller group from healing
  // forever. The winning credential also drives the prune calls below.
  let remoteList: TrendyolWebhookList | undefined;
  let sellerCredentials: TrendyolCredentials | undefined;
  let lastError: unknown;
  for (const store of stores) {
    let credentials: TrendyolCredentials;
    try {
      credentials = decryptStoreCredentials(store);
    } catch (err) {
      lastError = err;
      syncLog.warn('webhook.reconcile-credential-failed', {
        syncType: 'webhook-reconcile',
        sellerId,
        storeId: store.id,
        environment: env,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    try {
      remoteList = await getTrendyolWebhooks({ credentials, env });
      sellerCredentials = credentials;
      break;
    } catch (err) {
      // A list body that is not a JSON array (or not JSON at all) says nothing
      // about this store's credential: every other credential of the seller
      // would get the same answer. Stop here so the per-seller catch logs it
      // once instead of retrying (and mislabelling it as a credential failure)
      // for every store.
      if (err instanceof TrendyolWebhookListShapeError) throw err;
      lastError = err;
      syncLog.warn('webhook.reconcile-credential-failed', {
        syncType: 'webhook-reconcile',
        sellerId,
        storeId: store.id,
        environment: env,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (remoteList === undefined || sellerCredentials === undefined) {
    // Every store's credential failed → nothing to reconcile this tick. Surface
    // the last error so the per-seller catch logs it and moves to other sellers.
    throw lastError instanceof Error
      ? lastError
      : new Error(`No usable credentials for seller ${sellerId}`);
  }

  // Malformed entries were skipped from `hooks`. Planning, prune, register and
  // update still run on the well-formed hooks, so a bad entry never stops the
  // reconcile; only the gated-store release below needs a complete list.
  const remoteHooks: RemoteWebhook[] = remoteList.hooks;
  const malformedEntries = remoteList.malformedEntries;
  const listComplete = malformedEntries === 0;
  const listWarnKey = `${sellerId}::${env}`;
  if (listComplete) {
    listIncompleteWarned.delete(listWarnKey);
  } else if (!listIncompleteWarned.has(listWarnKey)) {
    listIncompleteWarned.add(listWarnKey);
    syncLog.warn('webhook.reconcile-list-incomplete', {
      syncType: 'webhook-reconcile',
      sellerId,
      environment: env,
      malformedEntries,
    });
  }

  // Cap-approach observability: warn (once we near Trendyol's 15-hook cap) so
  // orphan build-up is visible before a register starts failing cap-exceeded.
  // Skipped malformed entries are still subscriptions on Trendyol's side and
  // occupy cap slots, so they count too.
  const subscriptionCount = remoteHooks.length + malformedEntries;
  if (subscriptionCount >= WEBHOOK_SELLER_CAP_WARN_AT) {
    syncLog.warn('webhook.seller-near-cap', {
      syncType: 'webhook-reconcile',
      sellerId,
      environment: env,
      count: subscriptionCount,
      cap: TRENDYOL_WEBHOOK_CAP,
    });
  }

  const eligibleStores: Store[] = [];
  const gatedStores: Store[] = [];
  for (const store of stores) {
    const allowed = isWebhookRegistrationAllowed({
      environment: store.environment,
      registerProductionStores,
    });
    if (allowed) eligibleStores.push(store);
    else gatedStores.push(store);
  }

  // Gated stores are deliberately NOT handed to the planner: their hooks under
  // our base stay unclaimed, so the existing toPrune (orphan) path deletes them,
  // and no register/update is ever planned for them.
  const plan = planWebhookReconcile({
    stores: eligibleStores.map<ReconcileStore>((store) => ({
      id: store.id,
      webhookId: store.webhookId,
      webhookSecret: store.webhookSecret,
    })),
    remoteHooks,
    baseUrl,
    extraPruneBaseUrls,
  });

  const storeById = new Map(stores.map((store) => [store.id, store]));

  // INGRESS GATE (see the header): the probe only matters for registers and for
  // pruning a hook an eligible store tracks, so only then is it consulted. Gated
  // stores are not in `eligibleStores`, so their hooks never count as tracked
  // here and are pruned whatever the probe says.
  const trackedWebhookIds = new Set(
    eligibleStores.flatMap((store) => (store.webhookId === null ? [] : [store.webhookId])),
  );
  const trackedPrunes = plan.toPrune.filter((hook) => trackedWebhookIds.has(hook.id));
  const needsIngressAnswer = plan.toRegister.length > 0 || trackedPrunes.length > 0;
  const ingressReachable = needsIngressAnswer ? await isIngressReachable() : true;
  // Unreachable: each tracked hook stays, so its store's pointer keeps naming a
  // hook that exists, and the registers wait for a tick whose probe passes.
  // Updates are never held back.
  const keptTrackedIds = new Set(ingressReachable ? [] : trackedPrunes.map((hook) => hook.id));
  const toPrune = plan.toPrune.filter((hook) => !keptTrackedIds.has(hook.id));
  const toRegister = ingressReachable ? plan.toRegister : [];
  const withheldRegisters = plan.toRegister.length - toRegister.length;
  if (withheldRegisters + keptTrackedIds.size > 0) {
    syncLog.info('webhook.reconcile-withheld', {
      syncType: 'webhook-reconcile',
      sellerId,
      environment: env,
      withheldRegisters,
      keptTrackedHooks: keptTrackedIds.size,
    });
  }

  // PRUNE FIRST — before register/update. Trendyol caps a seller at 15 webhook
  // subscriptions (PASSIVE ones included). The reconciler's primary job is to
  // heal a seller that accumulated orphans across db resets — exactly the case
  // where the seller can sit at/near the cap. Registering first would let
  // Trendyol reject the POST (cap exceeded), throw, and skip the prune entirely,
  // a permanent deadlock. Pruning first frees the slots. planWebhookReconcile
  // only ever puts unclaimed orphan / duplicate / PASSIVE hooks in toPrune: the
  // live hook of a store handed to the planner is never pruned, while the hooks
  // of stores the production-store gate keeps out of the plan are deliberately
  // deleted. Either way, pruning before registering is safe. `toPrune` is the
  // plan's list minus the tracked hooks the ingress gate keeps this tick.
  const prunedWebhookIds = new Set<string>();
  for (const hook of toPrune) {
    try {
      await unregisterStoreWebhook({
        credentials: sellerCredentials,
        env,
        webhookId: hook.id,
      });
      prunedWebhookIds.add(hook.id);
      syncLog.info('webhook.reconcile-pruned', { webhookId: hook.id, url: hook.url });
    } catch (err) {
      // Isolate per-hook prune failures: a ghost/double-delete 404 (or any other
      // Trendyol error) on ONE orphan must never abort the seller group's
      // registers. Worst case this tick: the slot is not freed, so a subsequent
      // register may hit the 15-hook cap and fail into its own isolated catch —
      // retried next tick. Continue to the next hook regardless.
      syncLog.warn('webhook.reconcile-prune-error', {
        syncType: 'webhook-reconcile',
        sellerId,
        environment: env,
        webhookId: hook.id,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }

  await releaseGatedStores({
    gatedStores,
    remoteHooks,
    listComplete,
    prunedWebhookIds,
    attemptedPruneIds: new Set(toPrune.map((hook) => hook.id)),
    baseUrl,
    sellerId,
    env,
  });

  for (const target of toRegister) {
    const store = storeById.get(target.id);
    if (store === undefined) continue;

    let registered: { webhookId: string; encryptedSecret: string };
    try {
      registered = await registerStoreWebhook({
        storeId: store.id,
        baseUrl,
        credentials: decryptStoreCredentials(store),
        env: store.environment,
        registerProductionStores,
      });
    } catch (err) {
      // Isolate per-store register failures (dead credential decrypt, Trendyol
      // reject, or cap-exceeded because a prune above could not free a slot):
      // one store must never block the others in the shared group. No Trendyol
      // subscription was created, so nothing to adopt — retried next tick.
      syncLog.error('webhook.reconcile-store-error', {
        syncType: 'webhook-reconcile',
        sellerId,
        storeId: store.id,
        environment: env,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    try {
      await prisma.store.update({
        where: { id: store.id },
        data: {
          webhookId: registered.webhookId,
          webhookSecret: registered.encryptedSecret,
          webhookActiveAt: new Date(),
        },
      });
      syncLog.info('webhook.reconcile-registered', { storeId: store.id });
    } catch (err) {
      // Trendyol created the subscription but our DB write failed: a live
      // subscription our DB does not track (store.webhookId stays null). Next
      // tick's GET finds it under our base and toUpdate adopts it (null webhookId
      // matches by url), so it self-heals — flag orphanRisk so the window is
      // visible meanwhile.
      syncLog.error('webhook.reconcile-store-error', {
        syncType: 'webhook-reconcile',
        sellerId,
        storeId: store.id,
        environment: env,
        orphanRisk: true,
        hint: 'Trendyol subscription created but DB write failed; next tick adopts it via toUpdate.',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }

  for (const { store: target, webhookId } of plan.toUpdate) {
    const store = storeById.get(target.id);
    if (store === undefined) continue;

    let rotated: { encryptedSecret: string };
    try {
      rotated = await rotateStoreWebhookSecret({
        storeId: store.id,
        baseUrl,
        credentials: decryptStoreCredentials(store),
        env: store.environment,
        registerProductionStores,
        webhookId,
      });
    } catch (err) {
      // Same per-store isolation as the register loop: the Trendyol PUT failed,
      // so nothing was rotated — retried next tick.
      syncLog.error('webhook.reconcile-store-error', {
        syncType: 'webhook-reconcile',
        sellerId,
        storeId: store.id,
        environment: env,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
      continue;
    }

    try {
      await prisma.store.update({
        where: { id: store.id },
        data: { webhookId, webhookSecret: rotated.encryptedSecret, webhookActiveAt: new Date() },
      });
      syncLog.info('webhook.reconcile-updated', { storeId: store.id });
    } catch (err) {
      // Trendyol rotated the subscription secret but our DB write failed: the
      // remote now expects a secret our DB does not hold, so inbound webhooks
      // fail Basic Auth until we catch up. store.webhookSecret stays stale/null,
      // so next tick re-enters toUpdate and re-rotates — self-heals; flag
      // orphanRisk so the mismatch window is visible.
      syncLog.error('webhook.reconcile-store-error', {
        syncType: 'webhook-reconcile',
        sellerId,
        storeId: store.id,
        environment: env,
        orphanRisk: true,
        hint: 'Trendyol subscription secret rotated but DB write failed; next tick re-rotates via toUpdate.',
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

/**
 * Clear the webhook fields of stores the production-store gate keeps out of the
 * plan. Runs after the prune loop. The subscription a store may still hold is
 * its tracked id or, when the id was never written back, the hook at its own
 * callback URL. For each gated store:
 * - that hook is still live on Trendyol (not deleted this tick) → the fields
 *   stay, whatever its callback URL;
 * - that hook was deleted this tick → the fields are cleared;
 * - that hook is not in the list → the fields are cleared only when the list is
 *   complete (`listComplete`): a skipped malformed entry may be the very hook.
 *   Otherwise they stay and the store is warned about once.
 * Clearing is compare-and-write: it matches the webhook id and secret read at
 * the start of the tick, so a concurrent write is never overwritten.
 * `attemptedPruneIds` holds every hook the prune loop tried to delete this tick
 * (deleted or failed).
 */
async function releaseGatedStores(args: {
  gatedStores: Store[];
  remoteHooks: RemoteWebhook[];
  listComplete: boolean;
  prunedWebhookIds: Set<string>;
  attemptedPruneIds: Set<string>;
  baseUrl: string;
  sellerId: string;
  env: Store['environment'];
}): Promise<void> {
  const { remoteHooks, listComplete, prunedWebhookIds, attemptedPruneIds, baseUrl, sellerId, env } =
    args;
  for (const store of args.gatedStores) {
    // Steady state: nothing tracked, nothing to write or log.
    if (
      store.webhookId === null &&
      store.webhookSecret === null &&
      store.webhookActiveAt === null
    ) {
      continue;
    }

    const ownCallbackUrl = buildWebhookCallbackUrl(baseUrl, store.id);
    const trackedWebhookId = store.webhookId;
    // The subscription this store may still hold: its tracked id or, when the id was never written back, the hook at its own callback URL.
    const isThisStoresHook = (hook: RemoteWebhook): boolean =>
      trackedWebhookId !== null ? hook.id === trackedWebhookId : hook.url === ownCallbackUrl;
    const liveHook = remoteHooks.find(
      (hook) => isThisStoresHook(hook) && !prunedWebhookIds.has(hook.id),
    );
    if (liveHook !== undefined) {
      // The hook is still on Trendyol, so the fields stay (id, secret,
      // activeAt). Two cases:
      // (a) The prune loop tried to delete it this tick and failed (it sits
      //     under our own callback URL or under a retired base listed in
      //     WEBHOOK_PRUNE_EXTRA_BASE_URLS): the id and secret stay so a late
      //     delivery still authenticates, and the next tick retries the delete.
      // (b) It sits under a foreign base that is neither ours nor listed: the
      //     safety invariant keeps the reconciler from touching it. The pointer
      //     stays so deleting the store can still issue the DELETE; warn once.
      if (
        liveHook.url !== ownCallbackUrl &&
        !attemptedPruneIds.has(liveHook.id) &&
        !gatedForeignBaseWarned.has(store.id)
      ) {
        gatedForeignBaseWarned.add(store.id);
        syncLog.warn('webhook.reconcile-gated-foreign-base', {
          syncType: 'webhook-reconcile',
          sellerId,
          storeId: store.id,
          environment: env,
          webhookId: liveHook.id,
          url: liveHook.url,
          hint: 'This gated store still has a Trendyol subscription under a base URL other than PUBLIC_API_BASE_URL. The reconciler deletes it only when that base is listed in WEBHOOK_PRUNE_EXTRA_BASE_URLS; disconnecting the store also deletes it.',
        });
      }
      continue;
    }

    const deletedThisTick = remoteHooks.some(
      (hook) => isThisStoresHook(hook) && prunedWebhookIds.has(hook.id),
    );
    // Not seen alive. When malformed entries were skipped the list may hide the hook, so only a delete made this tick proves it is gone.
    if (!listComplete && !deletedThisTick) {
      // A list that stays malformed keeps these fields indefinitely: make that
      // visible once per store.
      if (!gatedReleaseDeferredWarned.has(store.id)) {
        gatedReleaseDeferredWarned.add(store.id);
        syncLog.warn('webhook.reconcile-gated-release-deferred', {
          syncType: 'webhook-reconcile',
          sellerId,
          storeId: store.id,
          environment: env,
          webhookId: store.webhookId,
          hint: "The Trendyol webhook list has malformed entries, so this store's webhook fields stay until a complete list shows its subscription is gone.",
        });
      }
      continue;
    }

    try {
      // Compare-and-write: clear only the values read at the start of this tick.
      // A count of 0 means the store changed or was deleted since (for example
      // the API wrote a new webhook meanwhile): leave it alone and log nothing,
      // the next tick re-evaluates it. Unlike `update`, a vanished row is not a
      // P2025 error here.
      const cleared = await prisma.store.updateMany({
        where: { id: store.id, webhookId: store.webhookId, webhookSecret: store.webhookSecret },
        data: { webhookId: null, webhookSecret: null, webhookActiveAt: null },
      });
      if (cleared.count === 0) continue;
      // A later foreign-base pointer or deferred release on this store is a new
      // condition: warn again.
      gatedForeignBaseWarned.delete(store.id);
      gatedReleaseDeferredWarned.delete(store.id);
      syncLog.info('webhook.reconcile-registration-disabled', {
        syncType: 'webhook-reconcile',
        sellerId,
        storeId: store.id,
        environment: env,
        removedWebhookId: store.webhookId,
      });
    } catch (err) {
      // Same per-store isolation as the register loop: retried next tick.
      syncLog.error('webhook.reconcile-store-error', {
        syncType: 'webhook-reconcile',
        sellerId,
        storeId: store.id,
        environment: env,
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
