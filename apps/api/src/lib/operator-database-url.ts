/**
 * Connection URL checks shared by the operator scripts (`apps/api/scripts/`). Each
 * script takes its database from ONE named variable, with no fallback to another; most
 * name their own variable and read no .env file, while `rotate-encryption-key.ts` uses
 * the runtime's DATABASE_URL. Each check names the variable and never echoes the URL,
 * its user, its password or a query parameter value.
 *
 * Pure: imports nothing, so a script can load it before it assigns DATABASE_URL
 * and only then imports @pazarsync/db (which builds its pool when it loads).
 */

/** The URL schemes of a Postgres connection string. */
const POSTGRES_PROTOCOLS: ReadonlySet<string> = new Set(['postgres:', 'postgresql:']);
/**
 * Query parameters pg (or libpq) reads in place of the URL's host, port, user or
 * password, compared on the decoded name in any letter case. A `user` or `password`
 * there would also slip past the credential redaction, which reads the URL's own.
 */
const AUTHORITY_OVERRIDE_PARAMS: ReadonlySet<string> = new Set([
  'host',
  'hostaddr',
  'port',
  'user',
  'password',
]);
/** Marks a percent-encoded character, which pg decodes in the host but `new URL` keeps. */
const PERCENT_ENCODING_MARK = '%';
/** The port of Supabase's transaction pooler. */
export const TRANSACTION_POOLER_PORT = '6543';
/** The query parameter that marks a pgbouncer (transaction pooler) URL, compared in any case. */
export const PGBOUNCER_PARAM = 'pgbouncer';
export const PGBOUNCER_ON = 'true';

/** A refused operator connection URL. The message names the variable, never the URL. */
export class OperatorDatabaseUrlError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperatorDatabaseUrlError';
  }
}

/**
 * The parsed value of `variable`; unset, empty or unparsable is fatal, naming the
 * variable only. The parse error is not attached as `cause`: Node's invalid-URL error
 * carries the raw input, password included.
 */
export function parseOperatorDatabaseUrl(variable: string, raw: string | undefined): URL {
  if (raw === undefined || raw === '') {
    throw new OperatorDatabaseUrlError(
      `${variable} is not set; pass the direct or session connection string in it`,
    );
  }
  try {
    return new URL(raw);
  } catch {
    throw new OperatorDatabaseUrlError(`${variable} is not a valid URL`);
  }
}

/**
 * Refuses a URL whose server or credentials pg would not take from its authority:
 * another scheme, an empty host or port (pg falls back to PGHOST and PGPORT), a
 * percent-encoded host (`new URL` keeps `%2E` in a postgresql: host while pg decodes
 * it, so a host check here would read another name than the one pg dials), or a
 * `host`, `hostaddr`, `port`, `user` or `password` query parameter in any letter case
 * (pg reads those in place of the authority). The error names the canonical
 * parameter, never its value or the URL.
 */
export function assertAuthorityNamesTheServer(variable: string, url: URL): void {
  if (!POSTGRES_PROTOCOLS.has(url.protocol)) {
    throw new OperatorDatabaseUrlError(`${variable} is not a postgres:// or postgresql:// URL`);
  }
  if (url.hostname === '' || url.port === '') {
    throw new OperatorDatabaseUrlError(`${variable} must name both its host and its port`);
  }
  if (url.hostname.includes(PERCENT_ENCODING_MARK)) {
    throw new OperatorDatabaseUrlError(`${variable} must spell its host without percent-encoding`);
  }
  for (const name of url.searchParams.keys()) {
    const canonical = name.toLowerCase();
    if (AUTHORITY_OVERRIDE_PARAMS.has(canonical)) {
      throw new OperatorDatabaseUrlError(
        `${variable} carries the "${canonical}" query parameter, which overrides ` +
          'the host, port, user or password of the URL; remove it',
      );
    }
  }
}

/** Whether `url` goes through the transaction pooler: port 6543, or `pgbouncer=true` in any case. */
export function isTransactionPoolerUrl(url: URL): boolean {
  if (url.port === TRANSACTION_POOLER_PORT) return true;
  for (const [name, value] of url.searchParams) {
    if (name.toLowerCase() === PGBOUNCER_PARAM && value.toLowerCase() === PGBOUNCER_ON) {
      return true;
    }
  }
  return false;
}

/** The database an operator script writes to: the connection string and a credential-free label. */
export interface OperatorDatabaseTarget {
  readonly url: string;
  /**
   * `<host>:<port>/<database>`, plus ` (project <ref>)` on a Supabase shared pooler
   * host, where only the user name names the project; never the user (or its role),
   * the password or the query string.
   */
  readonly display: string;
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
export function redactTargetCredentials(message: string, target: OperatorDatabaseTarget): string {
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
function poolerProjectRef(variable: string, url: URL): string {
  const user = decodedOrNull(url.username) ?? '';
  const dot = user.lastIndexOf('.');
  const ref = dot === -1 ? '' : user.slice(dot + 1);
  if (!SUPABASE_PROJECT_REF.test(ref)) {
    throw new OperatorDatabaseUrlError(
      `${variable} points at a Supabase shared pooler, but its user name ` +
        'does not name the project; use the postgres.<project-ref> user name',
    );
  }
  return ref;
}

/** The decoded database name of `url`; empty when the URL names none. */
function databaseName(variable: string, url: URL): string {
  try {
    return decodeURI(url.pathname.slice(1));
  } catch {
    throw new OperatorDatabaseUrlError(`${variable} is not a valid URL`);
  }
}

/**
 * The target of a URL that passed `assertAuthorityNamesTheServer`. Refuses one that names
 * no database, and a Supabase shared pooler URL whose user name does not end in a project
 * ref: the label could not tell the operator which database the script writes to.
 */
export function describeOperatorTarget(variable: string, url: URL): OperatorDatabaseTarget {
  // pg falls back to PGDATABASE (or the user name) without one, so the label would lie.
  const database = databaseName(variable, url);
  if (database === '') {
    throw new OperatorDatabaseUrlError(`${variable} must name its database`);
  }
  const hostLine = `${url.hostname}:${url.port}/${database}`;
  // A shared pooler host is the same for every project; only the ref tells them apart.
  const display = isSupabasePoolerHost(url.hostname)
    ? `${hostLine} (project ${poolerProjectRef(variable, url)})`
    : hostLine;
  return { url: url.toString(), display };
}
