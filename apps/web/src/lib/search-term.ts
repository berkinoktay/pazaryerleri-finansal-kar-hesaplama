import { foldSearchText } from '@pazarsync/utils';

/**
 * The form a typed search term is matched in: trimmed, then folded like the searched text
 * (`foldSearchText`). The client-side list filters compare against it, and a table's
 * `rowSetKey` reads the same value, so an edit that keeps the matches (a trailing space, a
 * letter case) keeps the table's page and selection.
 */
export function normalizeSearchTerm(term: string): string {
  return foldSearchText(term.trim());
}
