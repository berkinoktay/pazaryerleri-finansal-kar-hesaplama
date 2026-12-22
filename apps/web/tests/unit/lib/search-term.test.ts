import { foldSearchText } from '@pazarsync/utils';
import { describe, expect, it } from 'vitest';

import { normalizeSearchTerm } from '@/lib/search-term';

describe('normalizeSearchTerm', () => {
  it('drops the spaces around the term', () => {
    expect(normalizeSearchTerm('  kalem ')).toBe('kalem');
  });

  it('folds the term like the searched text', () => {
    expect(normalizeSearchTerm('İSTANBUL')).toBe('istanbul');
    expect(normalizeSearchTerm('IŞIK')).toBe(foldSearchText('ışık'));
  });

  it('reads a blank term as no term', () => {
    expect(normalizeSearchTerm('   ')).toBe('');
  });

  it('gives a letter-case or trailing-space edit the same term', () => {
    expect(normalizeSearchTerm('Kalem ')).toBe(normalizeSearchTerm('kalem'));
  });
});
