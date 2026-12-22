import { foldSearchText } from '@pazarsync/utils';
import { describe, expect, it } from 'vitest';

import { foldedLikePattern, SEARCH_FOLD_FROM, SEARCH_FOLD_TO } from '@/lib/search-like';

describe('foldedLikePattern', () => {
  it('folds a dotted capital I to i', () => {
    expect(foldedLikePattern('İp')).toBe('%ip%');
  });

  it('folds a Turkish capital word like the searched text', () => {
    expect(foldedLikePattern('IŞIK')).toBe('%işik%');
  });

  it('escapes every backslash, percent sign and underscore with a backslash', () => {
    expect(foldedLikePattern('%50_a\\')).toBe('%\\%50\\_a\\\\%');
  });
});

describe('SEARCH_FOLD_FROM and SEARCH_FOLD_TO', () => {
  it('pair letters of the same length', () => {
    expect([...SEARCH_FOLD_FROM]).toHaveLength([...SEARCH_FOLD_TO].length);
  });

  it('map each letter to what foldSearchText makes of it', () => {
    const from = [...SEARCH_FOLD_FROM];
    const to = [...SEARCH_FOLD_TO];
    from.forEach((letter, index) => {
      expect(foldSearchText(letter)).toBe(to[index]);
    });
  });
});
