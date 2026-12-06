import { describe, expect, it } from 'vitest';

import {
  clockSettledCutoff,
  getBusinessDateAnchor,
  getBusinessDayRange,
  isDaySettled,
  previousDayStart,
  SELLER_INPUT_LOCK_TIMEOUT_MS,
  SELLER_INPUT_SETTLE_CAP_MS,
  SELLER_INPUT_SETTLE_MS,
  SELLER_INPUT_TX_OPTIONS,
  straddlesBusinessDayEnd,
} from '../src/index';

const ONE_MS = 1;
const HOUR_MS = 60 * 60 * 1000;

// One clock read: T is the start of today's business day (the end of yesterday's),
// and every instant below derives from it, so no case can straddle midnight.
const T = getBusinessDayRange(new Date()).start;
const YESTERDAY_ORDER = new Date(T.getTime() - 6 * HOUR_MS);
const TODAY_ORDER = new Date(T.getTime() + 6 * HOUR_MS);

describe('seller-input settle constants', () => {
  it('the settle wait outlasts four writer transaction timeouts, and the cap outlasts the settle wait', () => {
    expect(SELLER_INPUT_SETTLE_MS).toBeGreaterThanOrEqual(4 * SELLER_INPUT_TX_OPTIONS.timeout);
    expect(SELLER_INPUT_SETTLE_CAP_MS).toBeGreaterThan(SELLER_INPUT_SETTLE_MS);
  });

  it('the store cost lock wait is half of the writer transaction timeout', () => {
    expect(SELLER_INPUT_LOCK_TIMEOUT_MS * 2).toBe(SELLER_INPUT_TX_OPTIONS.timeout);
  });
});

describe('straddlesBusinessDayEnd', () => {
  const SECOND_MS = 1_000;
  const at = (offsetMs: number): Date => new Date(T.getTime() + offsetMs);

  it('the day end under test is 00:00 Istanbul, 21:00Z of the previous UTC day', () => {
    expect(T.getUTCHours()).toBe(21);
    expect(T.getUTCMinutes()).toBe(0);
    expect(T.getUTCSeconds()).toBe(0);
    expect(T.getUTCMilliseconds()).toBe(0);
  });

  it('is false for 23:59:59.000 to 23:59:59.999 (both before the day end)', () => {
    expect(straddlesBusinessDayEnd(at(-SECOND_MS), at(-ONE_MS))).toBe(false);
  });

  it('is false when the clock reads exactly 00:00:00.000 (the day end itself)', () => {
    expect(straddlesBusinessDayEnd(at(-SECOND_MS), at(0))).toBe(false);
  });

  it('is true when the clock reads 00:00:00.001', () => {
    expect(straddlesBusinessDayEnd(at(-SECOND_MS), at(ONE_MS))).toBe(true);
  });

  it('is true for a start of exactly 00:00:00.000 (it stamps the closing day) and a clock of 00:00:00.001', () => {
    expect(straddlesBusinessDayEnd(at(0), at(ONE_MS))).toBe(true);
  });

  it('is false for a start of 00:00:00.001 and a clock of 00:00:05.000 (both in the new day)', () => {
    expect(straddlesBusinessDayEnd(at(ONE_MS), at(5 * SECOND_MS))).toBe(false);
  });
});

describe('previousDayStart', () => {
  it('is the start of the business day that ends at the given day start', () => {
    const previous = previousDayStart(T);

    expect(previous).toEqual(getBusinessDayRange(new Date(T.getTime() - ONE_MS)).start);
    expect(getBusinessDayRange(previous).end).toEqual(T);
  });
});

describe('clockSettledCutoff', () => {
  it('stays on the previous day start until the settle wait has passed after the day end', () => {
    expect(clockSettledCutoff(new Date(T.getTime() + SELLER_INPUT_SETTLE_MS - ONE_MS))).toEqual(
      previousDayStart(T),
    );
    expect(clockSettledCutoff(new Date(T.getTime() + SELLER_INPUT_SETTLE_MS))).toEqual(T);
  });
});

describe('isDaySettled', () => {
  it("is true once the cutoff reaches the order's day end, false before", () => {
    expect(isDaySettled(YESTERDAY_ORDER, T)).toBe(true);
    // The last millisecond of yesterday is settled at T; the first of today is not.
    expect(isDaySettled(new Date(T.getTime() - ONE_MS), T)).toBe(true);
    expect(isDaySettled(T, T)).toBe(false);
    expect(isDaySettled(TODAY_ORDER, T)).toBe(false);
    expect(isDaySettled(YESTERDAY_ORDER, previousDayStart(T))).toBe(false);
  });

  it("a buffer's business-date anchor gives the same answer as `anchor < getBusinessDateAnchor(cutoff)`", () => {
    const cutoffAnchor = getBusinessDateAnchor(T);
    const yesterdayAnchor = getBusinessDateAnchor(YESTERDAY_ORDER);
    const todayAnchor = getBusinessDateAnchor(TODAY_ORDER);

    expect(isDaySettled(yesterdayAnchor, T)).toBe(true);
    expect(yesterdayAnchor.getTime() < cutoffAnchor.getTime()).toBe(true);
    expect(isDaySettled(todayAnchor, T)).toBe(false);
    expect(todayAnchor.getTime() < cutoffAnchor.getTime()).toBe(false);
  });
});
