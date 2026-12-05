import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';

import { syncLog } from '@pazarsync/sync-core';

import { COST_WRITE_BUSY_RETRY_AFTER_SECONDS } from '@/config/cost-write-limits';
import { IMPORT_BUSY_RETRY_AFTER_SECONDS } from '@/config/workbook-limits';
import {
  ConflictError,
  CostProfileNotFoundError,
  CostWriteBusyError,
  ImportBusyError,
} from '@/lib/errors';
import {
  isForeignKeyViolationOn,
  isRetryableTransactionFailure,
  isUniqueViolationOn,
  mapLockConflictTransactionError,
  mapTransactionError,
  throwIfCostWriteBusy,
} from '@/lib/map-transaction-error';

function fakePrismaError(code: string, meta?: Record<string, unknown>): Error {
  const err = Object.assign(new Error(`Prisma ${code}`), {
    code,
    meta: meta ?? {},
    clientVersion: 'test',
  });
  err.name = 'PrismaClientKnownRequestError';
  return err;
}

function captureThrow(fn: () => unknown): unknown {
  try {
    fn();
  } catch (err) {
    return err;
  }
  throw new Error('expected the function to throw');
}

/** Swallows the busy warning so it neither clutters the run nor escapes the spy. */
function silenceWarn(): MockInstance<typeof syncLog.warn> {
  return vi.spyOn(syncLog, 'warn').mockImplementation(() => undefined);
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('mapTransactionError', () => {
  it('maps P2028 (transaction API error / timeout) to ImportBusyError', () => {
    silenceWarn();
    const thrown = captureThrow(() => mapTransactionError(fakePrismaError('P2028')));
    expect(thrown).toBeInstanceOf(ImportBusyError);
    if (!(thrown instanceof ImportBusyError)) return;
    expect(thrown.retryAfterSeconds).toBe(IMPORT_BUSY_RETRY_AFTER_SECONDS);
  });

  it('maps P2024 (connection pool wait timeout) to ImportBusyError', () => {
    silenceWarn();
    const thrown = captureThrow(() => mapTransactionError(fakePrismaError('P2024')));
    expect(thrown).toBeInstanceOf(ImportBusyError);
    if (!(thrown instanceof ImportBusyError)) return;
    expect(thrown.retryAfterSeconds).toBe(IMPORT_BUSY_RETRY_AFTER_SECONDS);
  });

  // Shape of Prisma 7's expired-transaction P2028: `operation` is a string, the
  // timing hints are numbers. Only the code and the numeric fields are logged,
  // never the error message or a string field.
  it('logs the P2028 code and the numeric timing hints before mapping', () => {
    const warnSpy = silenceWarn();
    const err = fakePrismaError('P2028', { operation: 'query', timeout: 5000, timeTaken: 5012 });

    expect(captureThrow(() => mapTransactionError(err))).toBeInstanceOf(ImportBusyError);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('import.transaction-busy', {
      prismaCode: 'P2028',
      numericMeta: { timeout: 5000, timeTaken: 5012 },
    });
  });

  it('logs the P2024 code and the numeric pool hints before mapping', () => {
    const warnSpy = silenceWarn();
    const err = fakePrismaError('P2024', { connection_limit: 10, timeout: 10 });

    expect(captureThrow(() => mapTransactionError(err))).toBeInstanceOf(ImportBusyError);
    expect(warnSpy).toHaveBeenCalledWith('import.transaction-busy', {
      prismaCode: 'P2024',
      numericMeta: { connection_limit: 10, timeout: 10 },
    });
  });

  it('maps P2002 to ConflictError via mapPrismaError', () => {
    const warnSpy = silenceWarn();
    const err = fakePrismaError('P2002', { target: ['slug'] });
    expect(() => mapTransactionError(err)).toThrow(ConflictError);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('rethrows a non-Prisma error as is', () => {
    const err = new Error('network down');
    expect(captureThrow(() => mapTransactionError(err))).toBe(err);
  });
});

/**
 * The adapter's DriverAdapterError for a Postgres error it maps to no Prisma code: no
 * `code`, the SQLSTATE in `cause.originalCode` (the shape `postgresSqlState` reads).
 */
function fakeDriverAdapterError(sqlState: string): Error {
  const err = Object.assign(new Error('postgres error'), {
    cause: { originalCode: sqlState, originalMessage: 'postgres error', kind: 'postgres' },
  });
  err.name = 'DriverAdapterError';
  return err;
}

/** A PrismaClientKnownRequestError carrying the DriverAdapterError under `meta`. */
function fakeWrappedDriverError(prismaCode: string, sqlState: string): Error {
  return fakePrismaError(prismaCode, {
    driverAdapterError: { cause: { originalCode: sqlState, kind: 'postgres' } },
  });
}

describe('mapLockConflictTransactionError', () => {
  it.each([
    ['55P03 (lock wait past lock_timeout)', fakeDriverAdapterError('55P03'), '55P03'],
    ['40P01 (deadlock)', fakeDriverAdapterError('40P01'), '40P01'],
    ['55P03 under a Prisma error', fakeWrappedDriverError('P2010', '55P03'), '55P03'],
    ['40P01 under a Prisma error', fakeWrappedDriverError('P2010', '40P01'), '40P01'],
  ])('maps %s to ImportBusyError and logs only the SQLSTATE', (_label, err, sqlState) => {
    const warnSpy = silenceWarn();
    const thrown = captureThrow(() => mapLockConflictTransactionError(err));
    expect(thrown).toBeInstanceOf(ImportBusyError);
    if (!(thrown instanceof ImportBusyError)) return;
    expect(thrown.retryAfterSeconds).toBe(IMPORT_BUSY_RETRY_AFTER_SECONDS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('import.lock-conflict', { sqlState });
  });

  it('leaves another SQLSTATE to mapTransactionError (rethrown as is)', () => {
    const warnSpy = silenceWarn();
    const err = fakeDriverAdapterError('23514');
    expect(captureThrow(() => mapLockConflictTransactionError(err))).toBe(err);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('still maps a transaction timeout (P2028) to ImportBusyError', () => {
    const warnSpy = silenceWarn();
    const thrown = captureThrow(() => mapLockConflictTransactionError(fakePrismaError('P2028')));
    expect(thrown).toBeInstanceOf(ImportBusyError);
    expect(warnSpy).toHaveBeenCalledWith('import.transaction-busy', {
      prismaCode: 'P2028',
      numericMeta: {},
    });
  });

  it('still maps P2002 to ConflictError via mapPrismaError', () => {
    silenceWarn();
    const err = fakePrismaError('P2002', { target: ['slug'] });
    expect(() => mapLockConflictTransactionError(err)).toThrow(ConflictError);
  });

  it('passes a domain error through untouched', () => {
    const err = new ImportBusyError(IMPORT_BUSY_RETRY_AFTER_SECONDS);
    expect(captureThrow(() => mapLockConflictTransactionError(err))).toBe(err);
  });
});

describe('isRetryableTransactionFailure', () => {
  it.each([
    ['55P03', fakeDriverAdapterError('55P03')],
    ['40P01', fakeDriverAdapterError('40P01')],
    ['55P03 under a Prisma error', fakeWrappedDriverError('P2010', '55P03')],
    ['P2028', fakePrismaError('P2028')],
    ['P2024', fakePrismaError('P2024')],
  ])('is true for %s', (_label, err) => {
    expect(isRetryableTransactionFailure(err)).toBe(true);
  });

  it.each([
    ['P2002', fakePrismaError('P2002', { target: ['slug'] })],
    ['another SQLSTATE', fakeDriverAdapterError('23514')],
    ['a domain error', new CostProfileNotFoundError('profile-1')],
    ['a plain error', new Error('boom')],
  ])('is false for %s', (_label, err) => {
    expect(isRetryableTransactionFailure(err)).toBe(false);
  });
});

describe('throwIfCostWriteBusy', () => {
  it.each([
    ['55P03 (lock wait past lock_timeout)', fakeDriverAdapterError('55P03'), '55P03'],
    ['40P01 (deadlock)', fakeDriverAdapterError('40P01'), '40P01'],
    ['55P03 under a Prisma error', fakeWrappedDriverError('P2010', '55P03'), '55P03'],
  ])('maps %s to CostWriteBusyError and logs only the SQLSTATE', (_label, err, sqlState) => {
    const warnSpy = silenceWarn();
    const thrown = captureThrow(() => throwIfCostWriteBusy(err));
    expect(thrown).toBeInstanceOf(CostWriteBusyError);
    if (!(thrown instanceof CostWriteBusyError)) return;
    expect(thrown.retryAfterSeconds).toBe(COST_WRITE_BUSY_RETRY_AFTER_SECONDS);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith('cost-write.busy', { sqlState });
  });

  it.each([
    ['P2028 (transaction API error / timeout)', 'P2028'],
    ['P2024 (connection pool wait timeout)', 'P2024'],
  ])(
    'maps %s to CostWriteBusyError and logs the Prisma code with its numeric hints',
    (_label, prismaCode) => {
      const warnSpy = silenceWarn();
      const err = fakePrismaError(prismaCode, { timeout: 5000, timeTaken: 5012 });
      const thrown = captureThrow(() => throwIfCostWriteBusy(err));
      expect(thrown).toBeInstanceOf(CostWriteBusyError);
      if (!(thrown instanceof CostWriteBusyError)) return;
      expect(thrown.retryAfterSeconds).toBe(COST_WRITE_BUSY_RETRY_AFTER_SECONDS);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith('cost-write.busy', {
        prismaCode,
        numericMeta: { timeout: 5000, timeTaken: 5012 },
      });
    },
  );

  it('returns for a P2002, so the caller rethrows it unchanged', () => {
    const warnSpy = silenceWarn();
    const err = fakePrismaError('P2002', { target: ['name'] });
    expect(() => throwIfCostWriteBusy(err)).not.toThrow();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns for a domain error, so the caller rethrows it unchanged', () => {
    const warnSpy = silenceWarn();
    expect(() => throwIfCostWriteBusy(new CostProfileNotFoundError('profile-1'))).not.toThrow();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('returns for another SQLSTATE', () => {
    const warnSpy = silenceWarn();
    expect(() => throwIfCostWriteBusy(fakeDriverAdapterError('23514'))).not.toThrow();
    expect(warnSpy).not.toHaveBeenCalled();
  });
});

describe('isUniqueViolationOn', () => {
  function uniqueViolation(fields: unknown): Error {
    return fakePrismaError('P2002', {
      modelName: 'CommissionTariff',
      driverAdapterError: { cause: { constraint: { fields } } },
    });
  }

  it('is true for a P2002 whose violated columns include the column', () => {
    const err = uniqueViolation(['store_id', 'week_starts_at']);
    expect(isUniqueViolationOn(err, 'week_starts_at')).toBe(true);
  });

  it('is false for a P2002 on other columns', () => {
    expect(isUniqueViolationOn(uniqueViolation(['slug']), 'week_starts_at')).toBe(false);
  });

  it('is false for another Prisma code carrying the same columns', () => {
    const err = fakePrismaError('P2003', {
      driverAdapterError: { cause: { constraint: { fields: ['week_starts_at'] } } },
    });
    expect(isUniqueViolationOn(err, 'week_starts_at')).toBe(false);
  });

  it('is false for a non-Prisma error', () => {
    expect(isUniqueViolationOn(new Error('boom'), 'week_starts_at')).toBe(false);
  });
});

describe('isForeignKeyViolationOn', () => {
  const TARGET = {
    constraint: 'advantage_tariffs_commission_source_tariff_id_fkey',
    column: 'commission_source_tariff_id',
  };

  function foreignKeyViolation(code: string, constraint: unknown): Error {
    return fakePrismaError(code, {
      modelName: 'AdvantageTariff',
      driverAdapterError: { cause: { constraint } },
    });
  }

  it('is true for a P2003 that names the constraint (the shape a real insert produces)', () => {
    const err = foreignKeyViolation('P2003', { index: TARGET.constraint });
    expect(isForeignKeyViolationOn(err, TARGET)).toBe(true);
  });

  it('is true for a P2003 that names the column instead', () => {
    const err = foreignKeyViolation('P2003', { fields: ['store_id', TARGET.column] });
    expect(isForeignKeyViolationOn(err, TARGET)).toBe(true);
  });

  it('is false for a P2003 on another key', () => {
    expect(
      isForeignKeyViolationOn(foreignKeyViolation('P2003', { index: 'other_fkey' }), TARGET),
    ).toBe(false);
    expect(
      isForeignKeyViolationOn(foreignKeyViolation('P2003', { fields: ['store_id'] }), TARGET),
    ).toBe(false);
  });

  it('does not match the column against the constraint name, or the reverse', () => {
    expect(
      isForeignKeyViolationOn(foreignKeyViolation('P2003', { index: TARGET.column }), TARGET),
    ).toBe(false);
    expect(
      isForeignKeyViolationOn(
        foreignKeyViolation('P2003', { fields: [TARGET.constraint] }),
        TARGET,
      ),
    ).toBe(false);
  });

  it('is false for another Prisma code carrying the same key', () => {
    expect(
      isForeignKeyViolationOn(foreignKeyViolation('P2002', { index: TARGET.constraint }), TARGET),
    ).toBe(false);
    expect(
      isForeignKeyViolationOn(foreignKeyViolation('P2002', { fields: [TARGET.column] }), TARGET),
    ).toBe(false);
  });

  it('is false when the cause names no key', () => {
    expect(isForeignKeyViolationOn(foreignKeyViolation('P2003', undefined), TARGET)).toBe(false);
  });

  it('is false for a non-Prisma error', () => {
    expect(isForeignKeyViolationOn(new Error('boom'), TARGET)).toBe(false);
  });
});
