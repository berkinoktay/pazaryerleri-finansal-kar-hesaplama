// Operator CLI that moves every stored marketplace secret from ENCRYPTION_KEY to
// ENCRYPTION_KEY_NEXT. The steps around it (stop the API and the worker, generate the
// key, swap the variables) are in docs/SECURITY.md, "Rotation".
//
// It reads the environment the API and the worker run with: the root .env when there is
// one, otherwise the injected variables. A database whose secrets the current key does
// not open is refused; one that shares the key is not, so read the `target:` line first.
//
// Output: the target host, port and database name (with the project ref on a Supabase
// shared pooler), then counts. Never a key, a secret or the connection string.
//
// Dry run by default; --apply writes, all stores or none. A second run reports every
// value as already on the next key, which is how to check the result.
//
// Usage (from the repo root):
//   pnpm rotate:encryption-key
//   pnpm rotate:encryption-key --apply

import { prisma } from '@pazarsync/db';
import { parseEncryptionKey } from '@pazarsync/sync-core';

import {
  assertAuthorityNamesTheServer,
  describeOperatorTarget,
  parseOperatorDatabaseUrl,
  redactTargetCredentials,
  type OperatorDatabaseTarget,
} from '../src/lib/operator-database-url';
import {
  rotateStoredSecrets,
  type KeyRotationReport,
} from '../src/services/encryption-key-rotation.service';

const DATABASE_URL_VARIABLE = 'DATABASE_URL';
const CURRENT_KEY_VARIABLE = 'ENCRYPTION_KEY';
const NEXT_KEY_VARIABLE = 'ENCRYPTION_KEY_NEXT';
const APPLY_FLAG = '--apply';
const EXIT_FAILURE = 1;

function readTarget(): OperatorDatabaseTarget {
  const url = parseOperatorDatabaseUrl(DATABASE_URL_VARIABLE, process.env[DATABASE_URL_VARIABLE]);
  assertAuthorityNamesTheServer(DATABASE_URL_VARIABLE, url);
  return describeOperatorTarget(DATABASE_URL_VARIABLE, url);
}

/** Whether to write. An argument other than --apply is refused, a mistyped one included. */
function readApply(argv: readonly string[]): boolean {
  const unknown = argv.filter((argument) => argument !== APPLY_FLAG);
  if (unknown.length > 0) throw new Error(`unknown argument; the only one is ${APPLY_FLAG}`);
  return argv.length > 0;
}

function printReport(report: KeyRotationReport): void {
  console.log(`stores: ${report.stores.toString()}`);
  console.log(`values ${report.applied ? 'rotated' : 'to rotate'}: ${report.rotated.toString()}`);
  console.log(`values already on the next key: ${report.alreadyRotated.toString()}`);
  console.log(report.applied ? 'APPLIED' : 'DRY RUN - nothing written');
}

async function main(): Promise<void> {
  let target: OperatorDatabaseTarget | null = null;
  try {
    const apply = readApply(process.argv.slice(2));
    target = readTarget();
    console.log(`target: ${target.display}`);
    const keys = {
      current: parseEncryptionKey(CURRENT_KEY_VARIABLE, process.env[CURRENT_KEY_VARIABLE]),
      next: parseEncryptionKey(NEXT_KEY_VARIABLE, process.env[NEXT_KEY_VARIABLE]),
    };
    printReport(await rotateStoredSecrets(keys, { apply }));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const safe = target === null ? message : redactTargetCredentials(message, target);
    console.error(`rotate-encryption-key failed: ${safe}`);
    process.exitCode = EXIT_FAILURE;
  } finally {
    await prisma.$disconnect();
  }
}

await main();
