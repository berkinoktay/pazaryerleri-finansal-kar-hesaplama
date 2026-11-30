/**
 * Pure input layer of the platform admin CLI (`scripts/platform-admin.ts`): the argv
 * parser and the reader of the target database.
 *
 * Pure on purpose: the entry script statically imports only this module, assigns
 * DATABASE_URL from the target it returns, and only then loads the service (and with
 * it @pazarsync/db, which builds its pool when it loads). So this module must never
 * import anything that loads @pazarsync/db, `lib/errors` included (it re-exports
 * @pazarsync/sync-core).
 *
 * The default is a dry run: only `--apply` makes grant or revoke write.
 */

import { z } from 'zod';

import {
  assertAuthorityNamesTheServer,
  isTransactionPoolerUrl,
  OperatorDatabaseUrlError,
  parseOperatorDatabaseUrl,
  PGBOUNCER_ON,
  PGBOUNCER_PARAM,
  TRANSACTION_POOLER_PORT,
} from './operator-database-url';

/** The one variable the platform admin CLI takes its connection URL from; no other stands in. */
export const PLATFORM_ADMIN_URL_VARIABLE = 'PLATFORM_ADMIN_DATABASE_URL';

/** Invalid command-line input. The message names the problem, never a secret. */
export class PlatformAdminUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlatformAdminUsageError';
  }
}

/** Who a grant or revoke is about: an auth.users email, or a user id. */
export type PlatformAdminUserRef = { readonly email: string } | { readonly userId: string };

export type PlatformAdminCommand =
  | {
      readonly kind: 'grant' | 'revoke';
      readonly target: PlatformAdminUserRef;
      readonly reason: string;
      readonly operator: string;
      readonly apply: boolean;
    }
  | { readonly kind: 'list' };

/** The database the CLI writes to: the connection string, and a credential-free label. */
export interface PlatformAdminTarget {
  readonly url: string;
  /**
   * `<host>:<port>/<database>`, plus ` (project <ref>)` on a Supabase shared pooler
   * host, where only the user name names the project; never the user (or its role),
   * the password or the query string.
   */
  readonly display: string;
}

const COMMANDS = ['grant', 'revoke', 'list'] as const;
type CommandName = (typeof COMMANDS)[number];

const APPLY_FLAG = '--apply';
const FLAG_PREFIX = '--';
/** The flags that take a value, and the field each one fills. */
const VALUE_FLAGS = {
  '--email': 'email',
  '--user-id': 'userId',
  '--reason': 'reason',
  '--operator': 'operator',
} as const;
type ValueFlag = keyof typeof VALUE_FLAGS;
type ValueField = (typeof VALUE_FLAGS)[ValueFlag];

export const PLATFORM_ADMIN_USAGE = [
  'usage:',
  '  admin:platform grant  (--email <address> | --user-id <uuid>) --reason <text> --operator <name> [--apply]',
  '  admin:platform revoke (--email <address> | --user-id <uuid>) --reason <text> --operator <name> [--apply]',
  '  admin:platform list',
  `${PLATFORM_ADMIN_URL_VARIABLE} names the target database; without --apply nothing is written.`,
].join('\n');

/**
 * Any 8-4-4-4-12 hex id, the shape the Postgres uuid type stores. Not `z.uuid()`: it
 * also checks the RFC 9562 version and variant bits, so it refuses ids that do exist,
 * such as the fixed seed user ids, and `revoke --user-id` could not remove such a row.
 */
const UUID_SCHEMA = z.guid();

function isCommandName(token: string): token is CommandName {
  return COMMANDS.some((command) => command === token);
}

function isValueFlag(token: string): token is ValueFlag {
  return Object.hasOwn(VALUE_FLAGS, token);
}

/** The trimmed value of a required flag; absent or blank is a usage error. */
function required(
  values: ReadonlyMap<ValueField, string>,
  field: ValueField,
  flag: string,
): string {
  const value = values.get(field)?.trim() ?? '';
  if (value === '') throw new PlatformAdminUsageError(`${flag} is required and must not be blank`);
  return value;
}

function readUserRef(values: ReadonlyMap<ValueField, string>): PlatformAdminUserRef {
  const hasEmail = values.has('email');
  const hasUserId = values.has('userId');
  if (hasEmail === hasUserId) {
    throw new PlatformAdminUsageError('pass exactly one of --email and --user-id');
  }
  if (hasEmail) return { email: required(values, 'email', '--email') };
  const userId = required(values, 'userId', '--user-id');
  if (!UUID_SCHEMA.safeParse(userId).success) {
    throw new PlatformAdminUsageError('--user-id must be a uuid');
  }
  return { userId };
}

/**
 * Parses the CLI arguments (without the node and script entries). Throws
 * `PlatformAdminUsageError` for an unknown command or flag, a repeated flag, a flag
 * without a value, a stray argument, a missing or blank required value, both or
 * neither of `--email` and `--user-id`, and a malformed uuid.
 */
export function parsePlatformAdminArgs(argv: readonly string[]): PlatformAdminCommand {
  const [command, ...rest] = argv;
  if (command === undefined || !isCommandName(command)) {
    throw new PlatformAdminUsageError('the command must be one of grant, revoke, list');
  }
  if (command === 'list') {
    if (rest.length > 0) throw new PlatformAdminUsageError('list takes no arguments');
    return { kind: 'list' };
  }

  const values = new Map<ValueField, string>();
  let apply = false;
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === undefined) break;
    if (token === APPLY_FLAG) {
      if (apply) throw new PlatformAdminUsageError(`${APPLY_FLAG} is given twice`);
      apply = true;
      continue;
    }
    if (!isValueFlag(token)) {
      throw new PlatformAdminUsageError(`unknown argument: ${token}`);
    }
    const field = VALUE_FLAGS[token];
    if (values.has(field)) throw new PlatformAdminUsageError(`${token} is given twice`);
    const value = rest[index + 1];
    if (value === undefined || value.startsWith(FLAG_PREFIX)) {
      throw new PlatformAdminUsageError(`${token} needs a value`);
    }
    values.set(field, value);
    index += 1;
  }

  return {
    kind: command,
    target: readUserRef(values),
    reason: required(values, 'reason', '--reason'),
    operator: required(values, 'operator', '--operator'),
    apply,
  };
}

const REDACTED = '***';

/** `value` percent-decoded, or null when it is not valid percent-encoding. */
function decodedOrNull(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

/**
 * `message` with the target URL's user name and password replaced, in their encoded
 * and decoded forms. For messages the CLI did not write itself (a driver error can
 * name the user, e.g. "password authentication failed for user ..."), so the output
 * never carries a credential.
 */
export function redactTargetCredentials(message: string, target: PlatformAdminTarget): string {
  const url = new URL(target.url);
  const secrets = new Set<string>();
  for (const raw of [url.username, url.password]) {
    if (raw === '') continue;
    secrets.add(raw);
    const decoded = decodedOrNull(raw);
    if (decoded !== null && decoded !== '') secrets.add(decoded);
  }
  // Longest first, so a secret that contains another is replaced whole.
  let redacted = message;
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    redacted = redacted.replaceAll(secret, REDACTED);
  }
  return redacted;
}

/** The host suffix of Supabase's shared poolers, compared in lower case. */
const SUPABASE_POOLER_HOST_SUFFIX = '.pooler.supabase.com';
/** A Supabase project ref: 20 lower-case letters and digits. */
const SUPABASE_PROJECT_REF = /^[a-z0-9]{20}$/;

/** Whether `hostname` is a Supabase shared pooler host, in any case, with or without a trailing dot. */
function isSupabasePoolerHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  const withoutTrailingDot = host.endsWith('.') ? host.slice(0, -1) : host;
  return withoutTrailingDot.endsWith(SUPABASE_POOLER_HOST_SUFFIX);
}

/**
 * The project ref of a Supabase shared pooler URL: the part after the last dot of the
 * decoded user name (`<role>.<project-ref>`), the only place the project is named on
 * that host. Refuses a user name without one; the message never echoes the user name.
 */
function poolerProjectRef(url: URL): string {
  const user = decodedOrNull(url.username) ?? '';
  const dot = user.lastIndexOf('.');
  const ref = dot === -1 ? '' : user.slice(dot + 1);
  if (!SUPABASE_PROJECT_REF.test(ref)) {
    throw new OperatorDatabaseUrlError(
      `${PLATFORM_ADMIN_URL_VARIABLE} points at a Supabase shared pooler, but its user name ` +
        'does not name the project; use the postgres.<project-ref> user name',
    );
  }
  return ref;
}

/** The decoded database name of `url`; empty when the URL names none. */
function databaseName(url: URL): string {
  try {
    return decodeURI(url.pathname.slice(1));
  } catch {
    throw new OperatorDatabaseUrlError(`${PLATFORM_ADMIN_URL_VARIABLE} is not a valid URL`);
  }
}

/**
 * Reads the target database from `env[PLATFORM_ADMIN_DATABASE_URL]` and nothing else:
 * DATABASE_URL and DIRECT_URL never stand in. Throws `OperatorDatabaseUrlError`
 * (naming the variable, never the URL) when it is unset, empty, unparsable, not a
 * postgres URL, missing its host, port or database name, overrides its authority or
 * credentials in the query string, points at the transaction pooler (the grant runs
 * an interactive transaction), or points at a Supabase shared pooler with a user name
 * that does not end in a project ref.
 */
export function readPlatformAdminTarget(
  env: Readonly<Record<string, string | undefined>>,
): PlatformAdminTarget {
  // Every check runs on this one parsed URL, and the connection string is built from it.
  const url = parseOperatorDatabaseUrl(
    PLATFORM_ADMIN_URL_VARIABLE,
    env[PLATFORM_ADMIN_URL_VARIABLE],
  );
  assertAuthorityNamesTheServer(PLATFORM_ADMIN_URL_VARIABLE, url);
  if (isTransactionPoolerUrl(url)) {
    throw new OperatorDatabaseUrlError(
      `${PLATFORM_ADMIN_URL_VARIABLE} points at the transaction pooler (port ` +
        `${TRANSACTION_POOLER_PORT} or ${PGBOUNCER_PARAM}=${PGBOUNCER_ON}), which cannot run ` +
        'the interactive transaction a grant or revoke needs; use the direct connection or ' +
        'the session pooler',
    );
  }
  // pg falls back to PGDATABASE (or the user name) without one, so the label would lie.
  const database = databaseName(url);
  if (database === '') {
    throw new OperatorDatabaseUrlError(`${PLATFORM_ADMIN_URL_VARIABLE} must name its database`);
  }
  const hostLine = `${url.hostname}:${url.port}/${database}`;
  // A shared pooler host is the same for every project; only the ref tells them apart.
  const display = isSupabasePoolerHost(url.hostname)
    ? `${hostLine} (project ${poolerProjectRef(url)})`
    : hostLine;
  return { url: url.toString(), display };
}
