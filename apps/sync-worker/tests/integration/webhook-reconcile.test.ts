import { prisma } from '@pazarsync/db';
import type { StoreEnvironment } from '@pazarsync/db';
import {
  decryptCredentials,
  encryptCredentials,
  syncLog,
  type LogContext,
} from '@pazarsync/sync-core';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { processWebhookReconcile } from '../../src/handlers/webhook-reconcile';
import { ensureDbReachable, truncateAll } from '../../../../apps/api/tests/helpers/db';
import { createOrganization, createStore } from '../../../../apps/api/tests/helpers/factories';

const SUPPLIER_ID = '2738';
const TRENDYOL_BASE = 'https://stage.trendyol.test';
const TRENDYOL_SANDBOX_BASE = 'https://sandbox.trendyol.test';
const PUBLIC_BASE = 'https://x.ngrok-free.dev';
const FAKE_ENCRYPTION_KEY = 'deadbeef'.repeat(8); // 64 hex chars
// Matches the handler's WEBHOOK_SELLER_CAP_WARN_AT threshold (13, cap 15).
const WEBHOOK_NEAR_CAP_COUNT = 13;

const ENV_KEYS = [
  'TRENDYOL_PROD_BASE_URL',
  'TRENDYOL_SANDBOX_BASE_URL',
  'PUBLIC_API_BASE_URL',
  'WEBHOOK_PRUNE_EXTRA_BASE_URLS',
  'WEBHOOK_INGRESS_PROBE',
  'ENCRYPTION_KEY',
] as const;
const savedEnv: Record<string, string | undefined> = {};

const urlFor = (storeId: string): string => `${PUBLIC_BASE}/v1/webhooks/orders/${storeId}`;

interface RecordedCall {
  url: string;
  method: string;
  supplierId: string | undefined;
}

interface SellerMock {
  supplierId: string;
  /** Subscriptions the GET returns for this seller. */
  remote?: Array<{ id: string; url: string; status?: string }>;
  /**
   * Raw entries the GET puts verbatim in front of `remote`. Models another
   * integrator's malformed subscription the parser skips and counts.
   */
  rawEntries?: unknown[];
  /**
   * Raw JSON body the GET returns (status 200) instead of `remote` and
   * `rawEntries`. Models a non-array list response the parser must refuse.
   */
  getBody?: unknown;
  /** When true, this seller's GET returns 500 (simulates a Trendyol outage). */
  failGet?: boolean;
  /**
   * Fail the FIRST N GET calls to this seller (500), then succeed — models the
   * credential-fallback loop trying store A's dead credential (GET fails) then
   * store B's live one (GET succeeds) for a shared seller.
   */
  failGetTimes?: number;
  /**
   * Make the DELETE for this webhookId return 500 — models a ghost/double-delete
   * prune failure that must not abort the seller group's registers.
   */
  failDeleteWebhookId?: string;
  /**
   * Runs (and is awaited) while a successful DELETE is in flight, before its
   * 200 resolves. Models a concurrent write that lands between the worker's
   * read of the store and its own write.
   */
  onDelete?: (webhookId: string) => Promise<void>;
}

/**
 * How the worker's own ingress probe (GET `${PUBLIC_API_BASE_URL}/v1/health`)
 * is answered: 'ok' gives 200 `{ status: 'ok' }`, 'not-found' gives 404,
 * 'reject' fails with a network error shaped like undici's on a refused
 * connection (`TypeError('fetch failed')` whose `cause.code` is 'ECONNREFUSED').
 * Mutable, so a test can flip it between ticks.
 */
interface IngressMock {
  probe: 'ok' | 'not-found' | 'reject';
}

/**
 * Routing fetch mock standing in for Trendyol's webhook API, keyed by the
 * supplierId embedded in `/sellers/{supplierId}/webhooks`:
 *   GET    → that seller's `getBody` if set, else its `rawEntries` followed by
 *            its `remote` list (or 500 if `failGet`)
 *   POST   → mints a new `{ id }`
 *   DELETE → 200 after awaiting `onDelete` (or 500 for `failDeleteWebhookId`)
 *   PUT    → 200
 * Records every call (url+method+supplierId) so a test can assert per-seller
 * behaviour and action ordering. The worker's ingress probe is answered from
 * `ingress` (passing by default) and recorded in `probes`, never in `calls`.
 * The mock keeps no state: a DELETE or POST does not change the `remote` list,
 * so a multi-tick test updates `remote` itself between ticks.
 */
function installTrendyolWebhookMock(
  sellers: SellerMock[],
  ingress: IngressMock = { probe: 'ok' },
): { calls: RecordedCall[]; probes: string[] } {
  const calls: RecordedCall[] = [];
  const probes: string[] = [];
  const bySupplier = new Map(sellers.map((s) => [s.supplierId, s]));
  const getCounts = new Map<string, number>();
  let registerSeq = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method === 'GET' && url.endsWith('/v1/health')) {
      probes.push(url);
      switch (ingress.probe) {
        case 'ok':
          return Promise.resolve(
            new Response(JSON.stringify({ status: 'ok' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          );
        case 'not-found':
          return Promise.resolve(new Response('tunnel not found', { status: 404 }));
        case 'reject':
          return Promise.reject(
            new TypeError('fetch failed', {
              cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
            }),
          );
        default: {
          const _exhaustive: never = ingress.probe;
          throw new Error(`Unhandled probe mode: ${String(_exhaustive)}`);
        }
      }
    }
    const supplierId = /\/sellers\/([^/]+)\/webhooks/.exec(url)?.[1];
    calls.push({ url, method, supplierId });
    const cfg = supplierId === undefined ? undefined : bySupplier.get(supplierId);
    if (method === 'GET') {
      const key = supplierId ?? '';
      const seen = getCounts.get(key) ?? 0;
      getCounts.set(key, seen + 1);
      const failFirst = seen < (cfg?.failGetTimes ?? 0);
      if (cfg?.failGet === true || failFirst)
        return Promise.resolve(new Response('upstream fail', { status: 500 }));
      const body =
        cfg?.getBody !== undefined
          ? cfg.getBody
          : [...(cfg?.rawEntries ?? []), ...(cfg?.remote ?? [])];
      return Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    if (method === 'POST') {
      registerSeq += 1;
      return Promise.resolve(
        new Response(JSON.stringify({ id: `new-wh-${registerSeq}` }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      );
    }
    if (
      method === 'DELETE' &&
      cfg?.failDeleteWebhookId !== undefined &&
      url.endsWith(`/webhooks/${cfg.failDeleteWebhookId}`)
    ) {
      return Promise.resolve(new Response('delete fail', { status: 500 }));
    }
    const onDelete = cfg?.onDelete;
    if (method === 'DELETE' && onDelete !== undefined) {
      const webhookId = /\/webhooks\/([^/]+)$/.exec(url)?.[1] ?? '';
      return onDelete(webhookId).then(() => new Response(null, { status: 200 }));
    }
    return Promise.resolve(new Response(null, { status: 200 }));
  });
  return { calls, probes };
}

async function seedTrendyolStore(
  organizationId: string,
  supplierId: string,
  over: {
    webhookId?: string | null;
    webhookSecret?: string | null;
    webhookActiveAt?: Date | null;
    environment?: StoreEnvironment;
    /**
     * Seed a credential blob that decrypts fine but is the wrong shape, so
     * `decryptStoreCredentials` throws — models a store whose credential is DEAD
     * (the reconciler must skip it, not blow up the whole shared-seller group).
     */
    corruptShape?: boolean;
  } = {},
): Promise<{ id: string }> {
  const { environment, corruptShape, ...rest } = over;
  const store = await createStore(organizationId, {
    externalAccountId: supplierId,
    ...(environment === undefined ? {} : { environment }),
  });
  return prisma.store.update({
    where: { id: store.id },
    data: {
      credentials:
        corruptShape === true
          ? encryptCredentials({ notTrendyol: true })
          : encryptCredentials({ supplierId, apiKey: 'k', apiSecret: 's' }),
      ...rest,
    },
    select: { id: true },
  });
}

describe('processWebhookReconcile', () => {
  beforeAll(async () => {
    await ensureDbReachable();
    for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  });

  beforeEach(async () => {
    await truncateAll();
    process.env['TRENDYOL_PROD_BASE_URL'] = TRENDYOL_BASE;
    process.env['TRENDYOL_SANDBOX_BASE_URL'] = TRENDYOL_SANDBOX_BASE;
    process.env['PUBLIC_API_BASE_URL'] = PUBLIC_BASE;
    // Keep a developer's shell value from leaking into the retired-prune path.
    delete process.env['WEBHOOK_PRUNE_EXTRA_BASE_URLS'];
    // Same for the ingress probe switch: unset is the default (probe on).
    delete process.env['WEBHOOK_INGRESS_PROBE'];
    process.env['ENCRYPTION_KEY'] = FAKE_ENCRYPTION_KEY;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    // Undo per-test vi.stubEnv calls (the production-store gate tests); the flag
    // falls back to the vitest.config.ts test.env base.
    vi.unstubAllEnvs();
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  it('registers a store with no webhook and prunes an orphan — pruning BEFORE registering', async () => {
    const org = await createOrganization();
    const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
      webhookId: null,
      webhookSecret: null,
    });
    const { calls } = installTrendyolWebhookMock([
      {
        supplierId: SUPPLIER_ID,
        remote: [{ id: 'orphan-wh', url: urlFor('dead-store'), status: 'ACTIVE' }],
      },
    ]);

    await processWebhookReconcile();

    const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
    expect(row.webhookId).toBe('new-wh-1');
    expect(row.webhookSecret).not.toBeNull();
    expect(row.webhookActiveAt).not.toBeNull();

    const deleteIdx = calls.findIndex(
      (c) => c.method === 'DELETE' && c.url.endsWith('/webhooks/orphan-wh'),
    );
    const postIdx = calls.findIndex((c) => c.method === 'POST');
    expect(deleteIdx).toBeGreaterThanOrEqual(0);
    expect(postIdx).toBeGreaterThanOrEqual(0);
    // Cap-safety: the orphan slot is freed before the new subscription is created.
    expect(deleteIdx).toBeLessThan(postIdx);
  });

  it('leaves a healthy store untouched (only the per-seller GET fires)', async () => {
    const org = await createOrganization();
    const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
      webhookId: 'wh-existing',
      webhookSecret: encryptCredentials({ username: 'u', password: 'p' }),
    });
    const { calls } = installTrendyolWebhookMock([
      {
        supplierId: SUPPLIER_ID,
        remote: [{ id: 'wh-existing', url: urlFor(store.id), status: 'ACTIVE' }],
      },
    ]);

    await processWebhookReconcile();

    expect(calls.every((c) => c.method === 'GET')).toBe(true);
    const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
    expect(row.webhookId).toBe('wh-existing');
  });

  it('updates (PUT) a store whose remote hook exists but local secret is null, stamping a fresh secret', async () => {
    const org = await createOrganization();
    const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
      webhookId: 'wh-existing',
      webhookSecret: null,
    });
    const { calls } = installTrendyolWebhookMock([
      {
        supplierId: SUPPLIER_ID,
        remote: [{ id: 'wh-existing', url: urlFor(store.id), status: 'ACTIVE' }],
      },
    ]);

    await processWebhookReconcile();

    expect(calls.some((c) => c.method === 'PUT' && c.url.endsWith('/webhooks/wh-existing'))).toBe(
      true,
    );
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
    const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
    expect(row.webhookId).toBe('wh-existing');
    expect(row.webhookActiveAt).not.toBeNull();
    expect(decryptCredentials(row.webhookSecret ?? '')).toMatchObject({
      username: expect.stringMatching(/^pazarsync-/),
      password: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
    });
  });

  it('heals a PASSIVE remote hook: prunes it then re-registers a fresh ACTIVE subscription', async () => {
    const org = await createOrganization();
    const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
      webhookId: 'wh-passive',
      webhookSecret: encryptCredentials({ username: 'u', password: 'p' }),
    });
    const { calls } = installTrendyolWebhookMock([
      {
        supplierId: SUPPLIER_ID,
        remote: [{ id: 'wh-passive', url: urlFor(store.id), status: 'PASSIVE' }],
      },
    ]);

    await processWebhookReconcile();

    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/webhooks/wh-passive'))).toBe(
      true,
    );
    const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
    expect(row.webhookId).toBe('new-wh-1'); // re-registered, no longer the dead PASSIVE id
  });

  it('groups stores of the same seller AND environment (two orgs, one supplier, both PRODUCTION) into a single GET + one register each', async () => {
    // Renamed from "shared seller across two orgs": the grouping key is now
    // `${externalAccountId}::${environment}`, so this still collapses to ONE
    // group only because both stores are PRODUCTION. The PROD+SANDBOX split is
    // covered by the sibling test below.
    const orgA = await createOrganization();
    const orgB = await createOrganization();
    const storeA = await seedTrendyolStore(orgA.id, SUPPLIER_ID, {
      webhookId: null,
      webhookSecret: null,
    });
    const storeB = await seedTrendyolStore(orgB.id, SUPPLIER_ID, {
      webhookId: null,
      webhookSecret: null,
    });
    const { calls } = installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote: [] }]);

    await processWebhookReconcile();

    // One GET for the shared seller, one register per store — never one GET per store.
    expect(calls.filter((c) => c.method === 'GET').length).toBe(1);
    expect(calls.filter((c) => c.method === 'POST').length).toBe(2);
    const rowA = await prisma.store.findUniqueOrThrow({ where: { id: storeA.id } });
    const rowB = await prisma.store.findUniqueOrThrow({ where: { id: storeB.id } });
    expect(rowA.webhookId).not.toBeNull();
    expect(rowB.webhookId).not.toBeNull();
    expect(rowA.webhookId).not.toBe(rowB.webhookId);
  });

  it('splits the same supplierId into separate groups per environment (PROD vs SANDBOX reconciled independently)', async () => {
    // One supplierId connected in both environments must NOT share a remote
    // list — each environment hits its own Trendyol base URL and gets its own
    // GET + register. Two orgs keep the (org, platform, supplierId) unique
    // constraint from tripping.
    const orgProd = await createOrganization();
    const orgSandbox = await createOrganization();
    const prodStore = await seedTrendyolStore(orgProd.id, SUPPLIER_ID, {
      environment: 'PRODUCTION',
      webhookId: null,
      webhookSecret: null,
    });
    const sandboxStore = await seedTrendyolStore(orgSandbox.id, SUPPLIER_ID, {
      environment: 'SANDBOX',
      webhookId: null,
      webhookSecret: null,
    });
    const { calls } = installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote: [] }]);

    await processWebhookReconcile();

    const getCalls = calls.filter((c) => c.method === 'GET');
    // Two independent groups → two GETs, one per environment's base URL.
    expect(getCalls.length).toBe(2);
    expect(getCalls.some((c) => c.url.startsWith(TRENDYOL_BASE))).toBe(true);
    expect(getCalls.some((c) => c.url.startsWith(TRENDYOL_SANDBOX_BASE))).toBe(true);
    const prodRow = await prisma.store.findUniqueOrThrow({ where: { id: prodStore.id } });
    const sandboxRow = await prisma.store.findUniqueOrThrow({ where: { id: sandboxStore.id } });
    expect(prodRow.webhookId).not.toBeNull();
    expect(sandboxRow.webhookId).not.toBeNull();
  });

  it('falls back to the next store credential when the first store fails the per-seller GET (shared seller heals)', async () => {
    // Shared seller, two stores. The first credential tried fails the GET; the
    // reconciler must retry with the second store's credential and heal the
    // group — a single dead credential can no longer block it forever.
    const orgA = await createOrganization();
    const orgB = await createOrganization();
    const storeA = await seedTrendyolStore(orgA.id, SUPPLIER_ID, {
      webhookId: null,
      webhookSecret: null,
    });
    const storeB = await seedTrendyolStore(orgB.id, SUPPLIER_ID, {
      webhookId: null,
      webhookSecret: null,
    });
    const { calls } = installTrendyolWebhookMock([
      { supplierId: SUPPLIER_ID, remote: [], failGetTimes: 1 },
    ]);
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookReconcile();

    // The first GET failed and a second was issued with the fallback credential.
    expect(calls.filter((c) => c.method === 'GET').length).toBe(2);
    expect(warnSpy).toHaveBeenCalledWith(
      'webhook.reconcile-credential-failed',
      expect.objectContaining({ sellerId: SUPPLIER_ID }),
    );
    const rowA = await prisma.store.findUniqueOrThrow({ where: { id: storeA.id } });
    const rowB = await prisma.store.findUniqueOrThrow({ where: { id: storeB.id } });
    expect(rowA.webhookId).not.toBeNull();
    expect(rowB.webhookId).not.toBeNull();
  });

  it('isolates a per-store register failure: a store with a dead credential is skipped, the other still heals', async () => {
    // Shared seller, two stores. One store's credential decrypts to the wrong
    // shape (dead), so its register throws; that must not block the other
    // store's register — the loop logs and moves on.
    const orgGood = await createOrganization();
    const orgBad = await createOrganization();
    const goodStore = await seedTrendyolStore(orgGood.id, SUPPLIER_ID, {
      webhookId: null,
      webhookSecret: null,
    });
    const badStore = await seedTrendyolStore(orgBad.id, SUPPLIER_ID, {
      webhookId: null,
      webhookSecret: null,
      corruptShape: true,
    });
    installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote: [] }]);
    const errorSpy = vi.spyOn(syncLog, 'error');

    await processWebhookReconcile();

    const goodRow = await prisma.store.findUniqueOrThrow({ where: { id: goodStore.id } });
    const badRow = await prisma.store.findUniqueOrThrow({ where: { id: badStore.id } });
    expect(goodRow.webhookId).not.toBeNull(); // healthy store still healed
    expect(badRow.webhookId).toBeNull(); // dead-credential store left untouched
    expect(errorSpy).toHaveBeenCalledWith(
      'webhook.reconcile-store-error',
      expect.objectContaining({ storeId: badStore.id }),
    );
  });

  it('warns when a seller nears the Trendyol webhook cap (>= 13 remote hooks)', async () => {
    const org = await createOrganization();
    await seedTrendyolStore(org.id, SUPPLIER_ID, { webhookId: null, webhookSecret: null });
    const remote = Array.from({ length: WEBHOOK_NEAR_CAP_COUNT }, (_, i) => ({
      id: `orphan-${i}`,
      url: urlFor(`dead-${i}`),
      status: 'ACTIVE',
    }));
    installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote }]);
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookReconcile();

    expect(warnSpy).toHaveBeenCalledWith(
      'webhook.seller-near-cap',
      expect.objectContaining({
        sellerId: SUPPLIER_ID,
        count: WEBHOOK_NEAR_CAP_COUNT,
        cap: 15,
      }),
    );
  });

  it('isolates a prune failure: a failing orphan delete does not block the subsequent register', async () => {
    // The orphan's DELETE returns 500 (ghost/double-delete). The per-hook prune
    // catch must swallow it, warn, and let the store still register.
    const org = await createOrganization();
    const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
      webhookId: null,
      webhookSecret: null,
    });
    const { calls } = installTrendyolWebhookMock([
      {
        supplierId: SUPPLIER_ID,
        remote: [{ id: 'orphan-wh', url: urlFor('dead-store'), status: 'ACTIVE' }],
        failDeleteWebhookId: 'orphan-wh',
      },
    ]);
    const warnSpy = vi.spyOn(syncLog, 'warn');

    await processWebhookReconcile();

    // The prune was attempted and failed, warned per-hook...
    expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/webhooks/orphan-wh'))).toBe(
      true,
    );
    expect(warnSpy).toHaveBeenCalledWith(
      'webhook.reconcile-prune-error',
      expect.objectContaining({ sellerId: SUPPLIER_ID, webhookId: 'orphan-wh' }),
    );
    // ...but the store still registered afterwards.
    expect(calls.some((c) => c.method === 'POST')).toBe(true);
    const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
    expect(row.webhookId).not.toBeNull();
  });

  it('issues one GET per distinct seller', async () => {
    const org = await createOrganization();
    await seedTrendyolStore(org.id, 'AAA', { webhookId: null, webhookSecret: null });
    await seedTrendyolStore(org.id, 'BBB', { webhookId: null, webhookSecret: null });
    const { calls } = installTrendyolWebhookMock([
      { supplierId: 'AAA', remote: [] },
      { supplierId: 'BBB', remote: [] },
    ]);

    await processWebhookReconcile();

    const getSuppliers = calls
      .filter((c) => c.method === 'GET')
      .map((c) => c.supplierId)
      .sort();
    expect(getSuppliers).toEqual(['AAA', 'BBB']);
  });

  it('isolates a failing seller: a Trendyol error for seller A does not block seller B', async () => {
    const org = await createOrganization();
    const storeA = await seedTrendyolStore(org.id, 'AAA', { webhookId: null, webhookSecret: null });
    const storeB = await seedTrendyolStore(org.id, 'BBB', { webhookId: null, webhookSecret: null });
    installTrendyolWebhookMock([
      { supplierId: 'AAA', failGet: true },
      { supplierId: 'BBB', remote: [] },
    ]);
    const errorSpy = vi.spyOn(syncLog, 'error');

    await expect(processWebhookReconcile()).resolves.toBeUndefined();

    const rowA = await prisma.store.findUniqueOrThrow({ where: { id: storeA.id } });
    const rowB = await prisma.store.findUniqueOrThrow({ where: { id: storeB.id } });
    expect(rowA.webhookId).toBeNull(); // A failed, untouched
    expect(rowB.webhookId).not.toBeNull(); // B still healed
    expect(errorSpy).toHaveBeenCalledWith(
      'webhook.reconcile-seller-error',
      expect.objectContaining({ sellerId: 'AAA' }),
    );
  });

  it('skips entirely (no Trendyol calls) when PUBLIC_API_BASE_URL is unset', async () => {
    process.env['PUBLIC_API_BASE_URL'] = '';
    const org = await createOrganization();
    const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
      webhookId: null,
      webhookSecret: null,
    });
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await processWebhookReconcile();

    expect(fetchSpy).not.toHaveBeenCalled();
    const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
    expect(row.webhookId).toBeNull();
  });

  describe('production-store registration gate', () => {
    // WEBHOOK_REGISTER_PRODUCTION_STORES=false: a dev/ngrok deployment must not
    // keep webhooks on real PRODUCTION stores. Stubbed per test; the outer
    // afterEach unstubs back to the vitest.config.ts test.env base ("true").
    const GATE_ENV = 'WEBHOOK_REGISTER_PRODUCTION_STORES';
    const SEEDED_ACTIVE_AT = new Date(Date.now() - 60_000);
    // A retired tunnel base, NOT under PUBLIC_BASE: the safety invariant keeps the
    // reconciler off it unless WEBHOOK_PRUNE_EXTRA_BASE_URLS lists it.
    const OLD_TUNNEL_BASE = 'https://old-tunnel.example';
    const oldTunnelUrlFor = (storeId: string): string =>
      `${OLD_TUNNEL_BASE}/v1/webhooks/orders/${storeId}`;

    it('deletes the ACTIVE hook of a gated PRODUCTION store and clears its webhook fields (no register, no rotate)', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-live',
        webhookSecret: encryptCredentials({ username: 'u', password: 'p' }),
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      const { calls } = installTrendyolWebhookMock([
        {
          supplierId: SUPPLIER_ID,
          remote: [{ id: 'wh-live', url: urlFor(store.id), status: 'ACTIVE' }],
        },
      ]);
      const infoSpy = vi.spyOn(syncLog, 'info');

      await processWebhookReconcile();

      const deletes = calls.filter((c) => c.method === 'DELETE');
      expect(deletes).toHaveLength(1);
      expect(deletes[0]?.url.endsWith('/webhooks/wh-live')).toBe(true);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBeNull();
      expect(row.webhookSecret).toBeNull();
      expect(row.webhookActiveAt).toBeNull();
      expect(infoSpy).toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.objectContaining({ storeId: store.id, removedWebhookId: 'wh-live' }),
      );
    });

    it('prunes the PASSIVE hook of a gated PRODUCTION store and never re-registers it (seller email loop regression)', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-passive',
        webhookSecret: encryptCredentials({ username: 'u', password: 'p' }),
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      const { calls } = installTrendyolWebhookMock([
        {
          supplierId: SUPPLIER_ID,
          remote: [{ id: 'wh-passive', url: urlFor(store.id), status: 'PASSIVE' }],
        },
      ]);
      const errorSpy = vi.spyOn(syncLog, 'error');

      await processWebhookReconcile();

      expect(
        calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/webhooks/wh-passive')),
      ).toBe(true);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBeNull();
      expect(row.webhookSecret).toBeNull();
      expect(row.webhookActiveAt).toBeNull();
      // The gate is a skip, not a failed register logged every tick.
      expect(errorSpy).not.toHaveBeenCalledWith('webhook.reconcile-store-error', expect.anything());
    });

    it('clears stale webhook fields of a gated PRODUCTION store whose hook is already gone remotely (no DELETE)', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-gone',
        webhookSecret: encryptCredentials({ username: 'u', password: 'p' }),
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      const { calls } = installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote: [] }]);
      const infoSpy = vi.spyOn(syncLog, 'info');

      await processWebhookReconcile();

      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBeNull();
      expect(row.webhookSecret).toBeNull();
      expect(row.webhookActiveAt).toBeNull();
      expect(infoSpy).toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.objectContaining({ storeId: store.id, removedWebhookId: 'wh-gone' }),
      );
    });

    it('keeps the webhook fields of a gated PRODUCTION store when deleting its hook fails, so the next tick retries', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const seededSecret = encryptCredentials({ username: 'u', password: 'p' });
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-live',
        webhookSecret: seededSecret,
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      const { calls } = installTrendyolWebhookMock([
        {
          supplierId: SUPPLIER_ID,
          remote: [{ id: 'wh-live', url: urlFor(store.id), status: 'ACTIVE' }],
          failDeleteWebhookId: 'wh-live',
        },
      ]);
      const warnSpy = vi.spyOn(syncLog, 'warn');
      const infoSpy = vi.spyOn(syncLog, 'info');

      await processWebhookReconcile();

      expect(warnSpy).toHaveBeenCalledWith(
        'webhook.reconcile-prune-error',
        expect.objectContaining({ sellerId: SUPPLIER_ID, webhookId: 'wh-live' }),
      );
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBe('wh-live');
      expect(row.webhookSecret).toBe(seededSecret);
      expect(row.webhookActiveAt?.getTime()).toBe(SEEDED_ACTIVE_AT.getTime());
      expect(infoSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.anything(),
      );
    });

    it('keeps the webhook fields of a gated PRODUCTION store whose hook sits under an unlisted foreign base, warning only once', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const seededSecret = encryptCredentials({ username: 'u', password: 'p' });
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-old-tunnel',
        webhookSecret: seededSecret,
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      const { calls } = installTrendyolWebhookMock([
        {
          supplierId: SUPPLIER_ID,
          remote: [{ id: 'wh-old-tunnel', url: oldTunnelUrlFor(store.id), status: 'ACTIVE' }],
        },
      ]);
      const warnSpy = vi.spyOn(syncLog, 'warn');
      const infoSpy = vi.spyOn(syncLog, 'info');

      // Two ticks: the foreign-base warning is fire-once per store.
      await processWebhookReconcile();
      await processWebhookReconcile();

      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBe('wh-old-tunnel');
      expect(row.webhookSecret).toBe(seededSecret);
      expect(row.webhookActiveAt?.getTime()).toBe(SEEDED_ACTIVE_AT.getTime());
      const foreignBaseWarns = warnSpy.mock.calls.filter(
        ([event, ctx]) =>
          event === 'webhook.reconcile-gated-foreign-base' && ctx?.storeId === store.id,
      );
      expect(foreignBaseWarns).toHaveLength(1);
      expect(warnSpy).toHaveBeenCalledWith(
        'webhook.reconcile-gated-foreign-base',
        expect.objectContaining({
          storeId: store.id,
          webhookId: 'wh-old-tunnel',
          url: oldTunnelUrlFor(store.id),
        }),
      );
      expect(infoSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.anything(),
      );
    });

    it('clears the webhook fields of a gated PRODUCTION store once its hook under a listed retired base is deleted, after a failed first delete', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      vi.stubEnv('WEBHOOK_PRUNE_EXTRA_BASE_URLS', OLD_TUNNEL_BASE);
      const org = await createOrganization();
      const seededSecret = encryptCredentials({ username: 'u', password: 'p' });
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-old-tunnel',
        webhookSecret: seededSecret,
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      // The mock reads this config on every call, so the test can lift the
      // DELETE failure between ticks.
      const seller: SellerMock = {
        supplierId: SUPPLIER_ID,
        remote: [{ id: 'wh-old-tunnel', url: oldTunnelUrlFor(store.id), status: 'ACTIVE' }],
        failDeleteWebhookId: 'wh-old-tunnel',
      };
      const { calls } = installTrendyolWebhookMock([seller]);
      const infoSpy = vi.spyOn(syncLog, 'info');
      const warnSpy = vi.spyOn(syncLog, 'warn');

      // Tick 1: the DELETE fails, so the pointer stays for the retry.
      await processWebhookReconcile();

      const afterFailedDelete = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(afterFailedDelete.webhookId).toBe('wh-old-tunnel');
      expect(afterFailedDelete.webhookSecret).toBe(seededSecret);
      expect(afterFailedDelete.webhookActiveAt?.getTime()).toBe(SEEDED_ACTIVE_AT.getTime());
      expect(infoSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.anything(),
      );
      expect(warnSpy).toHaveBeenCalledWith(
        'webhook.reconcile-prune-error',
        expect.objectContaining({ sellerId: SUPPLIER_ID, webhookId: 'wh-old-tunnel' }),
      );
      // The delete WAS attempted (listed retired base), so this is a retry case,
      // not an untouchable foreign base: no foreign-base warning.
      expect(warnSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-gated-foreign-base',
        expect.anything(),
      );

      // Tick 2: Trendyol accepts the DELETE.
      delete seller.failDeleteWebhookId;
      await processWebhookReconcile();

      const deletes = calls.filter(
        (c) => c.method === 'DELETE' && c.url.endsWith('/webhooks/wh-old-tunnel'),
      );
      expect(deletes).toHaveLength(2);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBeNull();
      expect(row.webhookSecret).toBeNull();
      expect(row.webhookActiveAt).toBeNull();
      expect(infoSpy).toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.objectContaining({ storeId: store.id, removedWebhookId: 'wh-old-tunnel' }),
      );
    });

    it('keeps the webhook fields of a gated PRODUCTION store when the Trendyol list body is not an array', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const seededSecret = encryptCredentials({ username: 'u', password: 'p' });
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-live',
        webhookSecret: seededSecret,
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      // A 200 whose body is not the bare array the list endpoint documents: the
      // reconciler must not read it as "the tracked hook is gone".
      const { calls } = installTrendyolWebhookMock([
        { supplierId: SUPPLIER_ID, getBody: { content: [] } },
      ]);
      const errorSpy = vi.spyOn(syncLog, 'error');
      const warnSpy = vi.spyOn(syncLog, 'warn');
      const infoSpy = vi.spyOn(syncLog, 'info');

      await processWebhookReconcile();

      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      // A non-array list is not a credential problem: no per-store credential
      // fallback, a single GET, and no credential-failure warning.
      expect(calls.filter((c) => c.method === 'GET')).toHaveLength(1);
      expect(warnSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-credential-failed',
        expect.anything(),
      );
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBe('wh-live');
      expect(row.webhookSecret).toBe(seededSecret);
      expect(row.webhookActiveAt?.getTime()).toBe(SEEDED_ACTIVE_AT.getTime());
      expect(errorSpy).toHaveBeenCalledWith(
        'webhook.reconcile-seller-error',
        expect.objectContaining({
          sellerId: SUPPLIER_ID,
          errorMessage: expect.stringContaining('webhook list response is not an array'),
        }),
      );
      expect(infoSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.anything(),
      );
    });

    it('does nothing beyond the per-seller GET for a gated PRODUCTION store with no hook and no webhook fields', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: null,
        webhookSecret: null,
        webhookActiveAt: null,
      });
      const before = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      const { calls } = installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote: [] }]);
      const infoSpy = vi.spyOn(syncLog, 'info');
      const errorSpy = vi.spyOn(syncLog, 'error');

      await processWebhookReconcile();

      expect(calls).toHaveLength(1);
      expect(calls[0]?.method).toBe('GET');
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.updatedAt.getTime()).toBe(before.updatedAt.getTime());
      expect(row.webhookId).toBeNull();
      expect(infoSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.anything(),
      );
      expect(errorSpy).not.toHaveBeenCalledWith('webhook.reconcile-store-error', expect.anything());
    });

    it('still registers a SANDBOX store when the production-store gate is off', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'SANDBOX',
        webhookId: null,
        webhookSecret: null,
      });
      const { calls } = installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote: [] }]);

      await processWebhookReconcile();

      expect(calls.some((c) => c.method === 'POST')).toBe(true);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBe('new-wh-1');
      expect(row.webhookSecret).not.toBeNull();
      expect(row.webhookActiveAt).not.toBeNull();
    });

    it('keeps the secret of a gated PRODUCTION store with no tracked id while deleting the hook at its own callback URL fails', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const seededSecret = encryptCredentials({ username: 'u', password: 'p' });
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: null,
        webhookSecret: seededSecret,
        webhookActiveAt: null,
      });
      const { calls } = installTrendyolWebhookMock([
        {
          supplierId: SUPPLIER_ID,
          remote: [{ id: 'wh-untracked', url: urlFor(store.id), status: 'ACTIVE' }],
          failDeleteWebhookId: 'wh-untracked',
        },
      ]);
      const warnSpy = vi.spyOn(syncLog, 'warn');
      const infoSpy = vi.spyOn(syncLog, 'info');

      await processWebhookReconcile();

      expect(
        calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/webhooks/wh-untracked')),
      ).toBe(true);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      // The hook at the store's own URL is still live, so the secret a late
      // delivery authenticates with must survive until the delete succeeds.
      expect(row.webhookId).toBeNull();
      expect(row.webhookSecret).toBe(seededSecret);
      expect(infoSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.anything(),
      );
      expect(warnSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-gated-foreign-base',
        expect.anything(),
      );
    });

    it('does not overwrite webhook fields that a concurrent write changed while the gated hook was being deleted', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-live',
        webhookSecret: encryptCredentials({ username: 'u', password: 'p' }),
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      const freshSecret = encryptCredentials({ username: 'u2', password: 'p2' });
      const freshActiveAt = new Date();
      const { calls } = installTrendyolWebhookMock([
        {
          supplierId: SUPPLIER_ID,
          remote: [{ id: 'wh-live', url: urlFor(store.id), status: 'ACTIVE' }],
          // The API writes a new webhook for the store after the worker read it.
          onDelete: async () => {
            await prisma.store.update({
              where: { id: store.id },
              data: {
                webhookId: 'wh-fresh',
                webhookSecret: freshSecret,
                webhookActiveAt: freshActiveAt,
              },
            });
          },
        },
      ]);
      const infoSpy = vi.spyOn(syncLog, 'info');
      const errorSpy = vi.spyOn(syncLog, 'error');

      await processWebhookReconcile();

      const deletes = calls.filter((c) => c.method === 'DELETE');
      expect(deletes.some((c) => c.url.endsWith('/webhooks/wh-live'))).toBe(true);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBe('wh-fresh');
      expect(row.webhookSecret).toBe(freshSecret);
      expect(row.webhookActiveAt?.getTime()).toBe(freshActiveAt.getTime());
      expect(infoSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.anything(),
      );
      expect(errorSpy).not.toHaveBeenCalledWith('webhook.reconcile-store-error', expect.anything());
    });

    it('warns about a foreign-base hook again once the cleared store gets a new foreign-base pointer', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const seededSecret = encryptCredentials({ username: 'u', password: 'p' });
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-old-tunnel',
        webhookSecret: seededSecret,
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      const seller: SellerMock = {
        supplierId: SUPPLIER_ID,
        remote: [{ id: 'wh-old-tunnel', url: oldTunnelUrlFor(store.id), status: 'ACTIVE' }],
      };
      installTrendyolWebhookMock([seller]);
      const warnSpy = vi.spyOn(syncLog, 'warn');
      const foreignBaseWarnCount = (): number =>
        warnSpy.mock.calls.filter(
          ([event, ctx]) =>
            event === 'webhook.reconcile-gated-foreign-base' && ctx?.storeId === store.id,
        ).length;

      // Tick 1: the hook sits under an unlisted foreign base, so the worker warns.
      await processWebhookReconcile();
      expect(foreignBaseWarnCount()).toBe(1);

      // Tick 2: the hook is gone from a complete list, so the fields are cleared.
      seller.remote = [];
      await processWebhookReconcile();
      const cleared = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(cleared.webhookId).toBeNull();
      expect(cleared.webhookSecret).toBeNull();
      expect(cleared.webhookActiveAt).toBeNull();

      // Tick 3: a new foreign-base pointer is a new condition and warns again.
      await prisma.store.update({
        where: { id: store.id },
        data: {
          webhookId: 'wh-old-tunnel-2',
          webhookSecret: seededSecret,
          webhookActiveAt: SEEDED_ACTIVE_AT,
        },
      });
      seller.remote = [{ id: 'wh-old-tunnel-2', url: oldTunnelUrlFor(store.id), status: 'ACTIVE' }];
      await processWebhookReconcile();
      expect(foreignBaseWarnCount()).toBe(2);
    });

    it('deletes the hook of a gated PRODUCTION store with a tracked id but no secret and clears its webhook fields', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-live',
        webhookSecret: null,
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      const { calls } = installTrendyolWebhookMock([
        {
          supplierId: SUPPLIER_ID,
          remote: [{ id: 'wh-live', url: urlFor(store.id), status: 'ACTIVE' }],
        },
      ]);
      const infoSpy = vi.spyOn(syncLog, 'info');

      await processWebhookReconcile();

      const deletes = calls.filter((c) => c.method === 'DELETE');
      expect(deletes).toHaveLength(1);
      expect(deletes[0]?.url.endsWith('/webhooks/wh-live')).toBe(true);
      // The compare-and-write matched the null secret read at the start of the tick.
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBeNull();
      expect(row.webhookSecret).toBeNull();
      expect(row.webhookActiveAt).toBeNull();
      expect(infoSpy).toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.objectContaining({ storeId: store.id, removedWebhookId: 'wh-live' }),
      );
    });

    it('clears the secret of a gated PRODUCTION store with no tracked id once a complete list has no hook at its own callback URL', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: null,
        webhookSecret: encryptCredentials({ username: 'u', password: 'p' }),
        webhookActiveAt: null,
      });
      const { calls } = installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote: [] }]);
      const infoSpy = vi.spyOn(syncLog, 'info');

      await processWebhookReconcile();

      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBeNull();
      expect(row.webhookSecret).toBeNull();
      expect(row.webhookActiveAt).toBeNull();
      expect(infoSpy).toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.objectContaining({ storeId: store.id, removedWebhookId: null }),
      );
    });

    it('clears a gated PRODUCTION store whose only webhook field is the active-at stamp once the list is complete', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: null,
        webhookSecret: null,
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      const { calls } = installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote: [] }]);
      const infoSpy = vi.spyOn(syncLog, 'info');

      await processWebhookReconcile();

      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBeNull();
      expect(row.webhookSecret).toBeNull();
      expect(row.webhookActiveAt).toBeNull();
      expect(infoSpy).toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.objectContaining({ storeId: store.id, removedWebhookId: null }),
      );
    });

    it('finishes the tick quietly when a gated PRODUCTION store is deleted while its hook is being deleted', async () => {
      vi.stubEnv(GATE_ENV, 'false');
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-live',
        webhookSecret: encryptCredentials({ username: 'u', password: 'p' }),
        webhookActiveAt: SEEDED_ACTIVE_AT,
      });
      const { calls } = installTrendyolWebhookMock([
        {
          supplierId: SUPPLIER_ID,
          remote: [{ id: 'wh-live', url: urlFor(store.id), status: 'ACTIVE' }],
          // The seller disconnects the store after the worker read it.
          onDelete: async () => {
            await prisma.store.delete({ where: { id: store.id } });
          },
        },
      ]);
      const infoSpy = vi.spyOn(syncLog, 'info');
      const errorSpy = vi.spyOn(syncLog, 'error');

      await expect(processWebhookReconcile()).resolves.toBeUndefined();

      expect(calls.some((c) => c.method === 'DELETE' && c.url.endsWith('/webhooks/wh-live'))).toBe(
        true,
      );
      expect(await prisma.store.findUnique({ where: { id: store.id } })).toBeNull();
      expect(errorSpy).not.toHaveBeenCalledWith('webhook.reconcile-store-error', expect.anything());
      expect(errorSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-seller-error',
        expect.anything(),
      );
      expect(infoSpy).not.toHaveBeenCalledWith(
        'webhook.reconcile-registration-disabled',
        expect.anything(),
      );
    });

    describe('malformed entries in the Trendyol list', () => {
      // Another integrator's subscription on the same seller account, the kind
      // whose malformed sibling must not stop our reconcile.
      const FOREIGN_INTEGRATOR_URL = 'https://integrator.example/trendyol/orders';
      const MALFORMED_ENTRY = { id: 'foreign-broken' };
      // Each test uses its own seller: the list-incomplete warning is fire-once
      // per seller for the life of the module, so a shared seller would make the
      // counts depend on test order.

      it('deletes the hook of a gated PRODUCTION store and clears its fields when the list is incomplete', async () => {
        vi.stubEnv(GATE_ENV, 'false');
        const supplierId = '3101';
        const org = await createOrganization();
        const store = await seedTrendyolStore(org.id, supplierId, {
          environment: 'PRODUCTION',
          webhookId: 'wh-live',
          webhookSecret: encryptCredentials({ username: 'u', password: 'p' }),
          webhookActiveAt: SEEDED_ACTIVE_AT,
        });
        const { calls } = installTrendyolWebhookMock([
          {
            supplierId,
            rawEntries: [MALFORMED_ENTRY],
            remote: [
              { id: 'foreign-ok', url: FOREIGN_INTEGRATOR_URL, status: 'ACTIVE' },
              { id: 'wh-live', url: urlFor(store.id), status: 'ACTIVE' },
            ],
          },
        ]);
        const warnSpy = vi.spyOn(syncLog, 'warn');
        const infoSpy = vi.spyOn(syncLog, 'info');

        await processWebhookReconcile();

        const deletes = calls.filter((c) => c.method === 'DELETE');
        expect(deletes).toHaveLength(1);
        expect(deletes[0]?.url.endsWith('/webhooks/wh-live')).toBe(true);
        expect(calls.some((c) => c.method === 'POST')).toBe(false);
        // The delete made this tick proves the hook is gone, list complete or not.
        const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
        expect(row.webhookId).toBeNull();
        expect(row.webhookSecret).toBeNull();
        expect(row.webhookActiveAt).toBeNull();
        expect(infoSpy).toHaveBeenCalledWith(
          'webhook.reconcile-registration-disabled',
          expect.objectContaining({ storeId: store.id, removedWebhookId: 'wh-live' }),
        );
        expect(warnSpy).toHaveBeenCalledWith('webhook.reconcile-list-incomplete', {
          syncType: 'webhook-reconcile',
          sellerId: supplierId,
          environment: 'PRODUCTION',
          malformedEntries: 1,
        });
      });

      it('keeps the webhook fields of a gated PRODUCTION store whose tracked hook is missing from an incomplete list', async () => {
        vi.stubEnv(GATE_ENV, 'false');
        const supplierId = '3102';
        const org = await createOrganization();
        const seededSecret = encryptCredentials({ username: 'u', password: 'p' });
        const store = await seedTrendyolStore(org.id, supplierId, {
          environment: 'PRODUCTION',
          webhookId: 'wh-maybe-hidden',
          webhookSecret: seededSecret,
          webhookActiveAt: SEEDED_ACTIVE_AT,
        });
        const { calls } = installTrendyolWebhookMock([
          {
            supplierId,
            rawEntries: [MALFORMED_ENTRY],
            remote: [{ id: 'foreign-ok', url: FOREIGN_INTEGRATOR_URL, status: 'ACTIVE' }],
          },
        ]);
        const warnSpy = vi.spyOn(syncLog, 'warn');
        const infoSpy = vi.spyOn(syncLog, 'info');
        const errorSpy = vi.spyOn(syncLog, 'error');

        await processWebhookReconcile();

        // The tick ran to the end: the list was used, not refused.
        expect(errorSpy).not.toHaveBeenCalledWith(
          'webhook.reconcile-seller-error',
          expect.anything(),
        );
        expect(warnSpy).toHaveBeenCalledWith(
          'webhook.reconcile-list-incomplete',
          expect.objectContaining({ sellerId: supplierId, malformedEntries: 1 }),
        );
        expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
        expect(calls.some((c) => c.method === 'POST')).toBe(false);
        // The skipped entry may be the tracked hook, so absence proves nothing.
        const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
        expect(row.webhookId).toBe('wh-maybe-hidden');
        expect(row.webhookSecret).toBe(seededSecret);
        expect(row.webhookActiveAt?.getTime()).toBe(SEEDED_ACTIVE_AT.getTime());
        expect(infoSpy).not.toHaveBeenCalledWith(
          'webhook.reconcile-registration-disabled',
          expect.anything(),
        );
      });

      it('still registers a PRODUCTION store with the gate open when the list is incomplete', async () => {
        vi.stubEnv(GATE_ENV, 'true');
        const supplierId = '3103';
        const org = await createOrganization();
        const store = await seedTrendyolStore(org.id, supplierId, {
          environment: 'PRODUCTION',
          webhookId: null,
          webhookSecret: null,
        });
        const { calls } = installTrendyolWebhookMock([
          {
            supplierId,
            rawEntries: [MALFORMED_ENTRY],
            remote: [{ id: 'foreign-ok', url: FOREIGN_INTEGRATOR_URL, status: 'ACTIVE' }],
          },
        ]);

        await processWebhookReconcile();

        expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
        expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
        const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
        expect(row.webhookId).toBe('new-wh-1');
        expect(row.webhookSecret).not.toBeNull();
        expect(row.webhookActiveAt).not.toBeNull();
      });

      it('warns about an incomplete list once per seller, and again after a complete list in between', async () => {
        const supplierId = '3107';
        const org = await createOrganization();
        const store = await seedTrendyolStore(org.id, supplierId, {
          environment: 'SANDBOX',
          webhookId: 'wh-ok',
          webhookSecret: encryptCredentials({ username: 'u', password: 'p' }),
          webhookActiveAt: SEEDED_ACTIVE_AT,
        });
        const seller: SellerMock = {
          supplierId,
          rawEntries: [MALFORMED_ENTRY],
          remote: [{ id: 'wh-ok', url: urlFor(store.id), status: 'ACTIVE' }],
        };
        const { calls } = installTrendyolWebhookMock([seller]);
        const warnSpy = vi.spyOn(syncLog, 'warn');
        const incompleteWarnCount = (): number =>
          warnSpy.mock.calls.filter(([event]) => event === 'webhook.reconcile-list-incomplete')
            .length;

        // Ticks 1 and 2: the same lasting condition warns once.
        await processWebhookReconcile();
        await processWebhookReconcile();
        expect(incompleteWarnCount()).toBe(1);
        expect(warnSpy).toHaveBeenCalledWith(
          'webhook.reconcile-list-incomplete',
          expect.objectContaining({ sellerId: supplierId, environment: 'SANDBOX' }),
        );

        // Tick 3: the list is complete again.
        delete seller.rawEntries;
        await processWebhookReconcile();
        expect(incompleteWarnCount()).toBe(1);

        // Tick 4: the problem is back, so the worker warns again.
        seller.rawEntries = [{ url: FOREIGN_INTEGRATOR_URL }];
        await processWebhookReconcile();
        expect(incompleteWarnCount()).toBe(2);

        // The healthy store was never touched along the way.
        expect(calls.every((c) => c.method === 'GET')).toBe(true);
      });

      it('keeps the secret of a gated PRODUCTION store with no tracked id when its callback URL is absent from an incomplete list, warning once', async () => {
        vi.stubEnv(GATE_ENV, 'false');
        const supplierId = '3108';
        const org = await createOrganization();
        const seededSecret = encryptCredentials({ username: 'u', password: 'p' });
        const store = await seedTrendyolStore(org.id, supplierId, {
          environment: 'PRODUCTION',
          webhookId: null,
          webhookSecret: seededSecret,
          webhookActiveAt: null,
        });
        const { calls } = installTrendyolWebhookMock([
          {
            supplierId,
            rawEntries: [MALFORMED_ENTRY],
            remote: [{ id: 'foreign-ok', url: FOREIGN_INTEGRATOR_URL, status: 'ACTIVE' }],
          },
        ]);
        const warnSpy = vi.spyOn(syncLog, 'warn');
        const infoSpy = vi.spyOn(syncLog, 'info');
        const deferredWarnCount = (): number =>
          warnSpy.mock.calls.filter(
            ([event, ctx]) =>
              event === 'webhook.reconcile-gated-release-deferred' && ctx?.storeId === store.id,
          ).length;

        // Two ticks: the same lasting condition warns once.
        await processWebhookReconcile();
        await processWebhookReconcile();

        expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
        expect(calls.some((c) => c.method === 'POST')).toBe(false);
        // The skipped entry may be the hook at the store's own URL.
        const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
        expect(row.webhookId).toBeNull();
        expect(row.webhookSecret).toBe(seededSecret);
        expect(infoSpy).not.toHaveBeenCalledWith(
          'webhook.reconcile-registration-disabled',
          expect.anything(),
        );
        expect(deferredWarnCount()).toBe(1);
        expect(warnSpy).toHaveBeenCalledWith('webhook.reconcile-gated-release-deferred', {
          syncType: 'webhook-reconcile',
          sellerId: supplierId,
          storeId: store.id,
          environment: 'PRODUCTION',
          webhookId: null,
          hint: expect.any(String),
        });
      });

      it('keeps the fields a concurrent write left after the gated hook was deleted while the next list is incomplete', async () => {
        vi.stubEnv(GATE_ENV, 'false');
        const supplierId = '3109';
        const org = await createOrganization();
        const store = await seedTrendyolStore(org.id, supplierId, {
          environment: 'PRODUCTION',
          webhookId: 'wh-live',
          webhookSecret: encryptCredentials({ username: 'u', password: 'p' }),
          webhookActiveAt: SEEDED_ACTIVE_AT,
        });
        const concurrentSecret = encryptCredentials({ username: 'u2', password: 'p2' });
        const seller: SellerMock = {
          supplierId,
          remote: [{ id: 'wh-live', url: urlFor(store.id), status: 'ACTIVE' }],
          // Another writer changes only the secret while the delete is in flight,
          // so the compare-and-write after it matches nothing.
          onDelete: async () => {
            await prisma.store.update({
              where: { id: store.id },
              data: { webhookSecret: concurrentSecret },
            });
          },
        };
        const { calls } = installTrendyolWebhookMock([seller]);
        const warnSpy = vi.spyOn(syncLog, 'warn');
        const infoSpy = vi.spyOn(syncLog, 'info');
        const deletes = (): RecordedCall[] => calls.filter((c) => c.method === 'DELETE');
        const deferredWarnCount = (): number =>
          warnSpy.mock.calls.filter(
            ([event, ctx]) =>
              event === 'webhook.reconcile-gated-release-deferred' && ctx?.storeId === store.id,
          ).length;

        // Tick 1: the hook is deleted, but the fields stay.
        await processWebhookReconcile();
        expect(deletes()).toHaveLength(1);
        expect(deletes()[0]?.url.endsWith('/webhooks/wh-live')).toBe(true);
        const afterFirst = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
        expect(afterFirst.webhookId).toBe('wh-live');
        expect(afterFirst.webhookSecret).toBe(concurrentSecret);
        expect(deferredWarnCount()).toBe(0);

        // Tick 2: the hook is gone, but an incomplete list cannot prove it.
        seller.remote = [];
        seller.rawEntries = [MALFORMED_ENTRY];
        await processWebhookReconcile();

        expect(deletes()).toHaveLength(1);
        const afterSecond = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
        expect(afterSecond.webhookId).toBe('wh-live');
        expect(afterSecond.webhookSecret).toBe(concurrentSecret);
        expect(afterSecond.webhookActiveAt?.getTime()).toBe(SEEDED_ACTIVE_AT.getTime());
        expect(infoSpy).not.toHaveBeenCalledWith(
          'webhook.reconcile-registration-disabled',
          expect.anything(),
        );
        expect(deferredWarnCount()).toBe(1);
        expect(warnSpy).toHaveBeenCalledWith(
          'webhook.reconcile-gated-release-deferred',
          expect.objectContaining({
            sellerId: supplierId,
            storeId: store.id,
            webhookId: 'wh-live',
          }),
        );
      });

      it('counts a malformed entry toward the seller cap warning', async () => {
        vi.stubEnv(GATE_ENV, 'false');
        const supplierId = '3110';
        const org = await createOrganization();
        await seedTrendyolStore(org.id, supplierId, {
          environment: 'PRODUCTION',
          webhookId: null,
          webhookSecret: null,
          webhookActiveAt: null,
        });
        // One short of the threshold in well-formed hooks; the malformed entry is
        // still a subscription on Trendyol's side and fills the last slot.
        const remote = Array.from({ length: WEBHOOK_NEAR_CAP_COUNT - 1 }, (_, i) => ({
          id: `foreign-${i}`,
          url: `${FOREIGN_INTEGRATOR_URL}/${i}`,
          status: 'ACTIVE',
        }));
        installTrendyolWebhookMock([{ supplierId, rawEntries: [MALFORMED_ENTRY], remote }]);
        const warnSpy = vi.spyOn(syncLog, 'warn');

        await processWebhookReconcile();

        expect(warnSpy).toHaveBeenCalledWith('webhook.seller-near-cap', {
          syncType: 'webhook-reconcile',
          sellerId: supplierId,
          environment: 'PRODUCTION',
          count: WEBHOOK_NEAR_CAP_COUNT,
          cap: 15,
        });
      });
    });
  });

  describe('ingress reachability gate', () => {
    // The worker probes GET ${PUBLIC_API_BASE_URL}/v1/health at most once per
    // tick, and only when a seller's plan registers a hook or would prune the
    // hook an eligible store tracks. While the probe fails, registers wait and
    // the tracked hooks stay; rotations still run and nothing is deleted because
    // of the probe. The failure count and the last unreachable warning are kept
    // per base URL for the life of the module, so each test stubs its OWN base:
    // the counts never depend on test order. Hook URLs are built from that base
    // too, otherwise they would not be "ours" and every negative assertion would
    // pass for the wrong reason.
    const hookUrl = (base: string, storeId: string): string =>
      `${base}/v1/webhooks/orders/${storeId}`;
    const seededActiveAt = new Date(Date.now() - 60_000);
    const MINUTE_MS = 60_000;
    const UNREACHABLE_HINT =
      'The worker cannot reach its own PUBLIC_API_BASE_URL (tunnel or ingress down). New webhook registrations are on hold and each store keeps its current subscription; nothing is deleted because of the probe. Set WEBHOOK_INGRESS_PROBE=false only if Trendyol can reach that URL while the worker cannot.';
    /** Context of every `event` call a syncLog spy recorded, in call order. */
    const contextsOf = (
      spy: { mock: { calls: Array<[string, LogContext?]> } },
      event: string,
    ): Array<LogContext | undefined> =>
      spy.mock.calls.filter(([name]) => name === event).map(([, ctx]) => ctx);
    const liveSecret = (): string => encryptCredentials({ username: 'u', password: 'p' });

    beforeEach(() => {
      // The stores below are PRODUCTION (the factory default); keep the
      // production-store gate open whatever the developer's shell exports.
      vi.stubEnv('WEBHOOK_REGISTER_PRODUCTION_STORES', 'true');
    });

    afterEach(() => {
      // Undo vi.setSystemTime (the hourly re-warn test); restoreAllMocks does not.
      vi.useRealTimers();
    });

    it('on a failed probe keeps the tracked PASSIVE hook and its store pointer, still prunes an orphan and an untracked PASSIVE hook, and registers nothing', async () => {
      const base = 'https://ingress-keep-tracked.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const passiveSecret = liveSecret();
      const passiveStore = await seedTrendyolStore(orgA.id, SUPPLIER_ID, {
        webhookId: 'wh-passive',
        webhookSecret: passiveSecret,
        webhookActiveAt: seededActiveAt,
      });
      const healthySecret = liveSecret();
      const healthyStore = await seedTrendyolStore(orgB.id, SUPPLIER_ID, {
        webhookId: 'wh-healthy',
        webhookSecret: healthySecret,
      });
      const { calls, probes } = installTrendyolWebhookMock(
        [
          {
            supplierId: SUPPLIER_ID,
            remote: [
              { id: 'wh-passive', url: hookUrl(base, passiveStore.id), status: 'PASSIVE' },
              { id: 'wh-healthy', url: hookUrl(base, healthyStore.id), status: 'ACTIVE' },
              // An older PASSIVE duplicate no store tracks.
              { id: 'wh-healthy-old', url: hookUrl(base, healthyStore.id), status: 'PASSIVE' },
              { id: 'orphan-wh', url: hookUrl(base, 'dead-store'), status: 'ACTIVE' },
            ],
          },
        ],
        { probe: 'not-found' },
      );
      const infoSpy = vi.spyOn(syncLog, 'info');
      const warnSpy = vi.spyOn(syncLog, 'warn');

      await processWebhookReconcile();

      expect(probes).toEqual([`${base}/v1/health`]);
      // The orphan and the untracked PASSIVE hook go whatever the probe says;
      // the PASSIVE hook the store tracks stays.
      const deletedIds = calls
        .filter((c) => c.method === 'DELETE')
        .map((c) => c.url.split('/').pop() ?? '');
      expect([...deletedIds].sort()).toEqual(['orphan-wh', 'wh-healthy-old']);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
      // The store's pointer keeps naming a hook that exists on Trendyol.
      const passiveRow = await prisma.store.findUniqueOrThrow({ where: { id: passiveStore.id } });
      expect(passiveRow.webhookId).toBe('wh-passive');
      expect(passiveRow.webhookSecret).toBe(passiveSecret);
      expect(passiveRow.webhookActiveAt?.getTime()).toBe(seededActiveAt.getTime());
      const healthyRow = await prisma.store.findUniqueOrThrow({ where: { id: healthyStore.id } });
      expect(healthyRow.webhookId).toBe('wh-healthy');
      expect(healthyRow.webhookSecret).toBe(healthySecret);
      // What waits is reported per seller, at info level.
      expect(contextsOf(infoSpy, 'webhook.reconcile-withheld')).toEqual([
        {
          syncType: 'webhook-reconcile',
          sellerId: SUPPLIER_ID,
          environment: 'PRODUCTION',
          withheldRegisters: 1,
          keptTrackedHooks: 1,
        },
      ]);
      expect(contextsOf(warnSpy, 'webhook.reconcile-withheld')).toEqual([]);
      // The log carries why the probe failed.
      expect(contextsOf(infoSpy, 'webhook.ingress-probe-failed')).toEqual([
        {
          syncType: 'webhook-reconcile',
          baseUrl: base,
          consecutiveFailures: 1,
          reason: 'http-status',
          httpStatus: 404,
        },
      ]);
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toEqual([]);
    });

    it('replaces the kept PASSIVE hook in the tick the probe passes again: deletes it, then registers a fresh one', async () => {
      const base = 'https://ingress-replace-kept.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        webhookId: 'wh-passive',
        webhookSecret: liveSecret(),
      });
      const ingress: IngressMock = { probe: 'reject' };
      const { calls } = installTrendyolWebhookMock(
        [
          {
            supplierId: SUPPLIER_ID,
            remote: [{ id: 'wh-passive', url: hookUrl(base, store.id), status: 'PASSIVE' }],
          },
        ],
        ingress,
      );

      // Tick 1, probe failing: the tracked PASSIVE hook is kept.
      await processWebhookReconcile();
      expect(calls.every((c) => c.method === 'GET')).toBe(true);

      // Tick 2, probe passing: prune it first, then register in the same tick.
      ingress.probe = 'ok';
      const tick2Start = calls.length;
      await processWebhookReconcile();
      const tick2 = calls.slice(tick2Start);
      const deleteIdx = tick2.findIndex(
        (c) => c.method === 'DELETE' && c.url.endsWith('/webhooks/wh-passive'),
      );
      const postIdx = tick2.findIndex((c) => c.method === 'POST');
      expect(deleteIdx).toBeGreaterThanOrEqual(0);
      expect(postIdx).toBeGreaterThan(deleteIdx);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBe('new-wh-1');
      expect(row.webhookSecret).not.toBeNull();
    });

    it('keeps a tracked ACTIVE hook under a listed retired base while the probe fails, then deletes it and registers a fresh one once the probe passes', async () => {
      const base = 'https://ingress-retired-base.example';
      const retiredBase = 'https://ingress-retired-base-old.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      vi.stubEnv('WEBHOOK_PRUNE_EXTRA_BASE_URLS', retiredBase);
      const org = await createOrganization();
      const seededSecret = liveSecret();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        webhookId: 'wh-retired',
        webhookSecret: seededSecret,
        webhookActiveAt: seededActiveAt,
      });
      const ingress: IngressMock = { probe: 'not-found' };
      // The store's only hook is ACTIVE but sits under the retired base, so the
      // planner puts it in the prune list (retired-base orphan) and registers the
      // store afresh under the active base.
      const { calls, probes } = installTrendyolWebhookMock(
        [
          {
            supplierId: SUPPLIER_ID,
            remote: [{ id: 'wh-retired', url: hookUrl(retiredBase, store.id), status: 'ACTIVE' }],
          },
        ],
        ingress,
      );
      const infoSpy = vi.spyOn(syncLog, 'info');

      // Tick 1, probe failing: the tracked hook stays and the register waits.
      await processWebhookReconcile();
      expect(probes).toHaveLength(1);
      expect(calls.every((c) => c.method === 'GET')).toBe(true);
      const keptRow = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(keptRow.webhookId).toBe('wh-retired');
      expect(keptRow.webhookSecret).toBe(seededSecret);
      expect(keptRow.webhookActiveAt?.getTime()).toBe(seededActiveAt.getTime());
      expect(contextsOf(infoSpy, 'webhook.reconcile-withheld')).toEqual([
        {
          syncType: 'webhook-reconcile',
          sellerId: SUPPLIER_ID,
          environment: 'PRODUCTION',
          withheldRegisters: 1,
          keptTrackedHooks: 1,
        },
      ]);

      // Tick 2, probe passing: the retired-base hook is deleted first, then a
      // fresh hook is registered under the active base in the same tick.
      ingress.probe = 'ok';
      const tick2Start = calls.length;
      await processWebhookReconcile();
      const tick2 = calls.slice(tick2Start);
      const deleteIdx = tick2.findIndex(
        (c) => c.method === 'DELETE' && c.url.endsWith('/webhooks/wh-retired'),
      );
      const postIdx = tick2.findIndex((c) => c.method === 'POST');
      expect(deleteIdx).toBeGreaterThanOrEqual(0);
      expect(postIdx).toBeGreaterThan(deleteIdx);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBe('new-wh-1');
      expect(row.webhookSecret).not.toBeNull();
      expect(row.webhookSecret).not.toBe(seededSecret);
    });

    it('never defers a rotation: on a failed probe the secretless live hook is still re-credentialed while the register waits', async () => {
      const base = 'https://ingress-rotate-anyway.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const secretlessStore = await seedTrendyolStore(orgA.id, SUPPLIER_ID, {
        webhookId: 'wh-secretless',
        webhookSecret: null,
      });
      // Needs a register, so this seller's tick does send the probe.
      const hooklessStore = await seedTrendyolStore(orgB.id, SUPPLIER_ID, {
        webhookId: null,
        webhookSecret: null,
      });
      const { calls, probes } = installTrendyolWebhookMock(
        [
          {
            supplierId: SUPPLIER_ID,
            remote: [
              { id: 'wh-secretless', url: hookUrl(base, secretlessStore.id), status: 'ACTIVE' },
            ],
          },
        ],
        { probe: 'not-found' },
      );
      const infoSpy = vi.spyOn(syncLog, 'info');

      await processWebhookReconcile();

      expect(probes).toHaveLength(1);
      expect(
        calls.filter((c) => c.method === 'PUT').map((c) => c.url.split('/').pop() ?? ''),
      ).toEqual(['wh-secretless']);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
      const secretlessRow = await prisma.store.findUniqueOrThrow({
        where: { id: secretlessStore.id },
      });
      expect(secretlessRow.webhookId).toBe('wh-secretless');
      expect(decryptCredentials(secretlessRow.webhookSecret ?? '')).toMatchObject({
        username: expect.stringMatching(/^pazarsync-/),
      });
      const hooklessRow = await prisma.store.findUniqueOrThrow({ where: { id: hooklessStore.id } });
      expect(hooklessRow.webhookId).toBeNull();
      expect(contextsOf(infoSpy, 'webhook.reconcile-withheld')).toEqual([
        {
          syncType: 'webhook-reconcile',
          sellerId: SUPPLIER_ID,
          environment: 'PRODUCTION',
          withheldRegisters: 1,
          keptTrackedHooks: 0,
        },
      ]);
    });

    it('deletes the hook of a gated PRODUCTION store and clears its fields even while the probe fails', async () => {
      vi.stubEnv('WEBHOOK_REGISTER_PRODUCTION_STORES', 'false');
      const base = 'https://ingress-gated-delete.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const sandboxSupplierId = '5555';
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const gatedStore = await seedTrendyolStore(orgA.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-gated',
        webhookSecret: liveSecret(),
        webhookActiveAt: seededActiveAt,
      });
      // A SANDBOX store (never gated) that needs a register, so the tick does
      // send the probe and it fails.
      await seedTrendyolStore(orgB.id, sandboxSupplierId, {
        environment: 'SANDBOX',
        webhookId: null,
        webhookSecret: null,
      });
      const { calls, probes } = installTrendyolWebhookMock(
        [
          {
            supplierId: SUPPLIER_ID,
            remote: [{ id: 'wh-gated', url: hookUrl(base, gatedStore.id), status: 'ACTIVE' }],
          },
          { supplierId: sandboxSupplierId, remote: [] },
        ],
        { probe: 'not-found' },
      );

      await processWebhookReconcile();

      expect(probes).toHaveLength(1);
      expect(
        calls.filter((c) => c.method === 'DELETE').map((c) => c.url.split('/').pop() ?? ''),
      ).toEqual(['wh-gated']);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      expect(calls.some((c) => c.method === 'PUT')).toBe(false);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: gatedStore.id } });
      expect(row.webhookId).toBeNull();
      expect(row.webhookSecret).toBeNull();
      expect(row.webhookActiveAt).toBeNull();
    });

    it('over three consecutive failed probes within the hour warns unreachable only once, withholds on every tick and never deletes the live hook', async () => {
      const base = 'https://ingress-unreachable.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const seededSecret = liveSecret();
      const liveStore = await seedTrendyolStore(orgA.id, SUPPLIER_ID, {
        webhookId: 'wh-live',
        webhookSecret: seededSecret,
        webhookActiveAt: seededActiveAt,
      });
      await seedTrendyolStore(orgB.id, SUPPLIER_ID, { webhookId: null, webhookSecret: null });
      const { calls, probes } = installTrendyolWebhookMock(
        [
          {
            supplierId: SUPPLIER_ID,
            remote: [{ id: 'wh-live', url: hookUrl(base, liveStore.id), status: 'ACTIVE' }],
          },
        ],
        { probe: 'not-found' },
      );
      const infoSpy = vi.spyOn(syncLog, 'info');
      const warnSpy = vi.spyOn(syncLog, 'warn');

      await processWebhookReconcile();
      await processWebhookReconcile();
      await processWebhookReconcile();

      expect(probes).toHaveLength(3);
      // The probe never deletes, and nothing is registered or rotated.
      expect(calls.every((c) => c.method === 'GET')).toBe(true);
      // Every failed probe is logged with its running count ...
      expect(
        contextsOf(infoSpy, 'webhook.ingress-probe-failed').map((ctx) => ctx?.consecutiveFailures),
      ).toEqual([1, 2, 3]);
      // ... while the lasting condition is warned about once, at the threshold.
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toEqual([
        {
          syncType: 'webhook-reconcile',
          baseUrl: base,
          consecutiveFailures: 2,
          reason: 'http-status',
          httpStatus: 404,
          hint: UNREACHABLE_HINT,
        },
      ]);
      // The withheld register is reported on every tick, not once, at info level.
      expect(
        contextsOf(infoSpy, 'webhook.reconcile-withheld').map((ctx) => ctx?.withheldRegisters),
      ).toEqual([1, 1, 1]);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: liveStore.id } });
      expect(row.webhookId).toBe('wh-live');
      expect(row.webhookSecret).toBe(seededSecret);
      expect(row.webhookActiveAt?.getTime()).toBe(seededActiveAt.getTime());
    });

    it('repeats the unreachable warning at most once an hour while the probe keeps failing', async () => {
      const base = 'https://ingress-hourly-rewarn.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const org = await createOrganization();
      // Needs a register on every tick, so every tick sends the probe.
      await seedTrendyolStore(org.id, SUPPLIER_ID, { webhookId: null, webhookSecret: null });
      const { probes } = installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote: [] }], {
        probe: 'reject',
      });
      const warnSpy = vi.spyOn(syncLog, 'warn');
      // Freeze the clock (Date only; no timers are faked, so the pg pool is
      // unaffected). The afterEach restores the real clock.
      const warnedAt = Date.now();
      vi.setSystemTime(warnedAt);

      // Ticks 1 and 2: the second consecutive failure warns.
      await processWebhookReconcile();
      await processWebhookReconcile();
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toEqual([
        {
          syncType: 'webhook-reconcile',
          baseUrl: base,
          consecutiveFailures: 2,
          reason: 'network',
          errorMessage: 'fetch failed (ECONNREFUSED)',
          hint: UNREACHABLE_HINT,
        },
      ]);

      // 30 minutes after the warning: still failing, no repeat.
      vi.setSystemTime(warnedAt + 30 * MINUTE_MS);
      await processWebhookReconcile();
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toHaveLength(1);

      // 61 minutes after the warning: still failing, warned again.
      vi.setSystemTime(warnedAt + 61 * MINUTE_MS);
      await processWebhookReconcile();
      expect(probes).toHaveLength(4);
      expect(
        contextsOf(warnSpy, 'webhook.ingress-unreachable').map((ctx) => ctx?.consecutiveFailures),
      ).toEqual([2, 4]);
    });

    it('restarts the failure count at 1 and warns nothing when the previous failed probe is more than an hour old', async () => {
      const base = 'https://ingress-stale-count.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const org = await createOrganization();
      // Needs a register on every tick, so every tick sends the probe.
      await seedTrendyolStore(org.id, SUPPLIER_ID, { webhookId: null, webhookSecret: null });
      const { probes } = installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote: [] }], {
        probe: 'not-found',
      });
      const infoSpy = vi.spyOn(syncLog, 'info');
      const warnSpy = vi.spyOn(syncLog, 'warn');
      // Date only, no faked timers (see the hourly re-warn test above).
      const firstFailureAt = Date.now();
      vi.setSystemTime(firstFailureAt);

      // Tick 1: the first failure.
      await processWebhookReconcile();
      // Tick 2, 61 minutes later with no probe in between (the probe is lazy):
      // the earlier failure is stale, so this one opens a new episode.
      vi.setSystemTime(firstFailureAt + 61 * MINUTE_MS);
      await processWebhookReconcile();

      expect(probes).toHaveLength(2);
      expect(
        contextsOf(infoSpy, 'webhook.ingress-probe-failed').map((ctx) => ctx?.consecutiveFailures),
      ).toEqual([1, 1]);
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toEqual([]);

      // Tick 3, one minute later: the next failure of the new episode is
      // consecutive and reaches the warning as usual.
      vi.setSystemTime(firstFailureAt + 62 * MINUTE_MS);
      await processWebhookReconcile();
      expect(
        contextsOf(infoSpy, 'webhook.ingress-probe-failed').map((ctx) => ctx?.consecutiveFailures),
      ).toEqual([1, 1, 2]);
      expect(
        contextsOf(warnSpy, 'webhook.ingress-unreachable').map((ctx) => ctx?.consecutiveFailures),
      ).toEqual([2]);
    });

    it('still logs the recovery of a warned episode when a stale failure opened a new episode before the pass', async () => {
      const base = 'https://ingress-stale-recovery.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const org = await createOrganization();
      // Needs a register on every tick, so every tick sends the probe.
      await seedTrendyolStore(org.id, SUPPLIER_ID, { webhookId: null, webhookSecret: null });
      const ingress: IngressMock = { probe: 'reject' };
      const { probes } = installTrendyolWebhookMock(
        [{ supplierId: SUPPLIER_ID, remote: [] }],
        ingress,
      );
      const infoSpy = vi.spyOn(syncLog, 'info');
      const warnSpy = vi.spyOn(syncLog, 'warn');
      // Date only, no faked timers (see the hourly re-warn test above).
      const firstFailureAt = Date.now();
      vi.setSystemTime(firstFailureAt);

      // Ticks 1 and 2: the second consecutive failure warns.
      await processWebhookReconcile();
      await processWebhookReconcile();
      // Tick 3, 61 minutes later: still failing, but the previous failure is
      // stale, so the count restarts at 1 and nothing new is warned.
      vi.setSystemTime(firstFailureAt + 61 * MINUTE_MS);
      await processWebhookReconcile();
      // Tick 4: the probe passes. The earlier warning was never followed by a
      // recovery, so this pass logs it.
      ingress.probe = 'ok';
      vi.setSystemTime(firstFailureAt + 62 * MINUTE_MS);
      await processWebhookReconcile();

      expect(probes).toHaveLength(4);
      expect(
        contextsOf(infoSpy, 'webhook.ingress-probe-failed').map((ctx) => ctx?.consecutiveFailures),
      ).toEqual([1, 2, 1]);
      expect(
        contextsOf(warnSpy, 'webhook.ingress-unreachable').map((ctx) => ctx?.consecutiveFailures),
      ).toEqual([2]);
      expect(contextsOf(infoSpy, 'webhook.ingress-recovered')).toEqual([
        { syncType: 'webhook-reconcile', baseUrl: base },
      ]);
    });

    it('warns again when a new episode opened by a stale failure reaches the threshold, the earlier warning being over an hour old', async () => {
      const base = 'https://ingress-stale-rewarn.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const org = await createOrganization();
      // Needs a register on every tick, so every tick sends the probe.
      await seedTrendyolStore(org.id, SUPPLIER_ID, { webhookId: null, webhookSecret: null });
      const { probes } = installTrendyolWebhookMock([{ supplierId: SUPPLIER_ID, remote: [] }], {
        probe: 'reject',
      });
      const infoSpy = vi.spyOn(syncLog, 'info');
      const warnSpy = vi.spyOn(syncLog, 'warn');
      // Date only, no faked timers (see the hourly re-warn test above).
      const firstFailureAt = Date.now();
      vi.setSystemTime(firstFailureAt);

      // Ticks 1 and 2: the second consecutive failure warns.
      await processWebhookReconcile();
      await processWebhookReconcile();
      // Tick 3, 61 minutes later: the previous failure is stale, so the count
      // restarts at 1 and nothing is warned.
      vi.setSystemTime(firstFailureAt + 61 * MINUTE_MS);
      await processWebhookReconcile();
      // Tick 4, one minute later: the new episode reaches the threshold. The
      // earlier warning is 62 minutes old, so it does not hold this one back.
      vi.setSystemTime(firstFailureAt + 62 * MINUTE_MS);
      await processWebhookReconcile();

      expect(probes).toHaveLength(4);
      expect(
        contextsOf(infoSpy, 'webhook.ingress-probe-failed').map((ctx) => ctx?.consecutiveFailures),
      ).toEqual([1, 2, 1, 2]);
      expect(
        contextsOf(warnSpy, 'webhook.ingress-unreachable').map((ctx) => ctx?.consecutiveFailures),
      ).toEqual([2, 2]);
    });

    it('logs no recovery when the probe passes after fewer failures than the warning needs', async () => {
      const base = 'https://ingress-no-recovery-log.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        webhookId: null,
        webhookSecret: null,
      });
      const ingress: IngressMock = { probe: 'reject' };
      const { calls, probes } = installTrendyolWebhookMock(
        [{ supplierId: SUPPLIER_ID, remote: [] }],
        ingress,
      );
      const infoSpy = vi.spyOn(syncLog, 'info');
      const warnSpy = vi.spyOn(syncLog, 'warn');

      // Tick 1: one failure, below the warning threshold.
      await processWebhookReconcile();
      // Tick 2: the probe passes and the register goes through.
      ingress.probe = 'ok';
      await processWebhookReconcile();

      expect(probes).toHaveLength(2);
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBe('new-wh-1');
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toEqual([]);
      expect(contextsOf(infoSpy, 'webhook.ingress-recovered')).toEqual([]);
    });

    it('with WEBHOOK_INGRESS_PROBE="false" never probes, registers and clears the failure count and warning', async () => {
      const base = 'https://ingress-probe-off.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const hookedStore = await seedTrendyolStore(orgA.id, SUPPLIER_ID, {
        webhookId: 'wh-live',
        webhookSecret: liveSecret(),
      });
      const hooklessStore = await seedTrendyolStore(orgB.id, SUPPLIER_ID, {
        webhookId: null,
        webhookSecret: null,
      });
      const liveHook = { id: 'wh-live', url: hookUrl(base, hookedStore.id), status: 'ACTIVE' };
      const seller: SellerMock = { supplierId: SUPPLIER_ID, remote: [liveHook] };
      // The probe fails whenever it is sent.
      const { calls, probes } = installTrendyolWebhookMock([seller], { probe: 'reject' });
      const infoSpy = vi.spyOn(syncLog, 'info');
      const warnSpy = vi.spyOn(syncLog, 'warn');

      // Ticks 1 and 2, probe on: two failures reach the unreachable warning and
      // the register is withheld.
      await processWebhookReconcile();
      await processWebhookReconcile();
      expect(probes).toHaveLength(2);
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toHaveLength(1);

      // Tick 3, probe off: no probe is sent and the hookless store registers.
      vi.stubEnv('WEBHOOK_INGRESS_PROBE', 'false');
      const tick3InfoStart = infoSpy.mock.calls.length;
      await processWebhookReconcile();
      expect(probes).toHaveLength(2);
      expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1);
      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
      expect(
        infoSpy.mock.calls
          .slice(tick3InfoStart)
          .some(([event]) => event === 'webhook.reconcile-withheld'),
      ).toBe(false);
      const hooklessRow = await prisma.store.findUniqueOrThrow({
        where: { id: hooklessStore.id },
      });
      expect(hooklessRow.webhookId).toBe('new-wh-1');

      // Tick 4, probe back on and failing: the count was cleared while the probe
      // was off, so this failure is the first again and nothing is warned. A new
      // store that needs a register makes the tick send the probe at all.
      vi.stubEnv('WEBHOOK_INGRESS_PROBE', undefined);
      seller.remote = [
        liveHook,
        { id: 'new-wh-1', url: hookUrl(base, hooklessStore.id), status: 'ACTIVE' },
      ];
      const orgC = await createOrganization();
      await seedTrendyolStore(orgC.id, SUPPLIER_ID, { webhookId: null, webhookSecret: null });
      await processWebhookReconcile();
      expect(probes).toHaveLength(3);
      expect(
        contextsOf(infoSpy, 'webhook.ingress-probe-failed').map((ctx) => ctx?.consecutiveFailures),
      ).toEqual([1, 2, 1]);
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toHaveLength(1);

      // Tick 5, failing again: the warning was cleared too, so reaching the
      // threshold again warns again.
      await processWebhookReconcile();
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toHaveLength(2);
      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
      const hookedRow = await prisma.store.findUniqueOrThrow({ where: { id: hookedStore.id } });
      expect(hookedRow.webhookId).toBe('wh-live');
    });

    it('probes once per tick, however many seller groups need a register', async () => {
      const base = 'https://ingress-one-probe.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const otherSupplierId = '9999';
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      await seedTrendyolStore(orgA.id, SUPPLIER_ID, { webhookId: null, webhookSecret: null });
      await seedTrendyolStore(orgB.id, otherSupplierId, { webhookId: null, webhookSecret: null });
      const { calls, probes } = installTrendyolWebhookMock(
        [
          { supplierId: SUPPLIER_ID, remote: [] },
          { supplierId: otherSupplierId, remote: [] },
        ],
        { probe: 'reject' },
      );
      const infoSpy = vi.spyOn(syncLog, 'info');

      await processWebhookReconcile();

      // One probe, and its failed answer is reused by the second seller.
      expect(probes).toEqual([`${base}/v1/health`]);
      expect(contextsOf(infoSpy, 'webhook.ingress-probe-failed')).toHaveLength(1);
      // Both seller groups were reconciled in that tick, and both registers wait.
      const listedSellers = calls.filter((c) => c.method === 'GET').map((c) => c.supplierId);
      expect([...listedSellers].sort()).toEqual([SUPPLIER_ID, otherSupplierId].sort());
      expect(calls.some((c) => c.method === 'POST')).toBe(false);
      expect(
        contextsOf(infoSpy, 'webhook.reconcile-withheld')
          .map((ctx) => ctx?.sellerId)
          .sort(),
      ).toEqual([SUPPLIER_ID, otherSupplierId].sort());
    });

    it('sends no probe for a seller whose only stores are gated, even with a failing ingress', async () => {
      vi.stubEnv('WEBHOOK_REGISTER_PRODUCTION_STORES', 'false');
      const base = 'https://ingress-gated-no-probe.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const org = await createOrganization();
      const store = await seedTrendyolStore(org.id, SUPPLIER_ID, {
        environment: 'PRODUCTION',
        webhookId: 'wh-gated',
        webhookSecret: liveSecret(),
        webhookActiveAt: seededActiveAt,
      });
      const { calls, probes } = installTrendyolWebhookMock(
        [
          {
            supplierId: SUPPLIER_ID,
            remote: [{ id: 'wh-gated', url: hookUrl(base, store.id), status: 'ACTIVE' }],
          },
        ],
        { probe: 'not-found' },
      );
      const infoSpy = vi.spyOn(syncLog, 'info');

      await processWebhookReconcile();

      expect(probes).toEqual([]);
      expect(contextsOf(infoSpy, 'webhook.ingress-probe-failed')).toEqual([]);
      // The gated hook goes as usual.
      expect(
        calls.filter((c) => c.method === 'DELETE').map((c) => c.url.split('/').pop() ?? ''),
      ).toEqual(['wh-gated']);
      const row = await prisma.store.findUniqueOrThrow({ where: { id: store.id } });
      expect(row.webhookId).toBeNull();
    });

    it('sends no probe and logs nothing in the steady state, when every store is healthy', async () => {
      const base = 'https://ingress-nothing-withheld.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const storeA = await seedTrendyolStore(orgA.id, SUPPLIER_ID, {
        webhookId: 'wh-a',
        webhookSecret: liveSecret(),
      });
      const storeB = await seedTrendyolStore(orgB.id, SUPPLIER_ID, {
        webhookId: 'wh-b',
        webhookSecret: liveSecret(),
      });
      const { calls, probes } = installTrendyolWebhookMock(
        [
          {
            supplierId: SUPPLIER_ID,
            remote: [
              { id: 'wh-a', url: hookUrl(base, storeA.id), status: 'ACTIVE' },
              { id: 'wh-b', url: hookUrl(base, storeB.id), status: 'ACTIVE' },
            ],
          },
        ],
        { probe: 'not-found' },
      );
      const infoSpy = vi.spyOn(syncLog, 'info');
      const warnSpy = vi.spyOn(syncLog, 'warn');

      await processWebhookReconcile();

      // Nothing to register and no tracked hook to prune: the probe is not sent.
      expect(probes).toEqual([]);
      expect(calls.every((c) => c.method === 'GET')).toBe(true);
      expect(contextsOf(infoSpy, 'webhook.ingress-probe-failed')).toEqual([]);
      expect(contextsOf(infoSpy, 'webhook.reconcile-withheld')).toEqual([]);
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toEqual([]);
    });

    it('registers the withheld hook once the probe passes again, logs the recovery and counts failures afresh', async () => {
      const base = 'https://ingress-recovery.example';
      vi.stubEnv('PUBLIC_API_BASE_URL', base);
      const orgA = await createOrganization();
      const orgB = await createOrganization();
      const liveStore = await seedTrendyolStore(orgA.id, SUPPLIER_ID, {
        webhookId: 'wh-live',
        webhookSecret: liveSecret(),
      });
      const hooklessStore = await seedTrendyolStore(orgB.id, SUPPLIER_ID, {
        webhookId: null,
        webhookSecret: null,
      });
      const liveHook = { id: 'wh-live', url: hookUrl(base, liveStore.id), status: 'ACTIVE' };
      const seller: SellerMock = { supplierId: SUPPLIER_ID, remote: [liveHook] };
      const ingress: IngressMock = { probe: 'reject' };
      const { calls } = installTrendyolWebhookMock([seller], ingress);
      const infoSpy = vi.spyOn(syncLog, 'info');
      const warnSpy = vi.spyOn(syncLog, 'warn');

      // Ticks 1 and 2: the ingress goes unreachable and the register is withheld.
      await processWebhookReconcile();
      await processWebhookReconcile();
      expect(calls.every((c) => c.method === 'GET')).toBe(true);
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toHaveLength(1);
      expect(contextsOf(infoSpy, 'webhook.reconcile-withheld')).toHaveLength(2);
      // A failed fetch is a network failure, with no HTTP status; the log carries
      // the error message and its cause code.
      expect(contextsOf(infoSpy, 'webhook.ingress-probe-failed')).toEqual([
        {
          syncType: 'webhook-reconcile',
          baseUrl: base,
          consecutiveFailures: 1,
          reason: 'network',
          errorMessage: 'fetch failed (ECONNREFUSED)',
        },
        {
          syncType: 'webhook-reconcile',
          baseUrl: base,
          consecutiveFailures: 2,
          reason: 'network',
          errorMessage: 'fetch failed (ECONNREFUSED)',
        },
      ]);
      expect(contextsOf(infoSpy, 'webhook.ingress-recovered')).toEqual([]);

      // Tick 3: the tunnel is back, so the withheld register goes through.
      ingress.probe = 'ok';
      const tick3Start = calls.length;
      await processWebhookReconcile();
      const tick3 = calls.slice(tick3Start);
      expect(tick3.filter((c) => c.method === 'POST')).toHaveLength(1);
      expect(tick3.some((c) => c.method === 'DELETE' || c.method === 'PUT')).toBe(false);
      const hooklessRow = await prisma.store.findUniqueOrThrow({
        where: { id: hooklessStore.id },
      });
      expect(hooklessRow.webhookId).toBe('new-wh-1');
      expect(hooklessRow.webhookSecret).not.toBeNull();
      expect(hooklessRow.webhookActiveAt).not.toBeNull();
      expect(contextsOf(infoSpy, 'webhook.ingress-recovered')).toEqual([
        { syncType: 'webhook-reconcile', baseUrl: base },
      ]);
      expect(contextsOf(infoSpy, 'webhook.reconcile-withheld')).toHaveLength(2);

      // Tick 4: the passing probe reset the count, so one new failure is the
      // first again: no second unreachable warning, and the live hooks stay. A
      // new store that needs a register makes the tick send the probe at all.
      seller.remote = [
        liveHook,
        { id: 'new-wh-1', url: hookUrl(base, hooklessStore.id), status: 'ACTIVE' },
      ];
      const orgC = await createOrganization();
      await seedTrendyolStore(orgC.id, SUPPLIER_ID, { webhookId: null, webhookSecret: null });
      ingress.probe = 'not-found';
      await processWebhookReconcile();
      expect(
        contextsOf(infoSpy, 'webhook.ingress-probe-failed').map((ctx) => ctx?.consecutiveFailures),
      ).toEqual([1, 2, 1]);
      expect(contextsOf(warnSpy, 'webhook.ingress-unreachable')).toHaveLength(1);
      expect(contextsOf(infoSpy, 'webhook.ingress-recovered')).toHaveLength(1);
      expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
      const liveRow = await prisma.store.findUniqueOrThrow({ where: { id: liveStore.id } });
      expect(liveRow.webhookId).toBe('wh-live');
    });
  });
});
