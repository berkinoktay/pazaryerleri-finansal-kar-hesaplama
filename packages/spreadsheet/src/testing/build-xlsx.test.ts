import { strFromU8, unzipSync } from 'fflate';
import { describe, it, expect } from 'vitest';
import { readWorkbookGrid } from '../parse';
import { buildXlsxFixture, worksheetXml } from './build-xlsx';

const ROWS = [
  ['Barkod', 'Fiyat'],
  ['B1', 10],
] as const;

// Literal copies of the OOXML namespaces and content types, so the pins below do not
// depend on the constants the builder itself uses.
const DECL = '<?xml version="1.0" encoding="UTF-8"?>';
const MAIN_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main';
const PKG_RELS_NS = 'http://schemas.openxmlformats.org/package/2006/relationships';
const DOC_RELS_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships';
const SHEET_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml';

/** Every zip entry of `file` as [name, text], in archive order. */
function partsOf(file: Buffer): Array<[string, string]> {
  return Object.entries(unzipSync(new Uint8Array(file))).map(([name, bytes]) => [
    name,
    strFromU8(bytes),
  ]);
}

describe('buildXlsxFixture', () => {
  it('builds a workbook the grid reader can read', async () => {
    const file = buildXlsxFixture([{ name: 'Ürünler', xml: worksheetXml(ROWS) }]);
    const grid = await readWorkbookGrid(file, { sheetName: 'Ürünler' });
    expect(grid).toEqual([
      ['Barkod', 'Fiyat'],
      ['B1', 10],
    ]);
  });

  it('honours a prefix', async () => {
    const file = buildXlsxFixture([{ name: 'Ürünler', xml: worksheetXml(ROWS, { prefix: 'x' }) }]);
    const grid = await readWorkbookGrid(file, { sheetName: 'Ürünler' });
    expect(grid).toEqual([
      ['Barkod', 'Fiyat'],
      ['B1', 10],
    ]);
  });

  // Pins the exact parts the builder writes, so moving its XML and zip pieces into
  // src/write cannot change a fixture any engine or API test relies on.
  it('writes the same worksheet part as before (unprefixed)', () => {
    expect(
      worksheetXml([
        ['b', 2, null],
        [null, 'c'],
      ]),
    ).toBe(
      `${DECL}<worksheet xmlns="${MAIN_NS}"><sheetData>` +
        '<row r="1"><c r="A1" t="inlineStr"><is><t>b</t></is></c><c r="B1"><v>2</v></c></row>' +
        '<row r="2"><c r="B2" t="inlineStr"><is><t>c</t></is></c></row>' +
        '</sheetData></worksheet>',
    );
  });

  it('writes the same package parts in the same order as before', () => {
    const file = buildXlsxFixture(
      [
        {
          name: 'S&1',
          xml: worksheetXml(
            [
              ['a&<>"\'', 7, null],
              [null, 1.5],
            ],
            { prefix: 'x', dimension: 'A1:C2' },
          ),
        },
        {
          name: 'Two',
          xml: worksheetXml([['b']]),
          partPath: 'xl/worksheets/moved.xml',
          relTarget: '/xl/worksheets/moved.xml',
        },
      ],
      { 'xl/worksheets/moved.xml': '<replaced/>', 'docProps/app.xml': '<app/>' },
    );

    expect(Buffer.isBuffer(file)).toBe(true);
    expect(partsOf(file)).toEqual([
      [
        '[Content_Types].xml',
        `${DECL}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">` +
          '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
          '<Default Extension="xml" ContentType="application/xml"/>' +
          '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
          `<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${SHEET_TYPE}"/>` +
          `<Override PartName="/xl/worksheets/moved.xml" ContentType="${SHEET_TYPE}"/>` +
          '</Types>',
      ],
      [
        '_rels/.rels',
        `${DECL}<Relationships xmlns="${PKG_RELS_NS}">` +
          `<Relationship Id="rId1" Type="${DOC_RELS_NS}/officeDocument" Target="xl/workbook.xml"/>` +
          '</Relationships>',
      ],
      [
        'xl/workbook.xml',
        `${DECL}<workbook xmlns="${MAIN_NS}" xmlns:r="${DOC_RELS_NS}"><sheets>` +
          '<sheet name="S&amp;1" sheetId="1" r:id="rId1"/>' +
          '<sheet name="Two" sheetId="2" r:id="rId2"/>' +
          '</sheets></workbook>',
      ],
      [
        'xl/_rels/workbook.xml.rels',
        `${DECL}<Relationships xmlns="${PKG_RELS_NS}">` +
          `<Relationship Id="rId1" Type="${DOC_RELS_NS}/worksheet" Target="worksheets/sheet1.xml"/>` +
          `<Relationship Id="rId2" Type="${DOC_RELS_NS}/worksheet" Target="/xl/worksheets/moved.xml"/>` +
          '</Relationships>',
      ],
      [
        'xl/worksheets/sheet1.xml',
        `${DECL}<x:worksheet xmlns:x="${MAIN_NS}"><x:dimension ref="A1:C2"/><x:sheetData>` +
          '<x:row r="1"><x:c r="A1" t="inlineStr"><x:is><x:t>a&amp;&lt;&gt;&quot;&apos;</x:t></x:is></x:c>' +
          '<x:c r="B1"><x:v>7</x:v></x:c></x:row>' +
          '<x:row r="2"><x:c r="B2"><x:v>1.5</x:v></x:c></x:row>' +
          '</x:sheetData></x:worksheet>',
      ],
      ['xl/worksheets/moved.xml', '<replaced/>'],
      ['docProps/app.xml', '<app/>'],
    ]);
  });
});
