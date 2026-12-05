import { isPrismaKnownRequestError, mapPrismaError, syncLog } from '@pazarsync/sync-core';

import { COST_WRITE_BUSY_RETRY_AFTER_SECONDS } from '../config/cost-write-limits';
import { IMPORT_BUSY_RETRY_AFTER_SECONDS } from '../config/workbook-limits';
import { CostWriteBusyError, ImportBusyError } from './errors';
import {
  DEADLOCK_DETECTED_SQLSTATE,
  LOCK_NOT_AVAILABLE_SQLSTATE,
  postgresSqlState,
} from './postgres-sql-state';

/**
 * Prisma codes meaning the database could not give the transaction a slot in
 * time: P2028 (transaction API error, e.g. the transaction could not start
 * within `maxWait` or ran past `timeout`) and P2024 (timed out waiting for a
 * connection from the pool). Both are capacity problems, not bad input, so
 * they surface as a retryable 503 instead of a 500.
 */
const BUSY_PRISMA_CODES: ReadonlySet<string> = new Set(['P2028', 'P2024']);

/**
 * The finite numeric fields of a Prisma error's `meta` (e.g. P2028's `timeout`
 * and `timeTaken`). Strings are dropped on purpose so no message text reaches
 * the log. Takes `unknown` because the runtime value is not guaranteed to match
 * the declared type.
 */
function numericMetaFields(meta: unknown): Record<string, number> {
  const fields: Record<string, number> = {};
  if (typeof meta !== 'object' || meta === null) return fields;
  for (const [key, value] of Object.entries(meta)) {
    if (typeof value === 'number' && Number.isFinite(value)) fields[key] = value;
  }
  return fields;
}

/**
 * Catch-side mapper for import transactions. Transaction timeouts and pool
 * waits become `ImportBusyError` (503 + Retry-After) after a warning carrying
 * the Prisma code and the numeric timing hints, so a recurring timeout shows up
 * in the logs instead of hiding behind retryable 503s. Everything else goes
 * through `mapPrismaError`, which maps the known Prisma codes or rethrows the
 * original error untouched.
 *
 *   try { await prisma.$transaction(fn, IMPORT_TX_OPTIONS) } catch (err) { mapTransactionError(err); }
 */
export function mapTransactionError(err: unknown): never {
  if (isPrismaKnownRequestError(err) && BUSY_PRISMA_CODES.has(err.code)) {
    syncLog.warn('import.transaction-busy', {
      prismaCode: err.code,
      numericMeta: numericMetaFields(err.meta),
    });
    throw new ImportBusyError(IMPORT_BUSY_RETRY_AFTER_SECONDS);
  }
  mapPrismaError(err);
}

/**
 * SQLSTATEs of a lock conflict a retry can clear: a lock wait that passed the
 * transaction's `lock_timeout`, or a deadlock Postgres broke by aborting the transaction.
 */
const LOCK_CONFLICT_SQLSTATES: ReadonlySet<string> = new Set([
  LOCK_NOT_AVAILABLE_SQLSTATE,
  DEADLOCK_DETECTED_SQLSTATE,
]);

/** The SQLSTATE of `err` when it is a lock conflict (`LOCK_CONFLICT_SQLSTATES`), else null. */
function lockConflictSqlState(err: unknown): string | null {
  const sqlState = postgresSqlState(err);
  return sqlState !== null && LOCK_CONFLICT_SQLSTATES.has(sqlState) ? sqlState : null;
}

/** The Prisma code of `err` when it is a capacity failure (`BUSY_PRISMA_CODES`), else null. */
function busyPrismaCode(err: unknown): string | null {
  return isPrismaKnownRequestError(err) && BUSY_PRISMA_CODES.has(err.code) ? err.code : null;
}

/**
 * True when a retry can clear `err`: a lock conflict (SQLSTATE 55P03 or 40P01, also
 * under a Prisma error) or a capacity failure (Prisma P2028 or P2024). The lock
 * conflict is checked first, so a Prisma error that wraps one is classified by its
 * SQLSTATE.
 */
export function isRetryableTransactionFailure(err: unknown): boolean {
  return lockConflictSqlState(err) !== null || busyPrismaCode(err) !== null;
}

/**
 * `mapTransactionError` for a transaction whose row lock waits are bounded by
 * `lock_timeout` and whose row locks can meet another writer's in the other order: a
 * lock wait past the bound (55P03) or a broken deadlock (40P01) becomes the retryable
 * `ImportBusyError` (503 + Retry-After) after a warning carrying only the SQLSTATE (the
 * driver's message can name rows). Everything else goes to `mapTransactionError`, so a
 * transaction or pool timeout is still a 503 and a domain error passes through untouched.
 * Together the two branches answer exactly `isRetryableTransactionFailure` with a 503.
 *
 *   try { await prisma.$transaction(fn, IMPORT_TX_OPTIONS) } catch (err) { mapLockConflictTransactionError(err); }
 */
export function mapLockConflictTransactionError(err: unknown): never {
  const sqlState = lockConflictSqlState(err);
  if (sqlState !== null) {
    syncLog.warn('import.lock-conflict', { sqlState });
    throw new ImportBusyError(IMPORT_BUSY_RETRY_AFTER_SECONDS);
  }
  mapTransactionError(err);
}

/** The `meta` of a Prisma known request error, else undefined. */
function readMeta(err: unknown): unknown {
  return isPrismaKnownRequestError(err) ? err.meta : undefined;
}

/**
 * Catch-side guard for the seller cost writes (`runStoreCostWrite`): a failure a retry
 * can clear (`isRetryableTransactionFailure`) becomes `CostWriteBusyError` (503 +
 * Retry-After) after a warning carrying only the SQLSTATE, or the Prisma code with its
 * numeric timing hints so a recurring transaction timeout stays visible in the logs (the
 * driver's message can name rows, so no message text is logged). Any other error returns untouched, so the caller
 * rethrows the same instance and the service-level catches keep working.
 *
 *   catch (err) { throwIfCostWriteBusy(err); throw err; }
 */
export function throwIfCostWriteBusy(err: unknown): void {
  if (!isRetryableTransactionFailure(err)) return;
  const sqlState = lockConflictSqlState(err);
  syncLog.warn(
    'cost-write.busy',
    sqlState !== null
      ? { sqlState }
      : { prismaCode: busyPrismaCode(err), numericMeta: numericMetaFields(readMeta(err)) },
  );
  throw new CostWriteBusyError(COST_WRITE_BUSY_RETRY_AFTER_SECONDS);
}

/**
 * Where Prisma 7 + `@prisma/adapter-pg` put the violated columns of a P2002.
 * There is no classic `meta.target`; the adapter's converted driver error sits
 * under `meta.driverAdapterError` and carries the columns on its `cause`.
 */
const UNIQUE_VIOLATION_FIELDS_PATH = [
  'meta',
  'driverAdapterError',
  'cause',
  'constraint',
  'fields',
] as const;

/** Walks `path` through nested objects; undefined as soon as a step is not an object. */
function readPath(value: unknown, path: readonly string[]): unknown {
  let current: unknown = value;
  for (const key of path) {
    if (typeof current !== 'object' || current === null) return undefined;
    current = Reflect.get(current, key);
  }
  return current;
}

/**
 * True when `err` is a unique-constraint violation (P2002) on `column`.
 *
 * Shape measured against Postgres with Prisma 7.8 + `@prisma/adapter-pg` 7.8 and
 * pinned by `tests/integration/services/tariff-week-unique-violation.test.ts`
 * (identical inside and outside an interactive transaction):
 *
 *   err.code === 'P2002'
 *   err.meta.modelName === 'CommissionTariff'
 *   err.meta.driverAdapterError.cause === {
 *     originalCode: '23505',
 *     originalMessage: 'duplicate key value violates unique constraint "<index name>"',
 *     kind: 'UniqueConstraintViolation',
 *     constraint: { fields: ['store_id', 'week_starts_at'] },
 *   }
 *
 * `fields` are database column names the adapter parses out of Postgres'
 * `Key (...)` detail, so `column` is the snake_case column, not the Prisma field
 * name. When Postgres sends no detail the adapter omits `constraint` and this
 * returns false, leaving the caller on its generic mapping.
 */
export function isUniqueViolationOn(err: unknown, column: string): boolean {
  if (!isPrismaKnownRequestError(err) || err.code !== 'P2002') return false;
  const fields = readPath(err, UNIQUE_VIOLATION_FIELDS_PATH);
  return Array.isArray(fields) && fields.some((field) => field === column);
}

/** Where Prisma 7 + `@prisma/adapter-pg` put the violated key of a P2003. */
const FOREIGN_KEY_VIOLATION_CONSTRAINT_PATH = [
  'meta',
  'driverAdapterError',
  'cause',
  'constraint',
] as const;

/**
 * True when `err` is a foreign-key violation (P2003) on the key `target` names.
 *
 * Shape measured against Postgres with Prisma 7.8 + `@prisma/adapter-pg` 7.8, for an
 * insert inside an interactive transaction, and pinned by
 * `tests/integration/services/advantage-commission-source-fk.test.ts`:
 *
 *   err.code === 'P2003'
 *   err.meta.modelName === 'AdvantageTariff'
 *   err.meta.driverAdapterError.cause === {
 *     originalCode: '23503',
 *     originalMessage: 'insert or update on table "advantage_tariffs" violates foreign key constraint "<constraint name>"',
 *     kind: 'ForeignKeyConstraintViolation',
 *     constraint: { index: '<constraint name>' },
 *   }
 *
 * There is no `meta.field_name`. The constraint name is matched against
 * `target.constraint`. The adapter's conversion code can also report the key as
 * `constraint: { fields: [<column>] }` (matched against the snake_case
 * `target.column`); that form was not produced by this insert. When the cause names
 * neither, this returns false, leaving the caller on its generic mapping.
 */
export function isForeignKeyViolationOn(
  err: unknown,
  target: { readonly constraint: string; readonly column: string },
): boolean {
  if (!isPrismaKnownRequestError(err) || err.code !== 'P2003') return false;
  const constraint = readPath(err, FOREIGN_KEY_VIOLATION_CONSTRAINT_PATH);
  if (readPath(constraint, ['index']) === target.constraint) return true;
  const fields = readPath(constraint, ['fields']);
  return Array.isArray(fields) && fields.some((field) => field === target.column);
}
