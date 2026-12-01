// The own shipping tariff file's pure parts: the row validation of an uploaded sheet's
// grid and the template's rows. The worker read (readWorkbookGrid) and the zip writer
// are covered by the route tests.

import { Decimal } from 'decimal.js';
import { describe, expect, it } from 'vitest';

import { Prisma } from '@pazarsync/db';
import type { CurrentOwnShippingTariff } from '@pazarsync/profit';
import type { CellValue, SheetData } from '@pazarsync/spreadsheet';

import {
  OWN_SHIPPING_TARIFF_MAX_DESI,
  OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS,
  OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI,
} from '@/config/own-shipping-tariff';
import { OWN_SHIPPING_TARIFF_LABELS } from '@/config/own-shipping-tariff.labels';
import {
  OWN_TARIFF_DESI_DUPLICATE,
  OWN_TARIFF_DESI_INVALID,
  OWN_TARIFF_FILE_EMPTY,
  OWN_TARIFF_FILE_INVALID,
  OWN_TARIFF_PRICE_INVALID,
  ownTariffTemplateRows,
  validateOwnTariffGrid,
  type OwnTariffParseResult,
} from '@/services/own-shipping-tariff-file';

const HEADER: CellValue[] = [
  OWN_SHIPPING_TARIFF_LABELS.desiHeader,
  OWN_SHIPPING_TARIFF_LABELS.priceHeader,
];

/** A sheet grid: the header row, then `rows` (grid index 1 is spreadsheet row 2). */
function sheet(...rows: CellValue[][]): SheetData {
  return [[...HEADER], ...rows];
}

/** The parsed rows as plain values, or the issues when the grid was refused. */
function rowsOf(result: OwnTariffParseResult): { desi: number; priceNet: string }[] {
  expect(result.kind).toBe('rows');
  if (result.kind !== 'rows') return [];
  return result.rows.map((row) => ({ desi: row.desi, priceNet: row.priceNet.toString() }));
}

function issuesOf(result: OwnTariffParseResult): readonly unknown[] {
  expect(result.kind).toBe('issues');
  if (result.kind !== 'issues') return [];
  return result.issues;
}

function desiIssue(row: number): unknown {
  return {
    field: `rows.${row}.desi`,
    code: OWN_TARIFF_DESI_INVALID,
    meta: { row, max: OWN_SHIPPING_TARIFF_MAX_DESI },
  };
}

function priceIssue(row: number): unknown {
  return { field: `rows.${row}.price`, code: OWN_TARIFF_PRICE_INVALID, meta: { row } };
}

describe('validateOwnTariffGrid', () => {
  it('reads number cells and plain text cells, in file order', () => {
    const result = validateOwnTariffGrid(sheet([3, 45], ['1', '12,50'], [2, '12.50'], [4, 0]));

    expect(rowsOf(result)).toEqual([
      { desi: 3, priceNet: '45' },
      { desi: 1, priceNet: '12.5' },
      { desi: 2, priceNet: '12.5' },
      { desi: 4, priceNet: '0' },
    ]);
  });

  it("normalises a number cell's float noise to 15 significant digits", () => {
    const result = validateOwnTariffGrid(sheet([1, 12.100000000000001], [2, 0.1 + 0.2]));

    expect(rowsOf(result)).toEqual([
      { desi: 1, priceNet: '12.1' },
      { desi: 2, priceNet: '0.3' },
    ]);
  });

  it('refuses a price with three decimals, as a number or as text', () => {
    const result = validateOwnTariffGrid(sheet([1, 12.105], [2, '12,105'], [3, '12.10']));

    expect(issuesOf(result)).toEqual([priceIssue(2), priceIssue(3)]);
  });

  it('refuses a text price written with three fraction digits, even trailing zeros', () => {
    // In Turkish notation "1.250" is one thousand two hundred fifty: a text cell must never
    // be read 1000x too small, so the written digits count, not the value.
    const result = validateOwnTariffGrid(sheet([1, '12.500'], [2, '1.250'], [3, '12,500']));

    expect(issuesOf(result)).toEqual([priceIssue(2), priceIssue(3), priceIssue(4)]);
  });

  it('refuses float noise typed as text: only a number cell is normalised', () => {
    const result = validateOwnTariffGrid(sheet([1, '12.100000000000001']));

    expect(issuesOf(result)).toEqual([priceIssue(2)]);
  });

  it('refuses a price the plain grammar does not read (currency suffix, letters)', () => {
    const result = validateOwnTariffGrid(sheet([1, '12,50 TL'], [2, 'abc'], [3, '1e3']));

    expect(issuesOf(result)).toEqual([priceIssue(2), priceIssue(3), priceIssue(4)]);
  });

  it('refuses a negative price and one above the stored range; accepts 0 and the maximum', () => {
    const result = validateOwnTariffGrid(
      sheet([1, -0.01], [2, '100000000'], [3, 0], [4, '99999999.99']),
    );

    expect(issuesOf(result)).toEqual([priceIssue(2), priceIssue(3)]);
    expect(rowsOf(validateOwnTariffGrid(sheet([3, 0], [4, '99999999.99'])))).toEqual([
      { desi: 3, priceNet: '0' },
      { desi: 4, priceNet: '99999999.99' },
    ]);
  });

  it('refuses a boolean or a date price cell instead of skipping it', () => {
    const result = validateOwnTariffGrid(sheet([1, true], [2, new Date(Date.UTC(2026, 0, 1))]));

    expect(issuesOf(result)).toEqual([priceIssue(2), priceIssue(3)]);
  });

  it('refuses a desi that is not an integer in range, never truncating a fraction', () => {
    const result = validateOwnTariffGrid(
      sheet(
        [2.5, 10],
        ['2.5', 10],
        ['2,5', 10],
        [0, 10],
        [OWN_SHIPPING_TARIFF_MAX_DESI + 1, 10],
        [-3, 10],
        [null, 10],
        ['abc', 10],
        [true, 10],
      ),
    );

    expect(issuesOf(result)).toEqual([
      desiIssue(2),
      desiIssue(3),
      desiIssue(4),
      desiIssue(5),
      desiIssue(6),
      desiIssue(7),
      desiIssue(8),
      desiIssue(9),
      desiIssue(10),
    ]);
  });

  it('accepts the smallest and the largest desi, as a number or as digit text', () => {
    const result = validateOwnTariffGrid(sheet([1, 5], [`${OWN_SHIPPING_TARIFF_MAX_DESI}`, 7]));

    expect(rowsOf(result)).toEqual([
      { desi: 1, priceNet: '5' },
      { desi: OWN_SHIPPING_TARIFF_MAX_DESI, priceNet: '7' },
    ]);
  });

  it('refuses a duplicate desi on its second occurrence, whether written as number or text', () => {
    const result = validateOwnTariffGrid(sheet([2, 10], [3, 11], ['2', 12], [3, 13]));

    expect(issuesOf(result)).toEqual([
      { field: 'rows.4.desi', code: OWN_TARIFF_DESI_DUPLICATE, meta: { row: 4 } },
      { field: 'rows.5.desi', code: OWN_TARIFF_DESI_DUPLICATE, meta: { row: 5 } },
    ]);
  });

  it('skips a blank row and a row without a price, whatever its desi holds', () => {
    const result = validateOwnTariffGrid(
      sheet([1, 10], [null, null], [2, null], ['abc', '   '], [2.5, null], [3, 11]),
    );

    expect(rowsOf(result)).toEqual([
      { desi: 1, priceNet: '10' },
      { desi: 3, priceNet: '11' },
    ]);
  });

  it('does not count a skipped row as a duplicate', () => {
    const result = validateOwnTariffGrid(sheet([2, null], [2, 10]));

    expect(rowsOf(result)).toEqual([{ desi: 2, priceNet: '10' }]);
  });

  it('reports both cells of one row', () => {
    const result = validateOwnTariffGrid(sheet([0, -1]));

    expect(issuesOf(result)).toEqual([desiIssue(2), priceIssue(2)]);
  });

  it(`reports at most ${OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS} issues, in row order`, () => {
    const bad = Array.from(
      { length: OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS + 5 },
      (): CellValue[] => [0, 10],
    );

    const issues = issuesOf(validateOwnTariffGrid(sheet(...bad)));

    expect(issues).toHaveLength(OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS);
    expect(issues[0]).toEqual(desiIssue(2));
    expect(issues[OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS - 1]).toEqual(
      desiIssue(OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS + 1),
    );
  });

  it('refuses a sheet whose header row does not carry both headers', () => {
    const fileInvalid = [{ field: 'file', code: OWN_TARIFF_FILE_INVALID }];

    expect(issuesOf(validateOwnTariffGrid([]))).toEqual(fileInvalid);
    expect(
      issuesOf(
        validateOwnTariffGrid([
          [OWN_SHIPPING_TARIFF_LABELS.desiHeader, 'Fiyat'],
          [1, 10],
        ]),
      ),
    ).toEqual(fileInvalid);
    expect(
      issuesOf(validateOwnTariffGrid([[OWN_SHIPPING_TARIFF_LABELS.priceHeader], [1, 10]])),
    ).toEqual(fileInvalid);
    expect(issuesOf(validateOwnTariffGrid([[], [...HEADER], [1, 10]]))).toEqual(fileInvalid);
  });

  it('finds the two columns by header, in any order', () => {
    const result = validateOwnTariffGrid([
      [OWN_SHIPPING_TARIFF_LABELS.priceHeader, OWN_SHIPPING_TARIFF_LABELS.desiHeader],
      [10, 1],
    ]);

    expect(rowsOf(result)).toEqual([{ desi: 1, priceNet: '10' }]);
  });

  it('refuses a sheet with no priced row and no other issue as empty', () => {
    const unchangedTemplate = Array.from({ length: 5 }, (_, i): CellValue[] => [i + 1, null]);

    expect(issuesOf(validateOwnTariffGrid(sheet(...unchangedTemplate)))).toEqual([
      { field: 'file', code: OWN_TARIFF_FILE_EMPTY },
    ]);
    expect(issuesOf(validateOwnTariffGrid(sheet()))).toEqual([
      { field: 'file', code: OWN_TARIFF_FILE_EMPTY },
    ]);
  });
});

function currentWith(rows: { desi: number; priceNet: string }[]): CurrentOwnShippingTariff {
  const createdAt = new Date(Date.UTC(2026, 10, 30, 9, 0, 0));
  return {
    version: { id: 'v-1', version: 1, title: null, effectiveFrom: createdAt, createdAt },
    rows: rows.map((row, i) => ({
      id: `row-${i}`,
      desi: row.desi,
      priceNet: new Prisma.Decimal(row.priceNet),
    })),
    rowsNet: new Map(rows.map((row) => [String(row.desi), new Decimal(row.priceNet)])),
  };
}

describe('ownTariffTemplateRows', () => {
  it('lists every template desi, filling the stored price, then the stored desi above the range', () => {
    const rows = ownTariffTemplateRows(
      currentWith([
        { desi: 2, priceNet: '45.00' },
        { desi: 750, priceNet: '300.50' },
        { desi: OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI, priceNet: '0.00' },
      ]),
    );

    expect(rows).toHaveLength(1 + OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI + 1);
    expect(rows[0]).toEqual([
      { kind: 'text', value: OWN_SHIPPING_TARIFF_LABELS.desiHeader },
      { kind: 'text', value: OWN_SHIPPING_TARIFF_LABELS.priceHeader },
    ]);
    expect(rows[1]).toEqual([{ kind: 'decimal', value: '1' }, null]);
    expect(rows[2]).toEqual([
      { kind: 'decimal', value: '2' },
      { kind: 'decimal', value: '45' },
    ]);
    expect(rows[OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI]).toEqual([
      { kind: 'decimal', value: String(OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI) },
      { kind: 'decimal', value: '0' },
    ]);
    expect(rows[OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI + 1]).toEqual([
      { kind: 'decimal', value: '750' },
      { kind: 'decimal', value: '300.5' },
    ]);
  });

  it('lists the template range with empty prices when there is no version', () => {
    const rows = ownTariffTemplateRows({ version: null, rows: [], rowsNet: new Map() });

    expect(rows).toHaveLength(1 + OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI);
    expect(rows.slice(1).every((row) => row[1] === null)).toBe(true);
    expect(rows.at(-1)).toEqual([
      { kind: 'decimal', value: String(OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI) },
      null,
    ]);
  });
});
