/**
 * Trendyol webhook orchestration — `apps/api` env adapter.
 *
 * The orchestration itself lives in `@pazarsync/marketplace`
 * (`trendyol/webhook-orchestration.ts`), shared with `apps/sync-worker`. This
 * module is the thin `apps/api` adapter: it injects the api's
 * `PUBLIC_API_BASE_URL` (via `requireEnv`) and the raw
 * `WEBHOOK_REGISTER_PRODUCTION_STORES` value (read on every call) into the
 * shared helpers, so existing callers (`storeService.connect` /
 * `rotateWebhookSecret` / `disconnect`) keep their env-free call shape.
 *
 * The registration gate itself is enforced inside the shared register/rotate
 * helpers, so every caller in apps/api and apps/sync-worker passes through it.
 * `isWebhookRegistrationEnabled` exists so the services can skip or refuse
 * cleanly before calling them.
 *
 * Design: docs/plans/2026-05-20-trendyol-webhook-receiver-design.md §4.1, §7.4
 */

import type { StoreEnvironment } from '@pazarsync/db';
import {
  WEBHOOK_REGISTER_PRODUCTION_STORES_ENV,
  buildWebhookCallbackUrl as buildSharedWebhookCallbackUrl,
  generateWebhookCredentials,
  isWebhookRegistrationAllowed,
  registerStoreWebhook as registerStoreWebhookShared,
  rotateStoreWebhookSecret as rotateStoreWebhookSecretShared,
  unregisterStoreWebhook,
  type RegisterStoreWebhookArgs,
  type RegisterStoreWebhookResult,
  type RotateStoreWebhookArgs,
  type UnregisterStoreWebhookArgs,
  type WebhookReceiverCredentials,
} from '@pazarsync/marketplace';

import { requireEnv } from '../../lib/env';

export { WebhookRegistrationDisabledError } from '@pazarsync/marketplace';
export { generateWebhookCredentials, unregisterStoreWebhook };
export type { RegisterStoreWebhookResult, UnregisterStoreWebhookArgs, WebhookReceiverCredentials };

/**
 * Whether this deployment registers Trendyol webhooks for `environment` stores.
 * Reads the env on every call (no caching) so tests can flip it with `vi.stubEnv`.
 */
export function isWebhookRegistrationEnabled(environment: StoreEnvironment): boolean {
  return isWebhookRegistrationAllowed({
    environment,
    registerProductionStores: process.env[WEBHOOK_REGISTER_PRODUCTION_STORES_ENV],
  });
}

/**
 * `PUBLIC_API_BASE_URL` is validated boot-time by `validateRequiredEnv`; an
 * empty/missing value makes `requireEnv` throw before the caller sees it.
 */
export function buildWebhookCallbackUrl(storeId: string): string {
  return buildSharedWebhookCallbackUrl(requireEnv('PUBLIC_API_BASE_URL'), storeId);
}

/** apps/api call shape — base URL and gate value injected from env, so callers omit them. */
export type RegisterStoreWebhookInput = Omit<
  RegisterStoreWebhookArgs,
  'baseUrl' | 'registerProductionStores'
>;

export async function registerStoreWebhook(
  args: RegisterStoreWebhookInput,
): Promise<RegisterStoreWebhookResult> {
  return registerStoreWebhookShared({
    ...args,
    baseUrl: requireEnv('PUBLIC_API_BASE_URL'),
    registerProductionStores: process.env[WEBHOOK_REGISTER_PRODUCTION_STORES_ENV],
  });
}

/** apps/api call shape — base URL and gate value injected from env, so callers omit them. */
export type RotateStoreWebhookInput = Omit<
  RotateStoreWebhookArgs,
  'baseUrl' | 'registerProductionStores'
>;

export async function rotateStoreWebhookSecret(
  args: RotateStoreWebhookInput,
): Promise<{ encryptedSecret: string }> {
  return rotateStoreWebhookSecretShared({
    ...args,
    baseUrl: requireEnv('PUBLIC_API_BASE_URL'),
    registerProductionStores: process.env[WEBHOOK_REGISTER_PRODUCTION_STORES_ENV],
  });
}
