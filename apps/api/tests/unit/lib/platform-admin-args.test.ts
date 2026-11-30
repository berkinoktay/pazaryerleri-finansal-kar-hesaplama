/**
 * Platform admin CLI: argv parser and target database reader (plan A PR-4, T5;
 * invariant S12, review focus R13 and R16).
 *
 * The parser makes a dry run the default (`--apply` is the only way to write).
 * The target reader takes the connection from PLATFORM_ADMIN_DATABASE_URL only,
 * never from DATABASE_URL or DIRECT_URL, and never echoes credentials.
 */

import { randomUUID } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import { OperatorDatabaseUrlError } from '@/lib/operator-database-url';
import {
  parsePlatformAdminArgs,
  PLATFORM_ADMIN_URL_VARIABLE,
  PlatformAdminUsageError,
  readPlatformAdminTarget,
  redactTargetCredentials,
} from '@/lib/platform-admin-args';

const EMAIL = 'admin-candidate@test.local';
const REASON = 'first platform admin';
const OPERATOR = 'ops-cli';

const SECRET_USER = 'secret_user';
const SECRET_PASSWORD = 's3cr3t-pass';
const SECRET_QUERY_VALUE = 'leak-check-value';
const HOST = 'db.example.test';
const PORT = '5432';
const DATABASE = 'pazarsync_target';
const CREDENTIALS = `${SECRET_USER}:${SECRET_PASSWORD}`;
const QUERY = `sslmode=require&application_name=${SECRET_QUERY_VALUE}`;
const VALID_URL = `postgresql://${CREDENTIALS}@${HOST}:${PORT}/${DATABASE}?${QUERY}`;
const OVERRIDE_VALUE = 'override-check-value';

// Supabase shared session pooler: the user name is `<role>.<project-ref>`.
const POOLER_HOST = 'aws-0-eu-central-1.pooler.supabase.com';
const REF_A = 'abcdefghij0123456789';
const REF_B = 'zyxwvutsrq9876543210';
const BAD_REF_SHORT = 'abcdefghij012345678';
const BAD_REF_SYMBOL = 'abcdefghij012345678-';

function poolerUrl(host: string, user: string): string {
  return `postgresql://${user}:${SECRET_PASSWORD}@${host}:${PORT}/${DATABASE}?${QUERY}`;
}

function grantArgs(...extra: string[]): string[] {
  return ['grant', '--email', EMAIL, '--reason', REASON, '--operator', OPERATOR, ...extra];
}

/** The message of the error `fn` throws; fails the test when it does not throw. */
function thrownMessage(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    if (err instanceof Error) return err.message;
    throw new Error('threw a non-Error value');
  }
  throw new Error('expected a throw');
}

function targetEnv(url: string | undefined): Record<string, string | undefined> {
  return { [PLATFORM_ADMIN_URL_VARIABLE]: url };
}

describe('parsePlatformAdminArgs', () => {
  it('grant without --apply is a dry run', () => {
    expect(parsePlatformAdminArgs(grantArgs())).toEqual({
      kind: 'grant',
      target: { email: EMAIL },
      reason: REASON,
      operator: OPERATOR,
      apply: false,
    });
    expect(parsePlatformAdminArgs(grantArgs('--apply'))).toMatchObject({
      kind: 'grant',
      apply: true,
    });
  });

  it('parses revoke by --user-id', () => {
    const userId = randomUUID();
    expect(
      parsePlatformAdminArgs([
        'revoke',
        '--user-id',
        userId,
        '--reason',
        REASON,
        '--operator',
        OPERATOR,
        '--apply',
      ]),
    ).toEqual({
      kind: 'revoke',
      target: { userId },
      reason: REASON,
      operator: OPERATOR,
      apply: true,
    });
  });

  it('requires exactly one of --email and --user-id', () => {
    const base = ['--reason', REASON, '--operator', OPERATOR];
    expect(() => parsePlatformAdminArgs(['grant', ...base])).toThrow(PlatformAdminUsageError);
    expect(() =>
      parsePlatformAdminArgs(['revoke', '--email', EMAIL, '--user-id', randomUUID(), ...base]),
    ).toThrow(PlatformAdminUsageError);
  });

  it('requires a non-blank --reason and --operator for grant and revoke', () => {
    for (const kind of ['grant', 'revoke']) {
      expect(() =>
        parsePlatformAdminArgs([kind, '--email', EMAIL, '--operator', OPERATOR]),
      ).toThrow(PlatformAdminUsageError);
      expect(() =>
        parsePlatformAdminArgs([kind, '--email', EMAIL, '--reason', '   ', '--operator', OPERATOR]),
      ).toThrow(PlatformAdminUsageError);
      expect(() => parsePlatformAdminArgs([kind, '--email', EMAIL, '--reason', REASON])).toThrow(
        PlatformAdminUsageError,
      );
      expect(() =>
        parsePlatformAdminArgs([kind, '--email', EMAIL, '--reason', REASON, '--operator', ' \t ']),
      ).toThrow(PlatformAdminUsageError);
    }
  });

  it('trims --operator, --reason and --email', () => {
    expect(
      parsePlatformAdminArgs([
        'grant',
        '--email',
        `  ${EMAIL} `,
        '--reason',
        `  ${REASON}  `,
        '--operator',
        `  ${OPERATOR}  `,
      ]),
    ).toEqual({
      kind: 'grant',
      target: { email: EMAIL },
      reason: REASON,
      operator: OPERATOR,
      apply: false,
    });
  });

  it('rejects an unknown command or flag', () => {
    expect(() => parsePlatformAdminArgs([])).toThrow(PlatformAdminUsageError);
    expect(() => parsePlatformAdminArgs(['promote', '--email', EMAIL])).toThrow(
      PlatformAdminUsageError,
    );
    expect(() => parsePlatformAdminArgs(grantArgs('--force'))).toThrow(PlatformAdminUsageError);
    expect(() => parsePlatformAdminArgs(grantArgs('stray'))).toThrow(PlatformAdminUsageError);
    // The `--flag=value` form is not part of the grammar.
    expect(() =>
      parsePlatformAdminArgs([
        'grant',
        `--email=${EMAIL}`,
        '--reason',
        REASON,
        '--operator',
        OPERATOR,
      ]),
    ).toThrow(PlatformAdminUsageError);
  });

  it('rejects a flag given twice or without a value', () => {
    expect(() => parsePlatformAdminArgs(grantArgs('--apply', '--apply'))).toThrow(
      PlatformAdminUsageError,
    );
    expect(() => parsePlatformAdminArgs(grantArgs('--reason', 'second reason'))).toThrow(
      PlatformAdminUsageError,
    );
    expect(() =>
      parsePlatformAdminArgs(['grant', '--email', '--reason', REASON, '--operator', OPERATOR]),
    ).toThrow(PlatformAdminUsageError);
    expect(() =>
      parsePlatformAdminArgs(['grant', '--email', EMAIL, '--reason', REASON, '--operator']),
    ).toThrow(PlatformAdminUsageError);
  });

  it('rejects a malformed uuid', () => {
    const base = ['--reason', REASON, '--operator', OPERATOR];
    expect(() => parsePlatformAdminArgs(['revoke', '--user-id', 'not-a-uuid', ...base])).toThrow(
      PlatformAdminUsageError,
    );
    expect(() =>
      parsePlatformAdminArgs(['grant', '--user-id', `${randomUUID()}x`, ...base]),
    ).toThrow(PlatformAdminUsageError);
  });

  it('accepts any 8-4-4-4-12 hex id Postgres stores, like the seed user ids', () => {
    // The seed users (packages/db/prisma/seed.ts) carry fixed ids whose version and
    // variant bits are not RFC 9562 ones; Postgres stores them, and `list` prints them,
    // so revoke by --user-id must take them.
    const userId = '00000000-0000-0000-0000-000000000001';
    const args = ['revoke', '--user-id', userId, '--reason', REASON, '--operator', OPERATOR];
    expect(() => parsePlatformAdminArgs(args)).not.toThrow();
    expect(parsePlatformAdminArgs(args)).toEqual({
      kind: 'revoke',
      target: { userId },
      reason: REASON,
      operator: OPERATOR,
      apply: false,
    });
  });

  it('list takes no target', () => {
    expect(parsePlatformAdminArgs(['list'])).toEqual({ kind: 'list' });
    expect(() => parsePlatformAdminArgs(['list', '--email', EMAIL])).toThrow(
      PlatformAdminUsageError,
    );
    expect(() => parsePlatformAdminArgs(['list', '--apply'])).toThrow(PlatformAdminUsageError);
  });
});

describe('readPlatformAdminTarget', () => {
  it('refuses to run without the explicit target', () => {
    expect(() => readPlatformAdminTarget({})).toThrow(OperatorDatabaseUrlError);
    expect(() => readPlatformAdminTarget({})).toThrow(PLATFORM_ADMIN_URL_VARIABLE);
    expect(() => readPlatformAdminTarget(targetEnv(''))).toThrow(PLATFORM_ADMIN_URL_VARIABLE);
    expect(() => readPlatformAdminTarget(targetEnv(undefined))).toThrow(
      PLATFORM_ADMIN_URL_VARIABLE,
    );
  });

  it('ignores DATABASE_URL and DIRECT_URL', () => {
    expect(() =>
      readPlatformAdminTarget({ DATABASE_URL: VALID_URL, DIRECT_URL: VALID_URL }),
    ).toThrow(PLATFORM_ADMIN_URL_VARIABLE);
  });

  it('refuses an unparsable URL and one with an empty host or port', () => {
    const refused = [
      'not a url',
      `mysql://${CREDENTIALS}@${HOST}:${PORT}/${DATABASE}?${QUERY}`,
      `postgresql:///${DATABASE}?${QUERY}`,
      `postgresql://${CREDENTIALS}@${HOST}/${DATABASE}?${QUERY}`,
      `postgresql://${CREDENTIALS}@:${PORT}/${DATABASE}?${QUERY}`,
      // pg decodes %2E to a dot and dials the pooler; new URL keeps it, so a host
      // suffix check would not see the pooler.
      `postgresql://${CREDENTIALS}@aws-0-eu-central-1.pooler.supabase%2Ecom:${PORT}/${DATABASE}?${QUERY}`,
    ];
    for (const url of refused) {
      expect(() => readPlatformAdminTarget(targetEnv(url))).toThrow(OperatorDatabaseUrlError);
      expect(() => readPlatformAdminTarget(targetEnv(url))).toThrow(PLATFORM_ADMIN_URL_VARIABLE);
    }
  });

  it('refuses a query parameter that overrides the host or port', () => {
    for (const param of ['host', 'HostAddr', 'PORT']) {
      const url = `${VALID_URL}&${param}=elsewhere.example.test`;
      expect(() => readPlatformAdminTarget(targetEnv(url))).toThrow(OperatorDatabaseUrlError);
    }
  });

  it('refuses a user or password query parameter, in any letter case', () => {
    // pg reads both in place of the URL's credentials: they would bypass the CLI's
    // credential redaction and override the user name that names the project.
    const base = `postgresql://${CREDENTIALS}@${HOST}:${PORT}/${DATABASE}`;
    const cases = [
      { url: `${base}?user=${OVERRIDE_VALUE}`, canonical: 'user' },
      { url: `${base}?password=${OVERRIDE_VALUE}`, canonical: 'password' },
      { url: `${base}?USER=${OVERRIDE_VALUE}`, canonical: 'user' },
      { url: `${VALID_URL}&PassWord=${OVERRIDE_VALUE}`, canonical: 'password' },
    ];
    for (const { url, canonical } of cases) {
      expect(() => readPlatformAdminTarget(targetEnv(url))).toThrow(OperatorDatabaseUrlError);
      const message = thrownMessage(() => readPlatformAdminTarget(targetEnv(url)));
      expect(message).toContain(PLATFORM_ADMIN_URL_VARIABLE);
      expect(message).toContain(`"${canonical}"`);
      expect(message).not.toContain(OVERRIDE_VALUE);
      expect(message).not.toContain(SECRET_USER);
      expect(message).not.toContain(SECRET_PASSWORD);
    }
  });

  it('names the Supabase project on the session pooler', () => {
    // On the shared pooler the project ref lives only in the user name, so the host
    // line alone cannot tell two projects apart.
    const targetA = readPlatformAdminTarget(
      targetEnv(poolerUrl(POOLER_HOST, `${SECRET_USER}.${REF_A}`)),
    );
    const targetB = readPlatformAdminTarget(
      targetEnv(poolerUrl(POOLER_HOST, `${SECRET_USER}.${REF_B}`)),
    );

    expect(targetA.display).toBe(`${POOLER_HOST}:${PORT}/${DATABASE} (project ${REF_A})`);
    expect(targetB.display).toBe(`${POOLER_HOST}:${PORT}/${DATABASE} (project ${REF_B})`);
    expect(targetA.display).not.toBe(targetB.display);

    // DNS names are case-insensitive, and a trailing dot names the same host.
    for (const host of [POOLER_HOST.toUpperCase(), `${POOLER_HOST}.`]) {
      const target = readPlatformAdminTarget(targetEnv(poolerUrl(host, `${SECRET_USER}.${REF_A}`)));
      expect(target.display).toBe(`${host}:${PORT}/${DATABASE} (project ${REF_A})`);
    }

    // A percent-encoded user name is read decoded, as pg sends it.
    const encoded = readPlatformAdminTarget(
      targetEnv(poolerUrl(POOLER_HOST, `${SECRET_USER}%2E${REF_B}`)),
    );
    expect(encoded.display).toBe(`${POOLER_HOST}:${PORT}/${DATABASE} (project ${REF_B})`);
  });

  it('keeps the host line of a host that already names the project', () => {
    const direct = `postgresql://${SECRET_USER}:${SECRET_PASSWORD}@db.${REF_A}.supabase.co:${PORT}/${DATABASE}`;
    expect(readPlatformAdminTarget(targetEnv(direct)).display).toBe(
      `db.${REF_A}.supabase.co:${PORT}/${DATABASE}`,
    );
  });

  it('refuses a session pooler URL whose user name carries no valid project ref', () => {
    const refusedUsers = [
      // No dot at all, also when the whole name looks like a ref.
      SECRET_USER,
      REF_A,
      `${SECRET_USER}.`,
      `${SECRET_USER}.${BAD_REF_SHORT}`,
      `${SECRET_USER}.${REF_A}x`,
      `${SECRET_USER}.${REF_A.toUpperCase()}`,
      `${SECRET_USER}.${BAD_REF_SYMBOL}`,
    ];
    const hosts = [POOLER_HOST, POOLER_HOST.toUpperCase(), `${POOLER_HOST}.`];
    for (const host of hosts) {
      for (const user of refusedUsers) {
        const url = poolerUrl(host, user);
        expect(() => readPlatformAdminTarget(targetEnv(url))).toThrow(OperatorDatabaseUrlError);
        const message = thrownMessage(() => readPlatformAdminTarget(targetEnv(url)));
        expect(message).toContain(PLATFORM_ADMIN_URL_VARIABLE);
        expect(message).toContain('postgres.<project-ref>');
        expect(message).not.toContain(SECRET_USER);
        expect(message).not.toContain(SECRET_PASSWORD);
        expect(message).not.toContain(host);
        for (const candidate of [REF_A, BAD_REF_SHORT, BAD_REF_SYMBOL]) {
          expect(message).not.toContain(candidate);
        }
      }
    }
  });

  it('the session pooler line never carries the password or the role', () => {
    const user = `${SECRET_USER}.${REF_A}`;
    const target = readPlatformAdminTarget(targetEnv(poolerUrl(POOLER_HOST, user)));

    expect(target.display).not.toContain(SECRET_USER);
    expect(target.display).not.toContain(user);
    expect(target.display).not.toContain(SECRET_PASSWORD);
    expect(target.display).not.toContain(SECRET_QUERY_VALUE);
  });

  it('refuses the transaction pooler', () => {
    const viaPort = `postgresql://${CREDENTIALS}@${HOST}:6543/${DATABASE}?${QUERY}`;
    const viaParam = `${VALID_URL}&PgBouncer=TRUE`;
    for (const url of [viaPort, viaParam]) {
      expect(() => readPlatformAdminTarget(targetEnv(url))).toThrow(OperatorDatabaseUrlError);
      expect(() => readPlatformAdminTarget(targetEnv(url))).toThrow(/transaction pooler/);
    }
  });

  it('refuses a URL that names no database', () => {
    // pg would fall back to PGDATABASE or the user name, so the target line would lie.
    for (const url of [
      `postgresql://${CREDENTIALS}@${HOST}:${PORT}?${QUERY}`,
      `postgresql://${CREDENTIALS}@${HOST}:${PORT}/?${QUERY}`,
    ]) {
      expect(() => readPlatformAdminTarget(targetEnv(url))).toThrow(OperatorDatabaseUrlError);
    }
  });

  it('prints host and database, never credentials', () => {
    const target = readPlatformAdminTarget(targetEnv(VALID_URL));
    expect(target.display).toBe(`${HOST}:${PORT}/${DATABASE}`);
    expect(target.display).not.toContain(SECRET_USER);
    expect(target.display).not.toContain(SECRET_PASSWORD);
    expect(target.display).not.toContain(SECRET_QUERY_VALUE);
    // The connection string itself still carries what pg needs.
    expect(new URL(target.url).password).toBe(SECRET_PASSWORD);

    const refusedMessages = [
      // An out-of-range port makes the URL unparsable.
      thrownMessage(() =>
        readPlatformAdminTarget(
          targetEnv(`postgresql://${CREDENTIALS}@${HOST}:99999/${DATABASE}?${QUERY}`),
        ),
      ),
      thrownMessage(() =>
        readPlatformAdminTarget(
          targetEnv(`http://${CREDENTIALS}@${HOST}:${PORT}/${DATABASE}?${QUERY}`),
        ),
      ),
      thrownMessage(() =>
        readPlatformAdminTarget(
          targetEnv(`postgresql://${CREDENTIALS}@${HOST}/${DATABASE}?${QUERY}`),
        ),
      ),
      thrownMessage(() => readPlatformAdminTarget(targetEnv(`${VALID_URL}&host=elsewhere`))),
      thrownMessage(() => readPlatformAdminTarget(targetEnv(`${VALID_URL}&pgbouncer=true`))),
      thrownMessage(() =>
        readPlatformAdminTarget(targetEnv(`postgresql://${CREDENTIALS}@${HOST}:${PORT}/?${QUERY}`)),
      ),
    ];
    for (const message of refusedMessages) {
      expect(message).toContain(PLATFORM_ADMIN_URL_VARIABLE);
      expect(message).not.toContain(SECRET_USER);
      expect(message).not.toContain(SECRET_PASSWORD);
      expect(message).not.toContain(SECRET_QUERY_VALUE);
      expect(message).not.toContain(HOST);
    }
  });
});

describe('redactTargetCredentials', () => {
  it("removes the target's user and password from a driver error message", () => {
    const target = readPlatformAdminTarget(targetEnv(VALID_URL));
    const message = `password authentication failed for user "${SECRET_USER}" (${SECRET_PASSWORD})`;

    const redacted = redactTargetCredentials(message, target);

    expect(redacted).not.toContain(SECRET_USER);
    expect(redacted).not.toContain(SECRET_PASSWORD);
    expect(redacted).toContain('password authentication failed for user');
  });

  it('removes the decoded and the percent-encoded forms', () => {
    const target = readPlatformAdminTarget(
      targetEnv(`postgresql://ops%40team:p%2Fss%3Aword@${HOST}:${PORT}/${DATABASE}`),
    );
    const message = 'user ops@team or ops%40team with p/ss:word or p%2Fss%3Aword';

    const redacted = redactTargetCredentials(message, target);

    for (const secret of ['ops@team', 'ops%40team', 'p/ss:word', 'p%2Fss%3Aword']) {
      expect(redacted).not.toContain(secret);
    }
  });

  it('leaves a message without credentials unchanged', () => {
    const target = readPlatformAdminTarget(targetEnv(VALID_URL));
    expect(redactTargetCredentials('relation "platform_admins" does not exist', target)).toBe(
      'relation "platform_admins" does not exist',
    );
  });
});
