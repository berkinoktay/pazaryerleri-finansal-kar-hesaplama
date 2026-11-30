import {
  inlineStringCellXml,
  numberCellXml,
  renderWorksheetXml,
  zipWorkbookPackage,
  type WorkbookPackageSheet,
} from '../write/workbook-package';

// Test-only builder for hand-shaped .xlsx packages. Engine tests use it to craft
// the exact XML a hostile or unusual workbook carries (namespace prefixes,
// relocated worksheet parts, bogus <dimension> refs) without a binary fixture.
// Exposed to other workspaces through the package's "./testing" export. The XML and
// zip pieces live in src/write (shared with the public single-sheet writer); this
// builder adds no validation on top of them.

/** One sheet of a fixture; `partPath` and `relTarget` default by position. */
export type XlsxFixtureSheet = WorkbookPackageSheet;

type FixtureCell = string | number | null;

function cellXml(p: string, ref: string, value: FixtureCell): string {
  if (value === null) return '';
  if (typeof value === 'number') return numberCellXml(p, ref, String(value));
  return inlineStringCellXml(p, ref, value, false);
}

/**
 * Renders a worksheet part. Strings become inline-string cells, numbers become
 * `<v>` cells, nulls are skipped; every row and cell carries its `r` reference.
 * `prefix: 'x'` binds the SpreadsheetML namespace to `x:` and prefixes every
 * element; `dimension` emits `<dimension ref>` before `<sheetData>`.
 */
export function worksheetXml(
  rows: ReadonlyArray<ReadonlyArray<FixtureCell>>,
  opts: { readonly prefix?: string; readonly dimension?: string } = {},
): string {
  return renderWorksheetXml(rows, cellXml, opts);
}

/**
 * Zips a minimal workbook: `[Content_Types].xml` (one Override per sheet part),
 * `_rels/.rels`, `xl/workbook.xml`, `xl/_rels/workbook.xml.rels` and each sheet.
 * `extraEntries` are added last and may replace any generated part.
 */
export function buildXlsxFixture(
  sheets: readonly XlsxFixtureSheet[],
  extraEntries: Readonly<Record<string, string>> = {},
): Buffer {
  return Buffer.from(zipWorkbookPackage(sheets, extraEntries));
}
