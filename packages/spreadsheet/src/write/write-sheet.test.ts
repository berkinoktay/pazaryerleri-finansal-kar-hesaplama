import { describe, expect, it } from 'vitest';

import type { SheetData } from '../grid-types';
import { readWorkbookGrid } from '../parse';
import { entriesText } from '../../tests/helpers/workbooks';
import { writeSingleSheetWorkbook, type WriteCell } from './write-sheet';

// Turkish text is spelled with \u escapes so the source stays ASCII.
const TURKISH_SHEET = '\u00dcr\u00fcnler';
const TURKISH_TEXT = '\u0130stanbul \u011f\u00fc\u015f\u00e7\u00f6\u0131';
const XML_SPECIALS = 'a & b < c > "d" \'e\'';
const SHEET_PART = 'xl/worksheets/sheet1.xml';
const LARGE_ROW_COUNT = 600;
// Excel's cell text limit, in UTF-16 code units.
const EXCEL_CELL_TEXT_LIMIT = 32_767;

function text(value: string): WriteCell {
  return { kind: 'text', value };
}

function decimal(value: string): WriteCell {
  return { kind: 'decimal', value };
}

/** The grid of the sheet named `name`, read strictly (no fallback to the first sheet). */
async function readBack(bytes: Uint8Array, name: string): Promise<SheetData> {
  return readWorkbookGrid(Buffer.from(bytes), { sheet: { by: 'name', name } });
}

function sheetPartText(bytes: Uint8Array): string {
  return entriesText(Buffer.from(bytes), [SHEET_PART]);
}

describe('writeSingleSheetWorkbook: round trip through readWorkbookGrid', () => {
  it('reads back text cells, Turkish characters and XML specials included', async () => {
    const bytes = writeSingleSheetWorkbook({
      sheetName: TURKISH_SHEET,
      rows: [[text(TURKISH_TEXT), text(XML_SPECIALS)]],
    });

    await expect(readBack(bytes, TURKISH_SHEET)).resolves.toEqual([[TURKISH_TEXT, XML_SPECIALS]]);
  });

  it('reads back blank cells and a blank row as nulls', async () => {
    const bytes = writeSingleSheetWorkbook({
      sheetName: 'Sheet',
      rows: [
        [text('A'), null, text('C')],
        [null, null, null],
        [decimal('1'), null, decimal('2')],
      ],
    });

    await expect(readBack(bytes, 'Sheet')).resolves.toEqual([
      ['A', null, 'C'],
      [null, null, null],
      [1, null, 2],
    ]);
  });

  it('reads back decimal cells as the numbers they spell', async () => {
    const bytes = writeSingleSheetWorkbook({
      sheetName: 'Sheet',
      rows: [
        [decimal('12.50')],
        [decimal('0.10')],
        [decimal('1000.00')],
        [decimal('-4.12')],
        [decimal('0')],
      ],
    });

    await expect(readBack(bytes, 'Sheet')).resolves.toEqual([[12.5], [0.1], [1000], [-4.12], [0]]);
  });

  it('writes a sheet with no rows', async () => {
    const bytes = writeSingleSheetWorkbook({ sheetName: 'Sheet', rows: [] });

    await expect(readBack(bytes, 'Sheet')).resolves.toEqual([]);
  });

  it(`reads back ${LARGE_ROW_COUNT} data rows under a header`, async () => {
    const dataRows: WriteCell[][] = Array.from({ length: LARGE_ROW_COUNT }, (_, i) => [
      decimal(String(i + 1)),
      i % 3 === 0 ? null : decimal(`${i + 1}.50`),
    ]);
    const bytes = writeSingleSheetWorkbook({
      sheetName: 'Sheet',
      rows: [[text('Desi'), text('Price')], ...dataRows],
    });

    const expected: SheetData = [
      ['Desi', 'Price'],
      ...Array.from({ length: LARGE_ROW_COUNT }, (_, i) => [i + 1, i % 3 === 0 ? null : i + 1.5]),
    ];
    await expect(readBack(bytes, 'Sheet')).resolves.toEqual(expected);
  });

  it('accepts a sheet name of exactly 31 characters', async () => {
    const name = 'n'.repeat(31);
    const bytes = writeSingleSheetWorkbook({ sheetName: name, rows: [[text('x')]] });

    await expect(readBack(bytes, name)).resolves.toEqual([['x']]);
  });
});

describe('writeSingleSheetWorkbook: worksheet XML', () => {
  // The reader parses <v> with Number, so only the raw part proves the writer never
  // turned the decimal string into a JavaScript number on the way out.
  it('writes each decimal string verbatim as the number cell value', () => {
    const bytes = writeSingleSheetWorkbook({
      sheetName: 'Sheet',
      rows: [[decimal('12.50'), decimal('0.10'), decimal('1000.00')]],
    });

    const xml = sheetPartText(bytes);
    expect(xml).toContain('<c r="A1"><v>12.50</v></c>');
    expect(xml).toContain('<c r="B1"><v>0.10</v></c>');
    expect(xml).toContain('<c r="C1"><v>1000.00</v></c>');
  });

  it('writes text as an escaped inline string and skips null cells', () => {
    const bytes = writeSingleSheetWorkbook({
      sheetName: 'Sheet',
      rows: [[text('a<b'), null, text('c')]],
    });

    const xml = sheetPartText(bytes);
    expect(xml).toContain(
      '<row r="1"><c r="A1" t="inlineStr"><is><t>a&lt;b</t></is></c>' +
        '<c r="C1" t="inlineStr"><is><t>c</t></is></c></row>',
    );
  });

  it('keeps edge whitespace of a text cell with xml:space="preserve"', () => {
    const bytes = writeSingleSheetWorkbook({ sheetName: 'Sheet', rows: [[text(' a ')]] });

    expect(sheetPartText(bytes)).toContain('<is><t xml:space="preserve"> a </t></is>');
  });
});

describe('writeSingleSheetWorkbook: refused input', () => {
  it.each([
    ['empty', ''],
    ['32 characters', 'n'.repeat(32)],
    ['an opening bracket', 'a[b'],
    ['a closing bracket', 'a]b'],
    ['a colon', 'a:b'],
    ['an asterisk', 'a*b'],
    ['a question mark', 'a?b'],
    ['a slash', 'a/b'],
    ['a backslash', 'a\\b'],
    ['a leading apostrophe', "'ab"],
    ['a trailing apostrophe', "ab'"],
    ['a control character', 'a\u0001b'],
    ['a TAB', 'a\tb'],
    ['a line feed', 'a\nb'],
  ])('throws on a sheet name with %s', (_label, sheetName) => {
    expect(() => writeSingleSheetWorkbook({ sheetName, rows: [] })).toThrow(/sheet name/i);
  });

  it.each([
    '',
    '1e5',
    '+1',
    '.5',
    '5.',
    '01',
    '-',
    '1.2.3',
    '12,50',
    ' 1',
    '1 ',
    '12.50 TL',
    'NaN',
    'Infinity',
    '1'.repeat(65),
  ])('throws on the decimal string %j', (value) => {
    expect(() =>
      writeSingleSheetWorkbook({ sheetName: 'Sheet', rows: [[decimal(value)]] }),
    ).toThrow(/decimal/i);
  });

  it.each([
    ['a control character', 'a\u0001b'],
    ['a carriage return', 'a\rb'],
    ['a lone surrogate', 'a\ud800b'],
    ['U+FFFE', `a${String.fromCharCode(0xfffe)}b`],
    ['an Excel _xHHHH_ escape', 'a_x0041_b'],
  ])('throws on text holding %s', (_label, value) => {
    expect(() => writeSingleSheetWorkbook({ sheetName: 'Sheet', rows: [[text(value)]] })).toThrow(
      /text/i,
    );
  });

  it('throws on text longer than the Excel cell limit of 32767 characters', () => {
    const atLimit = 'x'.repeat(EXCEL_CELL_TEXT_LIMIT);

    expect(() =>
      writeSingleSheetWorkbook({ sheetName: 'Sheet', rows: [[text(atLimit)]] }),
    ).not.toThrow();
    expect(() =>
      writeSingleSheetWorkbook({ sheetName: 'Sheet', rows: [[text(`${atLimit}x`)]] }),
    ).toThrow(/characters long/);
  });
});
