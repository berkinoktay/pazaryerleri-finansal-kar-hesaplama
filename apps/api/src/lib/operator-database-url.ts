/**
 * Connection URL checks shared by the operator scripts (`apps/api/scripts/`) that
 * take their database from ONE named variable and nothing else: never a fallback
 * to DATABASE_URL or DIRECT_URL, never a .env file. Each check names the variable
 * and never echoes the URL, its user, its password or a query parameter value.
 *
 * Pure: imports nothing, so a script can load it before it assigns DATABASE_URL
 * and only then imports @pazarsync/db (which builds its pool when it loads).
 */

/** The URL schemes of a Postgres connection string. */
const POSTGRES_PROTOCOLS: ReadonlySet<string> = new Set(['postgres:', 'postgresql:']);
/**
 * Query parameters pg (or libpq) reads in place of the URL's host or port, compared on
 * the decoded name in any letter case.
 */
const AUTHORITY_OVERRIDE_PARAMS: ReadonlySet<string> = new Set(['host', 'hostaddr', 'port']);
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
 * Refuses a URL whose server pg would not take from its authority: another scheme, an
 * empty host or port (pg falls back to PGHOST and PGPORT), or a `host`, `hostaddr` or
 * `port` query parameter in any letter case (pg reads those in place of the authority).
 * The error names the canonical parameter, never its value or the URL.
 */
export function assertAuthorityNamesTheServer(variable: string, url: URL): void {
  if (!POSTGRES_PROTOCOLS.has(url.protocol)) {
    throw new OperatorDatabaseUrlError(`${variable} is not a postgres:// or postgresql:// URL`);
  }
  if (url.hostname === '' || url.port === '') {
    throw new OperatorDatabaseUrlError(`${variable} must name both its host and its port`);
  }
  for (const name of url.searchParams.keys()) {
    const canonical = name.toLowerCase();
    if (AUTHORITY_OVERRIDE_PARAMS.has(canonical)) {
      throw new OperatorDatabaseUrlError(
        `${variable} carries the "${canonical}" query parameter, which overrides ` +
          'the host or port of the URL; remove it',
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
