// Shared Trendyol webhook orchestration - registration gate unit tests.
//
// The WEBHOOK_REGISTER_PRODUCTION_STORES policy is enforced INSIDE the shared
// register / rotate helpers, so every caller (apps/api and apps/sync-worker)
// passes through it:
//   - PRODUCTION + "false": both helpers reject with
//     WebhookRegistrationDisabledError before any HTTP call
//   - SANDBOX + "false" and PRODUCTION + unset: the gate lets the call through.
//     fetch is rejected on purpose, so the helper fails with a network error
//     (never the gate error) after exactly one fetch; the secret is encrypted
//     only after a successful fetch, so no ENCRYPTION_KEY is needed here.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { StoreEnvironment } from '@pazarsync/db/enums';

import type { TrendyolCredentials } from '../../src/trendyol/types';
import {
  registerStoreWebhook,
  rotateStoreWebhookSecret,
} from '../../src/trendyol/webhook-orchestration';
import { WebhookRegistrationDisabledError } from '../../src/trendyol/webhook-registration-policy';

// --- Test fixtures -----------------------------------------------------------

const TRENDYOL_BASE = 'https://stageapigw.example.test';
const CALLBACK_BASE = 'https://example.test';
const STORE_ID = 'store-gate-1';
const WEBHOOK_ID = 'wh-gate-1';
const CREDENTIALS: TrendyolCredentials = {
  supplierId: '9876',
  apiKey: 'api-key-test',
  apiSecret: 'api-secret-test',
};
const PRODUCTION: StoreEnvironment = 'PRODUCTION';
const SANDBOX: StoreEnvironment = 'SANDBOX';

let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, 'fetch');
  vi.stubEnv('TRENDYOL_PROD_BASE_URL', TRENDYOL_BASE);
  vi.stubEnv('TRENDYOL_SANDBOX_BASE_URL', TRENDYOL_BASE);
  vi.stubEnv('TRENDYOL_INTEGRATOR_UA_SUFFIX', 'TestSuite');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

// --- Gate refuses ------------------------------------------------------------

describe('registration gate refuses PRODUCTION when the raw value is "false"', () => {
  it('registerStoreWebhook rejects without calling Trendyol', async () => {
    await expect(
      registerStoreWebhook({
        storeId: STORE_ID,
        baseUrl: CALLBACK_BASE,
        credentials: CREDENTIALS,
        env: PRODUCTION,
        registerProductionStores: 'false',
      }),
    ).rejects.toBeInstanceOf(WebhookRegistrationDisabledError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('rotateStoreWebhookSecret rejects without calling Trendyol', async () => {
    await expect(
      rotateStoreWebhookSecret({
        storeId: STORE_ID,
        baseUrl: CALLBACK_BASE,
        credentials: CREDENTIALS,
        env: PRODUCTION,
        webhookId: WEBHOOK_ID,
        registerProductionStores: 'false',
      }),
    ).rejects.toBeInstanceOf(WebhookRegistrationDisabledError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

// --- Gate allows -------------------------------------------------------------

interface AllowedCase {
  label: string;
  env: StoreEnvironment;
  registerProductionStores: string | undefined;
}

const ALLOWED_CASES: readonly AllowedCase[] = [
  { label: 'SANDBOX + "false"', env: SANDBOX, registerProductionStores: 'false' },
  { label: 'PRODUCTION + unset', env: PRODUCTION, registerProductionStores: undefined },
];

describe.each(ALLOWED_CASES)(
  'registration gate allows $label',
  ({ env, registerProductionStores }) => {
    it('registerStoreWebhook reaches Trendyol (fails on the network, not the gate)', async () => {
      fetchSpy.mockRejectedValue(new Error('network down'));

      const result = registerStoreWebhook({
        storeId: STORE_ID,
        baseUrl: CALLBACK_BASE,
        credentials: CREDENTIALS,
        env,
        registerProductionStores,
      });

      await expect(result).rejects.toThrow();
      await expect(result).rejects.not.toBeInstanceOf(WebhookRegistrationDisabledError);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });

    it('rotateStoreWebhookSecret reaches Trendyol (fails on the network, not the gate)', async () => {
      fetchSpy.mockRejectedValue(new Error('network down'));

      const result = rotateStoreWebhookSecret({
        storeId: STORE_ID,
        baseUrl: CALLBACK_BASE,
        credentials: CREDENTIALS,
        env,
        webhookId: WEBHOOK_ID,
        registerProductionStores,
      });

      await expect(result).rejects.toThrow();
      await expect(result).rejects.not.toBeInstanceOf(WebhookRegistrationDisabledError);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    });
  },
);
