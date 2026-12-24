// Operator CLI for the platform admin capability: grant, revoke and list the rows of
// `platform_admins` (plan A PR-4, T5). There is no API or web path that grants it.
//
// Target database. It connects with PLATFORM_ADMIN_DATABASE_URL and nothing else: it
// reads no .env file and never falls back to DATABASE_URL or DIRECT_URL, so it cannot
// write to another database than the one the operator names for that one command.
// Unset, empty or unparsable is a fatal error naming the variable. It refuses a URL
// that is not postgres:// or postgresql://, one whose authority leaves out the host or
// the port (pg would take them from PGHOST and PGPORT), one with a `host`, `hostaddr`,
// `port`, `user` or `password` query parameter, one that names no database (pg would
// fall back to PGDATABASE), and the transaction pooler (port 6543 or `pgbouncer=true`):
// grant and revoke run an interactive transaction. Use the direct connection or the
// session pooler; on a Supabase shared pooler host (`*.pooler.supabase.com`) the user
// name must be `<role>.<project-ref>`. The checks live in
// src/lib/platform-admin-args.ts and src/lib/operator-database-url.ts (shared with
// audit-stored-workbooks.ts).
//
// Load order. @pazarsync/db builds its pool from DATABASE_URL when it loads, so this
// file statically imports only the pure parser and URL modules; it assigns DATABASE_URL from
// the checked target and only then imports the service (and with it @pazarsync/db).
//
// Output. Every run starts with `target: <host>:<port>/<database>`, followed by
// ` (project <ref>)` on a Supabase shared pooler host, never the user, its role,
// the password, the query string or the URL. Then the resolved user id and email
// (`email: (not looked up)` for a revoke by --user-id), the planned change, and
// "DRY RUN - nothing written" or "APPLIED". A refused grant prints the reason and
// "nothing written". An error message the CLI did not write itself has the target's
// user and password replaced. Exit code 1 on any error or refusal, 0 otherwise (a
// repeated grant or revoke is a no-op, not an error).
//
// Dry run by default: grant and revoke write only with --apply. Every write is the
// change and its admin_audit_logs row in one transaction, with the operator label as
// the actor. Grant refuses a user with no verified TOTP factor (enroll first, grant
// second): with zero factors a password holder could enroll their own authenticator.
//
// Usage (the target goes in the environment of each invocation; there is no default):
//   PLATFORM_ADMIN_DATABASE_URL='<connection string>' pnpm --filter @pazarsync/api admin:platform grant --email <address> --reason "<text>" --operator "<name>"
//   PLATFORM_ADMIN_DATABASE_URL='<connection string>' pnpm --filter @pazarsync/api admin:platform grant --email <address> --reason "<text>" --operator "<name>" --apply
//   PLATFORM_ADMIN_DATABASE_URL='<connection string>' pnpm --filter @pazarsync/api admin:platform revoke --user-id <uuid> --reason "<text>" --operator "<name>" --apply
//   PLATFORM_ADMIN_DATABASE_URL='<connection string>' pnpm --filter @pazarsync/api admin:platform list
// Run the dry run first, read the `target:` line and the resolved user id, then repeat
// the same command with --apply. Unset the variable afterwards.
//
// Known limits:
//   - Email confirmation is not checked: the test stub of auth.users has no
//     confirmation column. auth.users.email is unique in GoTrue, and the dry run
//     prints the resolved id for the operator to confirm before --apply.
//   - The verified-factor check runs at grant time only. If the admin's last factor
//     disappears later, the row stays; revoke before unenrolling (plan section 2.1.1,
//     owner question Q5).

import {
  redactTargetCredentials,
  type OperatorDatabaseTarget,
} from '../src/lib/operator-database-url';
import {
  parsePlatformAdminArgs,
  PLATFORM_ADMIN_USAGE,
  PlatformAdminUsageError,
  readPlatformAdminTarget,
  type PlatformAdminCommand,
} from '../src/lib/platform-admin-args';
// Types only: a value import would load @pazarsync/db, and build its pool, before
// main() assigns DATABASE_URL from the target.
import type {
  grantPlatformAdmin,
  listPlatformAdmins,
  PlatformAdminChange,
  PlatformAdminListEntry,
  PlatformAdminUser,
  revokePlatformAdmin,
} from '../src/services/platform-admin.service';

/** The variable @pazarsync/db builds its pool from. */
const DATABASE_URL_VARIABLE = 'DATABASE_URL';
const EXIT_FAILURE = 1;
const EXIT_SUCCESS = 0;

/** The service functions the CLI calls, loaded by the dynamic import in main(). */
interface PlatformAdminService {
  readonly grantPlatformAdmin: typeof grantPlatformAdmin;
  readonly revokePlatformAdmin: typeof revokePlatformAdmin;
  readonly listPlatformAdmins: typeof listPlatformAdmins;
}

function userLines(user: PlatformAdminUser): string[] {
  switch (user.source) {
    case 'auth.users':
      return [`user id: ${user.id}`, `email: ${user.email ?? '(none)'}`];
    case 'platform_admins':
      return [`user id: ${user.id}`, 'email: (not looked up)'];
    default: {
      const _exhaustive: never = user;
      throw new Error(`Unhandled user source: ${String(_exhaustive)}`);
    }
  }
}

function changeLine(change: PlatformAdminChange): string {
  switch (change.outcome) {
    case 'created':
      return 'change: create the platform_admins row';
    case 'already-admin':
      return 'change: none (already a platform admin)';
    case 'refused-no-verified-totp':
      return 'refused: no verified TOTP factor; enroll first';
    case 'removed':
      return 'change: delete the platform_admins row';
    case 'not-admin':
      return 'change: none (not a platform admin)';
    default: {
      const _exhaustive: never = change;
      throw new Error(`Unhandled change outcome: ${String(_exhaustive)}`);
    }
  }
}

function statusLine(change: PlatformAdminChange, apply: boolean): string {
  if (change.outcome === 'refused-no-verified-totp') return 'nothing written';
  if (change.applied) return 'APPLIED';
  if (!apply) return 'DRY RUN - nothing written';
  return 'nothing written (no change needed)';
}

function printList(admins: readonly PlatformAdminListEntry[]): void {
  console.log(`platform admins: ${admins.length.toString()}`);
  for (const admin of admins) {
    console.log(
      `  ${admin.userId}  granted by ${admin.grantedBy}  at ${admin.createdAt.toISOString()}`,
    );
  }
}

async function run(command: PlatformAdminCommand, service: PlatformAdminService): Promise<number> {
  switch (command.kind) {
    case 'list':
      printList(await service.listPlatformAdmins());
      return EXIT_SUCCESS;
    case 'grant':
    case 'revoke': {
      const input = { target: command.target, reason: command.reason, operator: command.operator };
      const options = { apply: command.apply };
      const change =
        command.kind === 'grant'
          ? await service.grantPlatformAdmin(input, options)
          : await service.revokePlatformAdmin(input, options);
      console.log(`command: ${command.kind}${command.apply ? ' --apply' : ' (dry run)'}`);
      for (const line of userLines(change.user)) console.log(line);
      console.log(changeLine(change));
      console.log(statusLine(change, command.apply));
      return change.outcome === 'refused-no-verified-totp' ? EXIT_FAILURE : EXIT_SUCCESS;
    }
    default: {
      const _exhaustive: never = command;
      throw new Error(`Unhandled command: ${String(_exhaustive)}`);
    }
  }
}

/** The error line, with the target's credentials replaced once a target is known. */
function errorMessage(err: unknown, target: OperatorDatabaseTarget | null): string {
  const message = err instanceof Error ? err.message : String(err);
  return target === null ? message : redactTargetCredentials(message, target);
}

async function main(): Promise<void> {
  let target: OperatorDatabaseTarget | null = null;
  try {
    target = readPlatformAdminTarget(process.env);
    console.log(`target: ${target.display}`);
    const command = parsePlatformAdminArgs(process.argv.slice(2));

    process.env[DATABASE_URL_VARIABLE] = target.url;
    // Imported only now: the package builds its pool from DATABASE_URL when it loads.
    const service = await import('../src/services/platform-admin.service');
    const { prisma } = await import('@pazarsync/db');
    try {
      process.exitCode = await run(command, service);
    } finally {
      await prisma.$disconnect();
    }
  } catch (err) {
    console.error(`platform-admin failed: ${errorMessage(err, target)}`);
    if (err instanceof PlatformAdminUsageError) console.error(PLATFORM_ADMIN_USAGE);
    process.exitCode = EXIT_FAILURE;
  }
}

await main();
