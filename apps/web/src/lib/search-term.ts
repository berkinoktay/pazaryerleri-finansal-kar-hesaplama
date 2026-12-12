/**
 * The form a typed search term is matched in: trimmed, then lower-cased with Turkish rules
 * (İ → i, I → ı). The client-side list filters compare against it, and a table's `rowSetKey`
 * reads the same value, so an edit that keeps the matches (a trailing space, a letter case)
 * keeps the table's page and selection.
 */
export function normalizeSearchTerm(term: string): string {
  return term.trim().toLocaleLowerCase('tr');
}
