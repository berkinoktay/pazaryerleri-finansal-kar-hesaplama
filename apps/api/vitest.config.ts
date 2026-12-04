import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { configureWorkerDatabases, remapDatabaseUrlToTestDb } from '@pazarsync/db/test-env';
import { config as loadEnv } from 'dotenv';
import { configDefaults, defineConfig } from 'vitest/config';

import { INTEGRATION_TEST_TIMEOUT_MS, testWorkers } from '@pazarsync/vitest-config';

// Local-dev convenience: pull DATABASE_URL etc. from the workspace-root .env
// so `pnpm --filter @pazarsync/api test` works without exporting env vars by
// hand. CI sets these via the workflow `env:` block, so a missing .env there
// is a no-op (dotenv silently skips when the file isn't found).
const here = path.dirname(fileURLToPath(import.meta.url));
loadEnv({ path: path.resolve(here, '../../.env') });

// Integration-only config (tests/integration/**). DB-free unit tests have their
// own vitest.unit.config.ts, which runs files in parallel.
// Redirect DATABASE_URL at the isolated test DB (see packages/db/src/test-env.ts),
// then give every worker its own clone of it (packages/db/src/test-db-clones.ts).
remapDatabaseUrlToTestDb();
const workerDatabases = configureWorkerDatabases('api');

export default defineConfig({
  resolve: {
    // Mirror the `@/*` → `./src/*` alias declared in tsconfig.json so
    // tests can import `@/lib/errors` instead of `../../../src/lib/errors`.
    // The tsconfig `paths` entry only affects type checking; Vite/Vitest
    // runtime resolution needs this explicit mapping.
    alias: {
      '@': path.resolve(here, './src'),
    },
  },
  test: {
    environment: 'node',
    include: ['tests/integration/**/*.test.ts'],
    // The RLS suite is deliberately excluded here and run via its own config
    // (`vitest.rls.config.ts`, script `test:integration:rls`). RLS tests exercise
    // policies through PostgREST/GoTrue, which only serve the dev "postgres" DB,
    // so they must NOT be remapped at the isolated test DB like everything else.
    exclude: [...configDefaults.exclude, 'tests/integration/rls/**'],
    // A developer's .env sets WEBHOOK_REGISTER_PRODUCTION_STORES=false (a dev/ngrok
    // deployment must not register webhooks for real PRODUCTION stores). The
    // integration suite asserts the production default instead, and the tests
    // that cover the gate stub it back to "false" per test with vi.stubEnv.
    env: { WEBHOOK_REGISTER_PRODUCTION_STORES: 'true' },
    // Files run in parallel: every worker has its own database clone, so one
    // file's `truncateAll` can never touch another file's rows. Pool size from
    // the shared policy (@pazarsync/vitest-config); the globalSetup creates
    // exactly one clone per worker.
    maxWorkers: testWorkers(),
    testTimeout: INTEGRATION_TEST_TIMEOUT_MS,
    // Clone the template once per worker (first), then the dev-DB auth purge.
    globalSetup: [
      workerDatabases.globalSetup,
      path.resolve(here, './tests/integration-global-setup.ts'),
    ],
    // Points each worker's DATABASE_URL at its clone before any test imports Prisma.
    setupFiles: workerDatabases.setupFiles,
  },
});
