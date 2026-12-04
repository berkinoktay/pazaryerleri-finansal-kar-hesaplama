import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';

import {
  chooseOwnTariffPrice,
  ownTariffCandidates,
  ownTariffPriceIn,
  type OwnTariffVersionInput,
} from '../own-tariff-version';

/** The business-day end of a closing day: the next day's 00:00 in Istanbul (UTC+3). */
const DAY_END = new Date('2026-10-28T21:00:00.000Z');
const ONE_HOUR_MS = 60 * 60 * 1000;

function at(offsetMs: number): Date {
  return new Date(DAY_END.getTime() + offsetMs);
}

function version(
  number: number,
  effectiveFrom: Date,
  rows: Readonly<Record<string, string>> = {},
): OwnTariffVersionInput {
  return {
    id: `v${number}`,
    version: number,
    effectiveFrom,
    rowsNet: new Map(Object.entries(rows).map(([key, net]) => [key, new Decimal(net)])),
  };
}

function versionNumbers(versions: readonly OwnTariffVersionInput[]): number[] {
  return versions.map((candidate) => candidate.version);
}

describe('ownTariffCandidates', () => {
  it('puts the version in force at the day end first, then the later versions ascending', () => {
    const history = [
      version(4, at(3 * ONE_HOUR_MS)),
      version(1, at(-3 * ONE_HOUR_MS)),
      version(3, at(ONE_HOUR_MS)),
      version(2, at(-ONE_HOUR_MS)),
    ];

    expect(versionNumbers(ownTariffCandidates(history, DAY_END))).toEqual([2, 3, 4]);
  });

  it('counts a version effective exactly at the day end (inclusive)', () => {
    const history = [version(1, at(-ONE_HOUR_MS)), version(2, at(0))];

    expect(versionNumbers(ownTariffCandidates(history, DAY_END))).toEqual([2]);
  });

  it('does not count a version effective 1 ms after the day end as in force', () => {
    const history = [version(1, at(-ONE_HOUR_MS)), version(2, at(1))];

    expect(versionNumbers(ownTariffCandidates(history, DAY_END))).toEqual([1, 2]);
  });

  it('picks the in-force version by version number, not by effectiveFrom', () => {
    // Version 2 waited on the store lock and carries an older effectiveFrom than version 1.
    const history = [version(1, at(-ONE_HOUR_MS)), version(2, at(-2 * ONE_HOUR_MS))];

    expect(versionNumbers(ownTariffCandidates(history, DAY_END))).toEqual([2]);
  });

  it('never lists a version numbered below the in-force one, even one effective after the day end', () => {
    // Version 3 started before the day end but committed after version 2, which began
    // after the day end: 3 is in force, and 2 (a lower number) is not a later version.
    const history = [
      version(1, at(-3 * ONE_HOUR_MS)),
      version(2, at(ONE_HOUR_MS)),
      version(3, at(-ONE_HOUR_MS)),
      version(4, at(2 * ONE_HOUR_MS)),
    ];

    expect(versionNumbers(ownTariffCandidates(history, DAY_END))).toEqual([3, 4]);
  });

  it('lists every version ascending when none is in force at the day end', () => {
    const history = [version(2, at(2 * ONE_HOUR_MS)), version(1, at(ONE_HOUR_MS))];

    expect(versionNumbers(ownTariffCandidates(history, DAY_END))).toEqual([1, 2]);
  });

  it('returns no candidate for an empty history', () => {
    expect(ownTariffCandidates([], DAY_END)).toEqual([]);
  });

  it('returns the passed elements themselves', () => {
    const inForce = version(1, at(-ONE_HOUR_MS), { '2': '45.00' });

    const [first] = ownTariffCandidates([inForce], DAY_END);

    expect(first).toBe(inForce);
  });
});

describe('chooseOwnTariffPrice', () => {
  it('prices from the day-end version even when a later version also has the desi', () => {
    const candidates = ownTariffCandidates(
      [
        version(1, at(-ONE_HOUR_MS), { '2': '45.00' }),
        version(2, at(ONE_HOUR_MS), { '2': '99.00' }),
      ],
      DAY_END,
    );

    const price = chooseOwnTariffPrice(candidates, '2');

    expect(price?.versionId).toBe('v1');
    expect(price?.version).toBe(1);
    expect(price?.priceNet.toFixed(2)).toBe('45.00');
  });

  it('takes the first later version holding the desi when the day-end version lacks it', () => {
    const candidates = ownTariffCandidates(
      [
        version(1, at(-ONE_HOUR_MS), { '1': '30.00' }),
        version(2, at(ONE_HOUR_MS), { '3': '60.00' }),
        version(3, at(2 * ONE_HOUR_MS), { '2': '40.00' }),
        version(4, at(3 * ONE_HOUR_MS), { '2': '50.00' }),
      ],
      DAY_END,
    );

    const price = chooseOwnTariffPrice(candidates, '2');

    expect(price?.versionId).toBe('v3');
    expect(price?.priceNet.toFixed(2)).toBe('40.00');
  });

  it('fills a waiting order (no version at the day end) from the first version holding the desi', () => {
    const candidates = ownTariffCandidates(
      [
        version(2, at(2 * ONE_HOUR_MS), { '2': '50.00' }),
        version(1, at(ONE_HOUR_MS), { '1': '30.00' }),
      ],
      DAY_END,
    );

    expect(chooseOwnTariffPrice(candidates, '2')?.version).toBe(2);
  });

  it('skips a cleared (empty) version', () => {
    const candidates = ownTariffCandidates(
      [version(1, at(-ONE_HOUR_MS)), version(2, at(ONE_HOUR_MS), { '2': '45.00' })],
      DAY_END,
    );

    expect(chooseOwnTariffPrice(candidates, '2')?.version).toBe(2);
  });

  it('never falls back to a version numbered below the day-end version', () => {
    // Version 1 holds the desi, but version 2 (in force at the day end) cleared it.
    const candidates = ownTariffCandidates(
      [version(1, at(-2 * ONE_HOUR_MS), { '2': '45.00' }), version(2, at(-ONE_HOUR_MS))],
      DAY_END,
    );

    expect(chooseOwnTariffPrice(candidates, '2')).toBeNull();
  });

  it('returns null when no candidate holds the desi, and for no candidate at all', () => {
    const candidates = [version(1, at(-ONE_HOUR_MS), { '1': '30.00' })];

    expect(chooseOwnTariffPrice(candidates, '2')).toBeNull();
    expect(chooseOwnTariffPrice([], '2')).toBeNull();
  });
});

describe('ownTariffPriceIn', () => {
  it('reads the given version only: null for a desi it lacks', () => {
    const pricing = version(1, at(-ONE_HOUR_MS), { '2': '45.00' });

    expect(ownTariffPriceIn(pricing, '2')?.toFixed(2)).toBe('45.00');
    expect(ownTariffPriceIn(pricing, '1')).toBeNull();
  });
});
