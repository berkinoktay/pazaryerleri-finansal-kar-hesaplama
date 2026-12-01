/**
 * The seller's own shipping tariff as an Excel file (A project PR-6a): the template the
 * seller downloads and the upload read back into rows.
 *
 * One sheet, named and headed by `OWN_SHIPPING_TARIFF_LABELS`: column "desi" (the desi
 * tier) and column "price" (VAT excluded, TRY), found by header in any order. Each data
 * row, numbered as the spreadsheet numbers it (the header is row 1):
 *   - a blank price skips the row, whatever its desi holds (the template lists every
 *     tier; the seller fills only the ones they price);
 *   - the desi must be an unsigned integer in the upload range, read strictly: a
 *     fraction is refused, never truncated;
 *   - a desi already seen in the file is a duplicate (reported on its later row);
 *   - the price must be a decimal >= 0 with at most two fraction digits that fits the
 *     stored column. A number cell is first normalised to Excel's 15 significant digits,
 *     so binary float noise (`12.100000000000001`) reads as the value the seller typed; a
 *     text cell is read as written with the engine's plain decimal grammar, which takes
 *     `12,50` and `12.50` but refuses a currency suffix (`12,50 TL`), and its written
 *     fraction digits count (`1.250` is refused, never read as 1.25).
 * Any refusal answers field-level issues (at most OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS,
 * in row order) and no rows; a file whose sheet, headers or package cannot be read is one
 * `file` issue. Money stays decimal.js end to end; no price becomes a JavaScript number.
 */

import { Decimal } from 'decimal.js';

import type { CurrentOwnShippingTariff } from '@pazarsync/profit';
import {
  cellDecimal,
  cellInt,
  columnIndex,
  defineLayout,
  header,
  readWorkbookGrid,
  resolveLayout,
  SpreadsheetFileError,
  writeSingleSheetWorkbook,
  type CellRow,
  type SheetData,
  type SheetSelector,
  type WriteCell,
} from '@pazarsync/spreadsheet';
import { syncLog } from '@pazarsync/sync-core';

import {
  OWN_SHIPPING_TARIFF_MAX_DESI,
  OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS,
  OWN_SHIPPING_TARIFF_MIN_DESI,
  OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI,
} from '../config/own-shipping-tariff';
import { OWN_SHIPPING_TARIFF_LABELS } from '../config/own-shipping-tariff.labels';
import { IMPORT_BUSY_RETRY_AFTER_SECONDS } from '../config/workbook-limits';
import { ImportBusyError, type ValidationIssue } from '../lib/errors';
import type { OwnTariffRowInput } from './own-shipping-tariff.service';

/** Issue code on `file`: not an xlsx, no tariff sheet, or a header row without both headers. */
export const OWN_TARIFF_FILE_INVALID = 'OWN_TARIFF_FILE_INVALID';
/** Issue code on `file`: a readable file without a single priced row. */
export const OWN_TARIFF_FILE_EMPTY = 'OWN_TARIFF_FILE_EMPTY';
/** Issue code on `rows.<row>.desi`: not an integer in the upload range (`meta.row`, `meta.max`). */
export const OWN_TARIFF_DESI_INVALID = 'OWN_TARIFF_DESI_INVALID';
/** Issue code on `rows.<row>.desi`: a desi an earlier row of the file already has (`meta.row`). */
export const OWN_TARIFF_DESI_DUPLICATE = 'OWN_TARIFF_DESI_DUPLICATE';
/** Issue code on `rows.<row>.price`: not a decimal >= 0 with at most two fraction digits in range (`meta.row`). */
export const OWN_TARIFF_PRICE_INVALID = 'OWN_TARIFF_PRICE_INVALID';

/** The rows of an accepted upload, or the issues of a refused one. */
export type OwnTariffParseResult =
  | { readonly kind: 'rows'; readonly rows: readonly OwnTariffRowInput[] }
  | { readonly kind: 'issues'; readonly issues: readonly ValidationIssue[] };

// Excel keeps 15 significant digits of a number; anything past them in a number cell is
// binary float noise, not something the seller typed.
const EXCEL_SIGNIFICANT_DIGITS = 15;
// `own_shipping_tariff_rows.price_net` is numeric(10,2).
const PRICE_FRACTION_DIGITS = 2;
const PRICE_NET_MAX = new Decimal('99999999.99');
const ZERO = new Decimal(0);

const OWN_TARIFF_SHEET: SheetSelector = { by: 'name', name: OWN_SHIPPING_TARIFF_LABELS.sheetName };

const OWN_TARIFF_LAYOUT = defineLayout({
  headerLookahead: 0,
  required: {
    desi: header(OWN_SHIPPING_TARIFF_LABELS.desiHeader),
    price: header(OWN_SHIPPING_TARIFF_LABELS.priceHeader),
  },
  optional: {},
  blocks: {},
});

function fileIssue(code: string): OwnTariffParseResult {
  return { kind: 'issues', issues: [{ field: 'file', code }] };
}

/** An empty cell: absent, null or whitespace-only text. A boolean or a date is not blank. */
function isBlankCell(value: unknown): boolean {
  return (
    value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
  );
}

/** The cell's desi tier, or null when it is not an unsigned integer in the upload range. */
function readDesi(row: CellRow, idx: number): number | null {
  const desi = cellInt(row, idx, 'strict');
  if (desi === null || desi < OWN_SHIPPING_TARIFF_MIN_DESI || desi > OWN_SHIPPING_TARIFF_MAX_DESI) {
    return null;
  }
  return desi;
}

/** The cell's VAT-excluded price, or null when the file module's price rule refuses it. */
function readPrice(row: CellRow, idx: number): Decimal | null {
  const text = cellDecimal(row, idx, 'plain');
  if (text === null) return null;
  const isNumberCell = typeof row[idx] === 'number';
  const written = new Decimal(text);
  const price = isNumberCell ? written.toSignificantDigits(EXCEL_SIGNIFICANT_DIGITS) : written;
  // A number cell counts the digits of its normalised value; a text cell counts the digits
  // written, trailing zeros included, so "1.250" (1 250 in Turkish notation) is refused
  // rather than read as 1.25.
  const fractionDigits = isNumberCell ? price.decimalPlaces() : writtenFractionDigits(text);
  if (price.lt(ZERO) || price.gt(PRICE_NET_MAX) || fractionDigits > PRICE_FRACTION_DIGITS) {
    return null;
  }
  return price;
}

/** The digits after the point of a plain decimal string ("12.500" -> 3, "12" -> 0). */
function writtenFractionDigits(plain: string): number {
  const point = plain.indexOf('.');
  return point < 0 ? 0 : plain.length - point - 1;
}

/**
 * The rows of an uploaded tariff sheet's grid (grid index `i` is spreadsheet row `i + 1`),
 * or its issues; see the module comment for the rules.
 */
export function validateOwnTariffGrid(grid: SheetData): OwnTariffParseResult {
  const layout = resolveLayout(OWN_TARIFF_LAYOUT, grid);
  if (layout === null) return fileIssue(OWN_TARIFF_FILE_INVALID);
  const desiIdx = columnIndex(OWN_TARIFF_LAYOUT, layout, 'desi');
  const priceIdx = columnIndex(OWN_TARIFF_LAYOUT, layout, 'price');
  if (desiIdx === null || priceIdx === null) return fileIssue(OWN_TARIFF_FILE_INVALID);

  const rows: OwnTariffRowInput[] = [];
  const issues: ValidationIssue[] = [];
  const seen = new Set<number>();
  for (let index = layout.headerRowIndex + 1; index < grid.length; index += 1) {
    const cells = grid[index] ?? [];
    if (isBlankCell(cells[priceIdx])) continue;

    const row = index + 1;
    const desi = readDesi(cells, desiIdx);
    const price = readPrice(cells, priceIdx);
    if (desi === null) {
      issues.push({
        field: `rows.${row}.desi`,
        code: OWN_TARIFF_DESI_INVALID,
        meta: { row, max: OWN_SHIPPING_TARIFF_MAX_DESI },
      });
    } else if (seen.has(desi)) {
      issues.push({ field: `rows.${row}.desi`, code: OWN_TARIFF_DESI_DUPLICATE, meta: { row } });
    } else {
      seen.add(desi);
      if (price !== null) rows.push({ desi, priceNet: price });
    }
    if (price === null) {
      issues.push({ field: `rows.${row}.price`, code: OWN_TARIFF_PRICE_INVALID, meta: { row } });
    }
    if (issues.length >= OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS) break;
  }

  if (issues.length > 0) {
    return { kind: 'issues', issues: issues.slice(0, OWN_SHIPPING_TARIFF_MAX_REPORTED_ERRORS) };
  }
  if (rows.length === 0) return fileIssue(OWN_TARIFF_FILE_EMPTY);
  return { kind: 'rows', rows };
}

/**
 * An engine refusal of the upload as one `file` issue, logged with the engine code only
 * (a fixed name, never file content). A full parse queue is the 503 every import answers;
 * anything that is not an engine refusal is rethrown.
 */
function rejectedFile(err: unknown): OwnTariffParseResult {
  if (!(err instanceof SpreadsheetFileError)) throw err;
  if (err.code === 'ENGINE_BUSY') throw new ImportBusyError(IMPORT_BUSY_RETRY_AFTER_SECONDS);
  syncLog.info('own-shipping-tariff.upload-rejected', { code: err.code });
  return fileIssue(OWN_TARIFF_FILE_INVALID);
}

/**
 * Reads an uploaded file's tariff sheet (strictly by name, in the parse worker) and
 * validates its rows. Throws ImportBusyError when the parse queue is busy.
 */
export async function parseOwnTariffWorkbook(file: Buffer): Promise<OwnTariffParseResult> {
  try {
    const grid = await readWorkbookGrid(file, { sheet: OWN_TARIFF_SHEET });
    return validateOwnTariffGrid(grid);
  } catch (err) {
    return rejectedFile(err);
  }
}

/** The desi tiers the template lists: every template tier, then each stored tier above them. */
function templateDesis(current: CurrentOwnShippingTariff): number[] {
  const above = current.rows
    .map((row) => row.desi)
    .filter((desi) => desi > OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI)
    .sort((a, b) => a - b);
  const range = Array.from(
    { length: OWN_SHIPPING_TARIFF_TEMPLATE_MAX_DESI - OWN_SHIPPING_TARIFF_MIN_DESI + 1 },
    (_, offset) => OWN_SHIPPING_TARIFF_MIN_DESI + offset,
  );
  return [...range, ...above];
}

/**
 * The template's rows: the header, then one row per desi tier (ascending) whose price
 * cell holds the current version's stored price, or is empty when it has none.
 */
export function ownTariffTemplateRows(
  current: CurrentOwnShippingTariff,
): ReadonlyArray<ReadonlyArray<WriteCell>> {
  const priceByDesi = new Map(current.rows.map((row) => [row.desi, row.priceNet.toString()]));
  const headerRow: WriteCell[] = [
    { kind: 'text', value: OWN_SHIPPING_TARIFF_LABELS.desiHeader },
    { kind: 'text', value: OWN_SHIPPING_TARIFF_LABELS.priceHeader },
  ];
  const dataRows = templateDesis(current).map((desi): WriteCell[] => {
    const price = priceByDesi.get(desi);
    return [
      { kind: 'decimal', value: String(desi) },
      price === undefined ? null : { kind: 'decimal', value: price },
    ];
  });
  return [headerRow, ...dataRows];
}

/** The template workbook (.xlsx bytes) for the store's current own tariff. */
export function buildOwnTariffTemplate(current: CurrentOwnShippingTariff): Uint8Array {
  return writeSingleSheetWorkbook({
    sheetName: OWN_SHIPPING_TARIFF_LABELS.sheetName,
    rows: ownTariffTemplateRows(current),
  });
}
