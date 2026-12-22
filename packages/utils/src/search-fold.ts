/**
 * The form a text is compared in by the list searches: lower-cased with Turkish
 * rules (İ → i, I → ı), then the dotless ı read as i. A capital I is ambiguous (a Turkish
 * "IŞIK" means ı, a brand like "IPHONE" means i), so the two letters match each other on both
 * sides of the comparison. Letters written as a base letter plus a combining mark (text
 * pasted from a macOS file name) are composed first.
 */
export function foldSearchText(text: string): string {
  return text.normalize('NFC').toLocaleLowerCase('tr').replaceAll('ı', 'i');
}
