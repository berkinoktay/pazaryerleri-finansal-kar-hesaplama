import { MAX_PATCH_NUMBER_LENGTH, MAX_PATCH_TEXT_LENGTH } from '../constants';
import { isPlainDecimal, isWritableText, needsSpacePreserve } from '../patch/cell-values';
import {
  inlineStringCellXml,
  numberCellXml,
  renderWorksheetXml,
  zipWorkbookPackage,
} from './workbook-package';

// Builds a new one-sheet .xlsx from cell values, for downloads that are generated
// rather than patched from a stored upload. Every value is checked before any byte is
// written; a value the workbook could not carry or read back unchanged throws Error
// (a caller bug, never a property of user input the caller has not validated).

/**
 * One cell to write. `text` becomes an inline string; `decimal` becomes a number cell
 * whose `<v>` is the string itself, so it must be a plain decimal (optional minus, no
 * leading zeros, optional fraction, no exponent, sign or separators: "12.50", "0.10",
 * "1000.00"). It is never turned into a JavaScript number. `null` writes no cell.
 */
export type WriteCell =
  | { readonly kind: 'text'; readonly value: string }
  | { readonly kind: 'decimal'; readonly value: string }
  | null;

export interface SingleSheetWorkbookInput {
  readonly sheetName: string;
  /** Row by row from A1; a row's cells from column A. An empty row is kept. */
  readonly rows: ReadonlyArray<ReadonlyArray<WriteCell>>;
}

// Excel's limits on a sheet name.
const MAX_SHEET_NAME_LENGTH = 31;
const FORBIDDEN_SHEET_NAME_CHARACTERS = ['[', ']', ':', '*', '?', '/', '\\'] as const;
const APOSTROPHE = "'";
// The name is written into an XML attribute, where a parser turns TAB and LF into
// spaces, so a name holding them would not read back as itself. Excel refuses every
// C0 control character in a sheet name anyway.
const FIRST_NON_CONTROL_CODE = 0x20;

function hasC0Control(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    if (text.charCodeAt(index) < FIRST_NON_CONTROL_CODE) return true;
  }
  return false;
}

function assertSheetName(name: string): void {
  if (name.length < 1 || name.length > MAX_SHEET_NAME_LENGTH) {
    throw new Error(
      `Sheet name must be 1 to ${MAX_SHEET_NAME_LENGTH} characters long, got ${name.length}`,
    );
  }
  if (FORBIDDEN_SHEET_NAME_CHARACTERS.some((character) => name.includes(character))) {
    throw new Error('Sheet name holds a character Excel refuses: [ ] : * ? / \\');
  }
  if (name.startsWith(APOSTROPHE) || name.endsWith(APOSTROPHE)) {
    throw new Error('Sheet name must not start or end with an apostrophe');
  }
  if (hasC0Control(name)) {
    throw new Error('Sheet name holds a control character (TAB and line breaks included)');
  }
  if (!isWritableText(name)) {
    throw new Error('Sheet name holds a character XML cannot carry or an Excel _xHHHH_ escape');
  }
}

function textCellXml(p: string, ref: string, value: string): string {
  if (value.length > MAX_PATCH_TEXT_LENGTH) {
    throw new Error(
      `Cell ${ref}: text is ${value.length} characters long, above Excel's ${MAX_PATCH_TEXT_LENGTH}`,
    );
  }
  if (!isWritableText(value)) {
    throw new Error(
      `Cell ${ref}: text holds a character XML cannot carry or an Excel _xHHHH_ escape`,
    );
  }
  return inlineStringCellXml(p, ref, value, needsSpacePreserve(value));
}

function decimalCellXml(p: string, ref: string, value: string): string {
  // Same length cap as the patch path (`cell-values.ts`): a longer string would not
  // read back as the value it spells.
  if (value.length > MAX_PATCH_NUMBER_LENGTH) {
    throw new Error(
      `Cell ${ref}: decimal value is ${value.length} characters long, above ${MAX_PATCH_NUMBER_LENGTH}`,
    );
  }
  if (!isPlainDecimal(value)) {
    throw new Error(`Cell ${ref}: decimal value is not a plain decimal string`);
  }
  return numberCellXml(p, ref, value);
}

function writeCellXml(p: string, ref: string, cell: WriteCell): string {
  if (cell === null) return '';
  switch (cell.kind) {
    case 'text':
      return textCellXml(p, ref, cell.value);
    case 'decimal':
      return decimalCellXml(p, ref, cell.value);
    default: {
      const _exhaustive: never = cell;
      throw new Error(`Unhandled write cell kind: ${String(_exhaustive)}`);
    }
  }
}

/**
 * A workbook with one sheet named `sheetName` holding `rows`, as .xlsx bytes. Throws
 * Error when the sheet name breaks Excel's rules (1 to 31 characters, none of
 * `[ ] : * ? / \`, no leading or trailing apostrophe, only characters XML can carry),
 * when a text cell is longer than Excel's cell limit or holds a character XML cannot
 * carry (CR included) or an Excel `_xHHHH_` escape, or when a decimal cell is not a
 * plain decimal string.
 */
export function writeSingleSheetWorkbook(input: SingleSheetWorkbookInput): Uint8Array {
  assertSheetName(input.sheetName);
  const xml = renderWorksheetXml(input.rows, writeCellXml);
  return zipWorkbookPackage([{ name: input.sheetName, xml }]);
}
