import { syncLog } from '@pazarsync/sync-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  WEBHOOK_INGRESS_PROBE_ENV,
  isIngressProbeEnabled,
  readSyncEnv,
  readWorkerConcurrency,
  validateRequiredEnv,
} from '../../../src/lib/env';

describe('readSyncEnv', () => {
  const original = process.env;

  beforeEach(() => {
    process.env = { ...original };
  });

  afterEach(() => {
    process.env = original;
  });

  it('returns defaults when env vars are unset', () => {
    delete process.env['SYNC_HISTORICAL_BACKFILL_DAYS'];
    delete process.env['SYNC_SAFETY_NET_HOURS'];
    expect(readSyncEnv()).toEqual({
      historicalBackfillDays: 0,
      safetyNetHours: 8,
    });
  });

  it('parses valid integer values', () => {
    process.env['SYNC_HISTORICAL_BACKFILL_DAYS'] = '90';
    process.env['SYNC_SAFETY_NET_HOURS'] = '12';
    expect(readSyncEnv()).toEqual({
      historicalBackfillDays: 90,
      safetyNetHours: 12,
    });
  });

  it('throws on non-numeric SYNC_HISTORICAL_BACKFILL_DAYS', () => {
    process.env['SYNC_HISTORICAL_BACKFILL_DAYS'] = 'abc';
    expect(() => readSyncEnv()).toThrow(
      'SYNC_HISTORICAL_BACKFILL_DAYS must be a non-negative integer, got "abc"',
    );
  });

  it('throws on negative SYNC_HISTORICAL_BACKFILL_DAYS', () => {
    process.env['SYNC_HISTORICAL_BACKFILL_DAYS'] = '-1';
    expect(() => readSyncEnv()).toThrow(
      'SYNC_HISTORICAL_BACKFILL_DAYS must be a non-negative integer, got "-1"',
    );
  });

  it('throws on zero SYNC_SAFETY_NET_HOURS', () => {
    process.env['SYNC_SAFETY_NET_HOURS'] = '0';
    expect(() => readSyncEnv()).toThrow(
      'SYNC_SAFETY_NET_HOURS must be a positive integer, got "0"',
    );
  });
});

describe('readWorkerConcurrency', () => {
  const original = process.env;

  beforeEach(() => {
    process.env = { ...original };
  });

  afterEach(() => {
    process.env = original;
  });

  it('returns the default of 4 when unset', () => {
    delete process.env['SYNC_WORKER_CONCURRENCY'];
    expect(readWorkerConcurrency()).toBe(4);
  });

  it('returns the default of 4 when blank', () => {
    process.env['SYNC_WORKER_CONCURRENCY'] = '';
    expect(readWorkerConcurrency()).toBe(4);
  });

  it('parses a valid positive integer', () => {
    process.env['SYNC_WORKER_CONCURRENCY'] = '8';
    expect(readWorkerConcurrency()).toBe(8);
  });

  it('throws on zero', () => {
    process.env['SYNC_WORKER_CONCURRENCY'] = '0';
    expect(() => readWorkerConcurrency()).toThrow(
      'SYNC_WORKER_CONCURRENCY must be a positive integer, got "0"',
    );
  });

  it('throws on a non-numeric value', () => {
    process.env['SYNC_WORKER_CONCURRENCY'] = 'abc';
    expect(() => readWorkerConcurrency()).toThrow(
      'SYNC_WORKER_CONCURRENCY must be a positive integer, got "abc"',
    );
  });
});

describe('validateRequiredEnv', () => {
  const original = process.env;

  beforeEach(() => {
    process.env = {
      ...original,
      DATABASE_URL: 'postgresql://user:pass@127.0.0.1:54322/postgres',
      ENCRYPTION_KEY: 'deadbeef',
      TRENDYOL_PROD_BASE_URL: 'https://apigw.trendyol.com',
      TRENDYOL_SANDBOX_BASE_URL: 'https://stageapigw.trendyol.com',
      PUBLIC_API_BASE_URL: 'https://app.example.com',
    };
    // Normalize the backfill escape hatch to its safe default (unset ->
    // parses to 0). A developer's local .env may set
    // SYNC_HISTORICAL_BACKFILL_DAYS=90 for settlement testing; without this
    // it would leak in through `...original` and trip the fail-closed guard in
    // cases that never opt in. Each case that needs a positive value sets it.
    delete process.env['SYNC_HISTORICAL_BACKFILL_DAYS'];
    delete process.env['ALLOW_HISTORICAL_BACKFILL'];
  });

  afterEach(() => {
    process.env = original;
    vi.restoreAllMocks();
  });

  it.each([
    'DATABASE_URL',
    'ENCRYPTION_KEY',
    'TRENDYOL_PROD_BASE_URL',
    'TRENDYOL_SANDBOX_BASE_URL',
  ])('throws when required %s is missing', (key) => {
    delete process.env[key];
    expect(() => validateRequiredEnv()).toThrow(new RegExp(key));
  });

  it('does not throw when every required var is present', () => {
    expect(() => validateRequiredEnv()).not.toThrow();
  });

  it('warns without throwing when PUBLIC_API_BASE_URL is missing', () => {
    const warn = vi.spyOn(syncLog, 'warn').mockImplementation(() => {});
    delete process.env['PUBLIC_API_BASE_URL'];
    expect(() => validateRequiredEnv()).not.toThrow();
    expect(warn).toHaveBeenCalledWith(
      'worker.config.webhook-disabled',
      expect.objectContaining({ hint: expect.any(String) }),
    );
  });

  it('does not warn about webhooks when PUBLIC_API_BASE_URL is set', () => {
    const warn = vi.spyOn(syncLog, 'warn').mockImplementation(() => {});
    validateRequiredEnv();
    expect(warn).not.toHaveBeenCalled();
  });

  it('throws when SYNC_HISTORICAL_BACKFILL_DAYS > 0 without the ALLOW_HISTORICAL_BACKFILL opt-in (regardless of NODE_ENV)', () => {
    // Fail-closed: prod images do not set NODE_ENV, so the guard must not key
    // off it. Even in 'development' a positive backfill is rejected until the
    // operator explicitly acknowledges via ALLOW_HISTORICAL_BACKFILL=true.
    process.env['NODE_ENV'] = 'development';
    process.env['SYNC_HISTORICAL_BACKFILL_DAYS'] = '90';
    delete process.env['ALLOW_HISTORICAL_BACKFILL'];
    expect(() => validateRequiredEnv()).toThrow(/SYNC_HISTORICAL_BACKFILL_DAYS/);
  });

  it('throws when SYNC_HISTORICAL_BACKFILL_DAYS > 0 and ALLOW_HISTORICAL_BACKFILL is not the literal "true"', () => {
    process.env['SYNC_HISTORICAL_BACKFILL_DAYS'] = '90';
    process.env['ALLOW_HISTORICAL_BACKFILL'] = '1';
    expect(() => validateRequiredEnv()).toThrow(/SYNC_HISTORICAL_BACKFILL_DAYS/);
  });

  it('does not throw when SYNC_HISTORICAL_BACKFILL_DAYS > 0 and ALLOW_HISTORICAL_BACKFILL=true (dev/stage escape hatch acknowledged)', () => {
    process.env['SYNC_HISTORICAL_BACKFILL_DAYS'] = '90';
    process.env['ALLOW_HISTORICAL_BACKFILL'] = 'true';
    expect(() => validateRequiredEnv()).not.toThrow();
  });

  it('does not throw when SYNC_HISTORICAL_BACKFILL_DAYS is 0 (opt-in irrelevant)', () => {
    process.env['SYNC_HISTORICAL_BACKFILL_DAYS'] = '0';
    delete process.env['ALLOW_HISTORICAL_BACKFILL'];
    expect(() => validateRequiredEnv()).not.toThrow();
  });

  it('does not throw when SYNC_HISTORICAL_BACKFILL_DAYS is unset (default 0)', () => {
    delete process.env['SYNC_HISTORICAL_BACKFILL_DAYS'];
    delete process.env['ALLOW_HISTORICAL_BACKFILL'];
    expect(() => validateRequiredEnv()).not.toThrow();
  });
});

// Separate block on purpose: the describe above swaps the whole process.env
// object, which would make vi.unstubAllEnvs() restore into the wrong object.
describe('validateRequiredEnv production-store webhook gate', () => {
  const GATE_ENV = 'WEBHOOK_REGISTER_PRODUCTION_STORES';
  const GATE_LOG_EVENT = 'worker.config.webhook-production-stores-disabled';

  beforeEach(() => {
    vi.stubEnv('DATABASE_URL', 'postgresql://user:pass@127.0.0.1:54322/postgres');
    vi.stubEnv('ENCRYPTION_KEY', 'deadbeef');
    vi.stubEnv('TRENDYOL_PROD_BASE_URL', 'https://apigw.trendyol.com');
    vi.stubEnv('TRENDYOL_SANDBOX_BASE_URL', 'https://stageapigw.trendyol.com');
    vi.stubEnv('PUBLIC_API_BASE_URL', 'https://app.example.com');
    // Keep a shell-exported backfill value from tripping the fail-closed guard.
    vi.stubEnv('SYNC_HISTORICAL_BACKFILL_DAYS', undefined);
    vi.stubEnv('ALLOW_HISTORICAL_BACKFILL', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('logs that PRODUCTION stores get no webhook when the flag is "false"', () => {
    vi.stubEnv(GATE_ENV, 'false');
    const info = vi.spyOn(syncLog, 'info').mockImplementation(() => {});

    expect(() => validateRequiredEnv()).not.toThrow();

    expect(info).toHaveBeenCalledWith(
      GATE_LOG_EVENT,
      expect.objectContaining({ hint: expect.stringContaining(`${GATE_ENV}=false`) }),
    );
  });

  it('does not log the gate when the flag is unset', () => {
    vi.stubEnv(GATE_ENV, undefined);
    const info = vi.spyOn(syncLog, 'info').mockImplementation(() => {});

    validateRequiredEnv();

    expect(info).not.toHaveBeenCalledWith(GATE_LOG_EVENT, expect.anything());
  });
});

describe('isIngressProbeEnabled', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('reads the WEBHOOK_INGRESS_PROBE variable', () => {
    expect(WEBHOOK_INGRESS_PROBE_ENV).toBe('WEBHOOK_INGRESS_PROBE');
  });

  it.each([undefined, '', 'true', 'TRUE', '0', 'no', 'off'])(
    'keeps the probe on when the switch is %j',
    (value) => {
      vi.stubEnv(WEBHOOK_INGRESS_PROBE_ENV, value);
      expect(isIngressProbeEnabled()).toBe(true);
    },
  );

  it.each(['false', 'FALSE', ' False '])('turns the probe off when the switch is %j', (value) => {
    vi.stubEnv(WEBHOOK_INGRESS_PROBE_ENV, value);
    expect(isIngressProbeEnabled()).toBe(false);
  });
});

// Separate block for the same reason as the production-store gate block above.
describe('validateRequiredEnv webhook ingress probe switch', () => {
  const PROBE_LOG_EVENT = 'worker.config.webhook-ingress-probe-disabled';

  beforeEach(() => {
    vi.stubEnv('DATABASE_URL', 'postgresql://user:pass@127.0.0.1:54322/postgres');
    vi.stubEnv('ENCRYPTION_KEY', 'deadbeef');
    vi.stubEnv('TRENDYOL_PROD_BASE_URL', 'https://apigw.trendyol.com');
    vi.stubEnv('TRENDYOL_SANDBOX_BASE_URL', 'https://stageapigw.trendyol.com');
    vi.stubEnv('PUBLIC_API_BASE_URL', 'https://app.example.com');
    // Keep a shell-exported backfill value from tripping the fail-closed guard.
    vi.stubEnv('SYNC_HISTORICAL_BACKFILL_DAYS', undefined);
    vi.stubEnv('ALLOW_HISTORICAL_BACKFILL', undefined);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('logs once that the probe is off when the switch is "false"', () => {
    vi.stubEnv(WEBHOOK_INGRESS_PROBE_ENV, 'false');
    const info = vi.spyOn(syncLog, 'info').mockImplementation(() => {});

    expect(() => validateRequiredEnv()).not.toThrow();

    const probeLogs = info.mock.calls.filter(([event]) => event === PROBE_LOG_EVENT);
    expect(probeLogs).toEqual([
      [
        PROBE_LOG_EVENT,
        {
          hint: 'WEBHOOK_INGRESS_PROBE=false: the webhook reconciler skips its ingress probe and registers subscriptions even when the public URL is unreachable.',
        },
      ],
    ]);
  });

  it('does not log when the switch is unset', () => {
    vi.stubEnv(WEBHOOK_INGRESS_PROBE_ENV, undefined);
    const info = vi.spyOn(syncLog, 'info').mockImplementation(() => {});

    validateRequiredEnv();

    expect(info).not.toHaveBeenCalledWith(PROBE_LOG_EVENT, expect.anything());
  });

  it('does not log when the switch is "true"', () => {
    vi.stubEnv(WEBHOOK_INGRESS_PROBE_ENV, 'true');
    const info = vi.spyOn(syncLog, 'info').mockImplementation(() => {});

    validateRequiredEnv();

    expect(info).not.toHaveBeenCalledWith(PROBE_LOG_EVENT, expect.anything());
  });
});
