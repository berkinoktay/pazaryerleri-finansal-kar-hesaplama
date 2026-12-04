/**
 * Trendyol webhook registration policy (cross-app, pure).
 *
 * Why this exists: a dev deployment (laptop + ngrok tunnel) that connects a
 * real PRODUCTION seller account registers a Trendyol webhook pointing at the
 * tunnel. Once the tunnel goes down, Trendyol counts every delivery as failed,
 * emails the seller about it and eventually deactivates the webhook. Such a
 * deployment can opt out of registering webhooks for PRODUCTION stores; the
 * hourly order poll keeps those stores current anyway. SANDBOX stores are never
 * affected.
 *
 * Only an explicit "false" (case- and whitespace-insensitive) disables;
 * unset keeps registration on so a production deployment that forgets the
 * variable never loses webhooks.
 *
 * This module reads no env: the caller passes the raw variable value, the same
 * rule as the injected `baseUrl` in `./webhook-orchestration`.
 */

import type { StoreEnvironment } from '@pazarsync/db/enums';

export const WEBHOOK_REGISTER_PRODUCTION_STORES_ENV = 'WEBHOOK_REGISTER_PRODUCTION_STORES';

const DISABLED_VALUE = 'false';

export interface WebhookRegistrationPolicyInput {
  environment: StoreEnvironment;
  /** Raw value of WEBHOOK_REGISTER_PRODUCTION_STORES; undefined when unset. */
  registerProductionStores: string | undefined;
}

export function isWebhookRegistrationAllowed(input: WebhookRegistrationPolicyInput): boolean {
  const { environment } = input;
  switch (environment) {
    case 'SANDBOX':
      return true;
    case 'PRODUCTION':
      return input.registerProductionStores?.trim().toLowerCase() !== DISABLED_VALUE;
    default: {
      const _exhaustive: never = environment;
      throw new Error(`Unhandled store environment: ${_exhaustive}`);
    }
  }
}

/** Thrown by the shared register/rotate helpers when the policy refuses registration. */
export class WebhookRegistrationDisabledError extends Error {
  readonly environment: StoreEnvironment;

  constructor(environment: StoreEnvironment) {
    super(
      `Webhook registration is disabled for ${environment} stores in this deployment (${WEBHOOK_REGISTER_PRODUCTION_STORES_ENV}=${DISABLED_VALUE})`,
    );
    this.name = 'WebhookRegistrationDisabledError';
    this.environment = environment;
  }
}

/** Throws `WebhookRegistrationDisabledError` when the policy refuses registration. */
export function assertWebhookRegistrationAllowed(input: WebhookRegistrationPolicyInput): void {
  if (!isWebhookRegistrationAllowed(input)) {
    throw new WebhookRegistrationDisabledError(input.environment);
  }
}
