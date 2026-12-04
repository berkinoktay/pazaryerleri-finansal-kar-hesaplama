import { prisma } from '@pazarsync/db';
import type { StoreEnvironment } from '@pazarsync/db';
import { decryptCredentials, encryptCredentials, syncLog } from '@pazarsync/sync-core';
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
 * Routing fetch mock standing in for Trendyol's webhook API, keyed by the
 * supplierId embedded in `/sellers/{supplierId}/webhooks`:
 *   GET    → that seller's `getBody` if set, else its `rawEntries` followed by
 *            its `remote` list (or 500 if `failGet`)
 *   POST   → mints a new `{ id }`
 *   DELETE → 200 after awaiting `onDelete` (or 500 for `failDeleteWebhookId`)
 *   PUT    → 200
 * Records every call (url+method+supplierId) so a test can assert per-seller
 * behaviour and action ordering.
 */
function installTrendyolWebhookMock(sellers: SellerMock[]): { calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const bySupplier = new Map(sellers.map((s) => [s.supplierId, s]));
  const getCounts = new Map<string, number>();
  let registerSeq = 0;
  vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = input instanceof Request ? input.url : input.toString();
    const method = (init?.method ?? 'GET').toUpperCase();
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
  return { calls };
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
});
