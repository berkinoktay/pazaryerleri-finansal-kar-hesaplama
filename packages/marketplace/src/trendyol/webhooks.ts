// Trendyol Webhook Subscription API — pure HTTP layer.
//
// Source-of-truth: docs/integrations/trendyol/7-trendyol-marketplace-entegrasyonu/webhook/
//   - webhook-yaratma.md (POST /integration/webhook/sellers/{sellerId}/webhooks)
//   - webhook-silme.md   (DELETE /integration/webhook/sellers/{sellerId}/webhooks/{id})
//   - webhook-guncelleme.md (PUT /integration/webhook/sellers/{sellerId}/webhooks/{id})
//   - webhook-model.md   (auth + restrictions)
//
// Design: docs/plans/2026-05-20-trendyol-webhook-receiver-design.md §7.4

import type { StoreEnvironment } from '@pazarsync/db';
import { MarketplaceUnreachable } from '@pazarsync/sync-core';

import { mapTrendyolResponseToDomainError } from './errors';
import { baseUrlFor, buildAuthHeader, buildUserAgent } from './headers';
import type { TrendyolCredentials } from './types';

const PLATFORM = 'TRENDYOL';
const TIMEOUT_MS = 10_000;

/**
 * Status'ler webhook ile subscribe edilir (8 explicit value).
 *
 * Atlanan 5 status (UNSUPPLIED, AWAITING, UNPACKED, AT_COLLECTION_POINT, VERIFIED)
 * için subscribe ETMİYORUZ — payload ulaşırsa handler fallback (Order.status
 * DOKUNULMAZ + log warn). Liste design §2b status mapping ile aligned ve
 * Q4'te explicit karara bağlandı (webhook-model.md §subscribedStatuses).
 */
export const TRENDYOL_SUBSCRIBED_STATUSES = [
  'CREATED',
  'PICKING',
  'INVOICED',
  'SHIPPED',
  'DELIVERED',
  'UNDELIVERED',
  'CANCELLED',
  'RETURNED',
] as const;

export type TrendyolSubscribedStatus = (typeof TRENDYOL_SUBSCRIBED_STATUSES)[number];

export interface RegisterTrendyolWebhookOpts {
  credentials: TrendyolCredentials;
  env: StoreEnvironment;
  /** Tam HTTPS URL (örn. https://api.pazarsync.com/v1/webhooks/orders/<storeId>) */
  callbackUrl: string;
  /** Webhook receiver Basic Auth username — service tarafından random üretilir */
  username: string;
  /** Webhook receiver Basic Auth password — service tarafından random üretilir */
  password: string;
  /** Subscribe edilecek statü listesi; default TRENDYOL_SUBSCRIBED_STATUSES */
  subscribedStatuses?: ReadonlyArray<TrendyolSubscribedStatus>;
  signal?: AbortSignal;
}

export interface UnregisterTrendyolWebhookOpts {
  credentials: TrendyolCredentials;
  env: StoreEnvironment;
  /** Trendyol POST /webhooks response.id */
  webhookId: string;
  signal?: AbortSignal;
}

export interface UpdateTrendyolWebhookOpts extends RegisterTrendyolWebhookOpts {
  webhookId: string;
}

export class WebhookCallbackUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WebhookCallbackUrlError';
  }
}

/**
 * Trendyol webhook URL filtresi: `Trendyol`, `Dolap`, `Localhost` ibareleri
 * reddedilir; HTTP reddedilir (HTTPS şart). Trendyol'a istek atmadan
 * client-side check — register fail debug daha kolay.
 */
function assertValidCallbackUrl(url: string): void {
  if (!url.startsWith('https://')) {
    throw new WebhookCallbackUrlError(`Webhook callback URL must be HTTPS, got ${url}`);
  }
  const lower = url.toLowerCase();
  for (const banned of ['trendyol', 'dolap', 'localhost']) {
    if (lower.includes(banned)) {
      throw new WebhookCallbackUrlError(
        `Webhook callback URL contains banned keyword '${banned}' (Trendyol rejects). URL: ${url}`,
      );
    }
  }
}

/**
 * POST /integration/webhook/sellers/{sellerId}/webhooks
 *
 * Response: `{ id: string }` — Trendyol'un atadığı webhook subscription UUID.
 * Caller (apps/api service) bu id'yi `Store.webhookId` kolonuna yazar.
 *
 * `authenticationType: 'BASIC_AUTHENTICATION'` — design §4 kararı.
 * Tüm subscribedStatuses'lar webhook-model.md §subscribedStatuses
 * dizinindeki geçerli enum değerlerinden olmalı.
 */
export async function registerTrendyolWebhook(
  opts: RegisterTrendyolWebhookOpts,
): Promise<{ webhookId: string }> {
  assertValidCallbackUrl(opts.callbackUrl);

  const base = baseUrlFor(opts.env);
  const url = `${base}/integration/webhook/sellers/${opts.credentials.supplierId}/webhooks`;
  const body = {
    url: opts.callbackUrl,
    username: opts.username,
    password: opts.password,
    authenticationType: 'BASIC_AUTHENTICATION' as const,
    subscribedStatuses: opts.subscribedStatuses ?? TRENDYOL_SUBSCRIBED_STATUSES,
  };

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        Authorization: buildAuthHeader(opts.credentials),
        'User-Agent': buildUserAgent(opts.credentials),
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: opts.signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new MarketplaceUnreachable(PLATFORM, { httpStatus: 0 });
  }

  if (!res.ok) mapTrendyolResponseToDomainError(res, opts.env);

  // Neither error below carries the response body: callers log `err.message`.
  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (err) {
    // The SyntaxError message quotes the start of the body, so it is not carried
    // over. Anything else (an abort during the body read) is rethrown.
    if (err instanceof SyntaxError) {
      throw new Error(`Trendyol webhook register response is not valid JSON (HTTP ${res.status})`);
    }
    throw err;
  }
  const webhookId = readRegisteredWebhookId(parsed);
  if (webhookId === null) {
    throw new Error(`Trendyol webhook register response missing id field (HTTP ${res.status})`);
  }
  return { webhookId };
}

/** The non-empty string `id` of a register response body, or null when it has none. */
function readRegisteredWebhookId(body: unknown): string | null {
  if (typeof body !== 'object' || body === null || !('id' in body)) return null;
  const { id } = body;
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/**
 * DELETE /integration/webhook/sellers/{sellerId}/webhooks/{id}
 *
 * 200 OK döner. Trendyol panel'inde webhook satırı silinir.
 * Store disconnect zincirinin parçası (apps/api storeService.disconnect).
 */
export async function unregisterTrendyolWebhook(
  opts: UnregisterTrendyolWebhookOpts,
): Promise<void> {
  const base = baseUrlFor(opts.env);
  const url = `${base}/integration/webhook/sellers/${opts.credentials.supplierId}/webhooks/${opts.webhookId}`;

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'DELETE',
      headers: {
        Authorization: buildAuthHeader(opts.credentials),
        'User-Agent': buildUserAgent(opts.credentials),
        Accept: 'application/json',
      },
      signal: opts.signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new MarketplaceUnreachable(PLATFORM, { httpStatus: 0 });
  }

  if (!res.ok) mapTrendyolResponseToDomainError(res, opts.env);
}

export interface ListTrendyolWebhooksOpts {
  credentials: TrendyolCredentials;
  env: StoreEnvironment;
  signal?: AbortSignal;
}

/**
 * One subscription as Trendyol reports it. The reconciler consumes id + url +
 * status: `status` ('ACTIVE' | 'PASSIVE') is load-bearing — Trendyol
 * auto-deactivates a hook to PASSIVE after sustained delivery failures, and a
 * PASSIVE hook silently stops delivering, so the reconciler must heal it rather
 * than treat it as live. `status` is carried only when Trendyol reports it as a
 * string; malformed entries are skipped and counted in
 * `TrendyolWebhookList.malformedEntries`.
 */
export interface TrendyolWebhookEntry {
  id: string;
  url: string;
  status?: string;
}

export interface TrendyolWebhookList {
  /** Every well-formed subscription in the response. */
  hooks: TrendyolWebhookEntry[];
  /** Entries skipped because they are not objects or lack a string id or url. Non-zero means `hooks` may be missing subscriptions. */
  malformedEntries: number;
}

/**
 * Thrown when a 200 list response body is not valid JSON or its JSON is not an
 * array: nothing in such a response can be trusted. A malformed entry inside an
 * array does not throw (see `getTrendyolWebhooks`). Carries no response content:
 * the message names only what was unexpected.
 */
export class TrendyolWebhookListShapeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TrendyolWebhookListShapeError';
  }
}

/**
 * GET /integration/webhook/sellers/{sellerId}/webhooks
 *
 * Lists the seller's current webhook subscriptions. The reconciler uses this to
 * detect orphaned subscriptions (point at dead storeIds) and to avoid duplicate
 * registration.
 *
 * Response is a BARE JSON ARRAY (NOT `{ content: [...] }` like the orders/products
 * endpoints) where each entry carries id/url/username/status/subscribedStatuses;
 * `lastModifiedDate` and `subscribedStatuses` may be null (webhook-listeleme.md).
 * Each entry is projected to `{ id, url }` plus `status` when it is a string.
 *
 * A body that is not valid JSON, or whose JSON is not an array, throws
 * `TrendyolWebhookListShapeError`. Inside an array, an entry that is not an
 * object with a string `id` and a string `url` is skipped and counted in
 * `malformedEntries`, so one bad subscription (often another integrator's on
 * the same seller account) never blocks the rest. A non-zero count means
 * `hooks` may be missing a subscription: a caller must not read "absent from
 * `hooks`" as "gone from Trendyol" in that case.
 */
export async function getTrendyolWebhooks(
  opts: ListTrendyolWebhooksOpts,
): Promise<TrendyolWebhookList> {
  const base = baseUrlFor(opts.env);
  const url = `${base}/integration/webhook/sellers/${opts.credentials.supplierId}/webhooks`;

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'GET',
      headers: {
        Authorization: buildAuthHeader(opts.credentials),
        'User-Agent': buildUserAgent(opts.credentials),
        Accept: 'application/json',
      },
      signal: opts.signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new MarketplaceUnreachable(PLATFORM, { httpStatus: 0 });
  }

  if (!res.ok) mapTrendyolResponseToDomainError(res, opts.env);

  let parsed: unknown;
  try {
    parsed = await res.json();
  } catch (err) {
    // A parse failure is a shape problem, not a transport one. The SyntaxError
    // message quotes the start of the body, so neither it nor the error itself
    // is carried over. Anything else (an abort during the body read) is rethrown.
    if (err instanceof SyntaxError) {
      throw new TrendyolWebhookListShapeError('Trendyol webhook list response is not valid JSON');
    }
    throw err;
  }
  if (!Array.isArray(parsed)) {
    throw new TrendyolWebhookListShapeError('Trendyol webhook list response is not an array');
  }
  const entries: unknown[] = parsed;
  const hooks: TrendyolWebhookEntry[] = [];
  let malformedEntries = 0;
  for (const entry of entries) {
    if (
      typeof entry === 'object' &&
      entry !== null &&
      'id' in entry &&
      typeof entry.id === 'string' &&
      'url' in entry &&
      typeof entry.url === 'string'
    ) {
      const hook: TrendyolWebhookEntry = { id: entry.id, url: entry.url };
      if ('status' in entry && typeof entry.status === 'string') hook.status = entry.status;
      hooks.push(hook);
    } else {
      malformedEntries += 1;
    }
  }
  return { hooks, malformedEntries };
}

/**
 * PUT /integration/webhook/sellers/{sellerId}/webhooks/{id}
 *
 * Webhook URL veya credential güncelleme. Manual secret rotation flow için
 * (PR-C4 `POST /stores/:id/webhook/rotate-secret` endpoint'i kullanır).
 *
 * Response: 200 OK (body yok).
 */
export async function updateTrendyolWebhook(opts: UpdateTrendyolWebhookOpts): Promise<void> {
  assertValidCallbackUrl(opts.callbackUrl);

  const base = baseUrlFor(opts.env);
  const url = `${base}/integration/webhook/sellers/${opts.credentials.supplierId}/webhooks/${opts.webhookId}`;
  const body = {
    url: opts.callbackUrl,
    username: opts.username,
    password: opts.password,
    authenticationType: 'BASIC_AUTHENTICATION' as const,
    subscribedStatuses: opts.subscribedStatuses ?? TRENDYOL_SUBSCRIBED_STATUSES,
  };

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: buildAuthHeader(opts.credentials),
        'User-Agent': buildUserAgent(opts.credentials),
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: opts.signal ?? AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new MarketplaceUnreachable(PLATFORM, { httpStatus: 0 });
  }

  if (!res.ok) mapTrendyolResponseToDomainError(res, opts.env);
}
