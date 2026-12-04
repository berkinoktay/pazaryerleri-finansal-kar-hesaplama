import { WEBHOOK_REGISTER_PRODUCTION_STORES_ENV } from '@pazarsync/marketplace';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { requireEnv, validateRequiredEnv } from '@/lib/env';

describe('requireEnv', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('returns the value when set', () => {
    vi.stubEnv('PAZARSYNC_TEST_VAR', 'actual-value');
    expect(requireEnv('PAZARSYNC_TEST_VAR')).toBe('actual-value');
  });

  it('throws when the value is an empty string', () => {
    vi.stubEnv('PAZARSYNC_TEST_VAR', '');
    expect(() => requireEnv('PAZARSYNC_TEST_VAR')).toThrow(/PAZARSYNC_TEST_VAR/);
  });

  it('error message mentions where to configure the variable', () => {
    vi.stubEnv('PAZARSYNC_TEST_VAR', '');
    expect(() => requireEnv('PAZARSYNC_TEST_VAR')).toThrow(/\.env/);
  });
});

describe('validateRequiredEnv', () => {
  beforeEach(() => {
    vi.stubEnv('DATABASE_URL', 'postgresql://fake/fake');
    vi.stubEnv(
      'ENCRYPTION_KEY',
      'deadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    );
    vi.stubEnv('SUPABASE_URL', 'http://localhost:54321');
    vi.stubEnv('SUPABASE_SECRET_KEY', 'sb_secret_fake');
    vi.stubEnv('TRENDYOL_PROD_BASE_URL', 'https://apigw.trendyol.com');
    vi.stubEnv('TRENDYOL_SANDBOX_BASE_URL', 'https://stageapigw.trendyol.com');
    vi.stubEnv('PUBLIC_API_BASE_URL', 'https://api.pazarsync.com');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('does not throw when every required var is set', () => {
    expect(() => validateRequiredEnv()).not.toThrow();
  });

  it('throws and names DATABASE_URL when it is missing', () => {
    vi.stubEnv('DATABASE_URL', '');
    expect(() => validateRequiredEnv()).toThrow(/DATABASE_URL/);
  });

  it('throws and names ENCRYPTION_KEY when it is missing', () => {
    vi.stubEnv('ENCRYPTION_KEY', '');
    expect(() => validateRequiredEnv()).toThrow(/ENCRYPTION_KEY/);
  });

  it('throws and names SUPABASE_URL when it is missing', () => {
    vi.stubEnv('SUPABASE_URL', '');
    expect(() => validateRequiredEnv()).toThrow(/SUPABASE_URL/);
  });

  it('throws and names SUPABASE_SECRET_KEY when it is missing', () => {
    vi.stubEnv('SUPABASE_SECRET_KEY', '');
    expect(() => validateRequiredEnv()).toThrow(/SUPABASE_SECRET_KEY/);
  });

  it('throws and names TRENDYOL_PROD_BASE_URL when it is missing', () => {
    vi.stubEnv('TRENDYOL_PROD_BASE_URL', '');
    expect(() => validateRequiredEnv()).toThrow(/TRENDYOL_PROD_BASE_URL/);
  });

  it('throws and names TRENDYOL_SANDBOX_BASE_URL when it is missing', () => {
    vi.stubEnv('TRENDYOL_SANDBOX_BASE_URL', '');
    expect(() => validateRequiredEnv()).toThrow(/TRENDYOL_SANDBOX_BASE_URL/);
  });

  it('throws and names PUBLIC_API_BASE_URL when it is missing', () => {
    vi.stubEnv('PUBLIC_API_BASE_URL', '');
    expect(() => validateRequiredEnv()).toThrow(/PUBLIC_API_BASE_URL/);
  });

  describe('production-store webhook gate warning', () => {
    const GATE_WARNING =
      '[env] WEBHOOK_REGISTER_PRODUCTION_STORES=false while NODE_ENV=production: this deployment registers no Trendyol webhook for PRODUCTION stores and the sync-worker removes the existing ones, so orders arrive only through the hourly poll. Unset it unless this is intentional.';

    let warnSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('warns when production runs with the flag set to false', () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv(WEBHOOK_REGISTER_PRODUCTION_STORES_ENV, 'false');

      validateRequiredEnv();

      expect(warnSpy).toHaveBeenCalledWith(GATE_WARNING);
    });

    it('does not warn outside production even when the flag is false', () => {
      vi.stubEnv('NODE_ENV', 'development');
      vi.stubEnv(WEBHOOK_REGISTER_PRODUCTION_STORES_ENV, 'false');

      validateRequiredEnv();

      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining(WEBHOOK_REGISTER_PRODUCTION_STORES_ENV),
      );
    });

    it('does not warn in production when the flag is unset', () => {
      vi.stubEnv('NODE_ENV', 'production');
      vi.stubEnv(WEBHOOK_REGISTER_PRODUCTION_STORES_ENV, undefined);

      validateRequiredEnv();

      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining(WEBHOOK_REGISTER_PRODUCTION_STORES_ENV),
      );
    });
  });
});
