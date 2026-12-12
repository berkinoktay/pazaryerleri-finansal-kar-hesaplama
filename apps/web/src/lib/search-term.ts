/**
 * The form a text is compared in by the client-side list searches: lower-cased with Turkish
 * rules (İ → i, I → ı), then the dotless ı read as i. A capital I is ambiguous (a Turkish
 * "IŞIK" means ı, a brand like "IPHONE" means i), so the two letters match each other on both
 * sides of the comparison.
 */
export function foldSearchText(text: string): string {
  return text.toLocaleLowerCase('tr').replaceAll('ı', 'i');
}

/**
 * The form a typed search term is matched in: trimmed, then folded like the searched text
 * (`foldSearchText`). The client-side list filters compare against it, and a table's
 * `rowSetKey` reads the same value, so an edit that keeps the matches (a trailing space, a
 * letter case) keeps the table's page and selection.
 */
export function normalizeSearchTerm(term: string): string {
  return foldSearchText(term.trim());
}
