// Pure webhook-registration policy - unit tests (no env, no HTTP, no DB).
//
// Covers the WEBHOOK_REGISTER_PRODUCTION_STORES gate:
//   - SANDBOX stores always register, whatever the raw value
//   - PRODUCTION stores register unless the raw value is an explicit "false"
//     (case- and whitespace-insensitive); unset / empty / anything else keeps
//     registration on
//   - assertWebhookRegistrationAllowed throws WebhookRegistrationDisabledError
//     exactly when the policy refuses

import { describe, expect, it } from 'vitest';

import {
  WEBHOOK_REGISTER_PRODUCTION_STORES_ENV,
  WebhookRegistrationDisabledError,
  assertWebhookRegistrationAllowed,
  isWebhookRegistrationAllowed,
  type WebhookRegistrationPolicyInput,
} from '../../src/trendyol/webhook-registration-policy';

interface PolicyCase extends WebhookRegistrationPolicyInput {
  expected: boolean;
}

const CASES: readonly PolicyCase[] = [
  { environment: 'SANDBOX', registerProductionStores: 'false', expected: true },
  { environment: 'SANDBOX', registerProductionStores: undefined, expected: true },
  { environment: 'PRODUCTION', registerProductionStores: undefined, expected: true },
  { environment: 'PRODUCTION', registerProductionStores: '', expected: true },
  { environment: 'PRODUCTION', registerProductionStores: 'true', expected: true },
  { environment: 'PRODUCTION', registerProductionStores: 'no', expected: true },
  { environment: 'PRODUCTION', registerProductionStores: 'false', expected: false },
  { environment: 'PRODUCTION', registerProductionStores: ' FALSE ', expected: false },
];

describe('WEBHOOK_REGISTER_PRODUCTION_STORES_ENV', () => {
  it('names the env variable the consuming apps read', () => {
    expect(WEBHOOK_REGISTER_PRODUCTION_STORES_ENV).toBe('WEBHOOK_REGISTER_PRODUCTION_STORES');
  });
});

describe('isWebhookRegistrationAllowed', () => {
  it.each(CASES)(
    '$environment + $registerProductionStores -> $expected',
    ({ environment, registerProductionStores, expected }) => {
      expect(isWebhookRegistrationAllowed({ environment, registerProductionStores })).toBe(
        expected,
      );
    },
  );
});

describe('assertWebhookRegistrationAllowed', () => {
  it.each(CASES)(
    '$environment + $registerProductionStores -> throws when not allowed',
    ({ environment, registerProductionStores, expected }) => {
      const run = (): void =>
        assertWebhookRegistrationAllowed({ environment, registerProductionStores });
      if (expected) {
        expect(run).not.toThrow();
      } else {
        expect(run).toThrow(WebhookRegistrationDisabledError);
      }
    },
  );

  it('throws an error that names the environment and the env setting', () => {
    let caught: unknown;
    try {
      assertWebhookRegistrationAllowed({
        environment: 'PRODUCTION',
        registerProductionStores: 'false',
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(WebhookRegistrationDisabledError);
    if (!(caught instanceof WebhookRegistrationDisabledError)) return;
    expect(caught).toBeInstanceOf(Error);
    expect(caught.name).toBe('WebhookRegistrationDisabledError');
    expect(caught.environment).toBe('PRODUCTION');
    expect(caught.message).toContain('PRODUCTION');
    expect(caught.message).toContain('WEBHOOK_REGISTER_PRODUCTION_STORES=false');
  });
});
