/**
 * The database half of the list searches' Turkish letter folding. Postgres `lower()`
 * depends on the database locale (a C locale leaves non-ASCII letters as they are) and
 * never maps `I` to `ı`, so a searched column is folded as
 * `lower(translate(column, SEARCH_FOLD_FROM, SEARCH_FOLD_TO))`: locale-independent and
 * the same as `foldSearchText` on the typed term.
 */

import { foldSearchText } from '@pazarsync/utils';

/** The Turkish upper-case letters the database folds before lower(); index-paired with SEARCH_FOLD_TO. */
export const SEARCH_FOLD_FROM = 'İIıÇĞÖŞÜÂÎÛ';
export const SEARCH_FOLD_TO = 'iiiçğöşüâîû';

const LIKE_SPECIAL_CHARACTERS = /[\\%_]/g;

/** `%term%` for a Postgres LIKE over a folded column, with the default backslash escape: the term folded with foldSearchText, its `\`, `%` and `_` escaped. */
export function foldedLikePattern(term: string): string {
  const escaped = foldSearchText(term).replace(LIKE_SPECIAL_CHARACTERS, (character) => {
    return `\\${character}`;
  });
  return `%${escaped}%`;
}
