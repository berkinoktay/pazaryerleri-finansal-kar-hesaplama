import { describe, expect, it } from 'vitest';

import { foldSearchText, normalizeSearchTerm } from '@/lib/search-term';

describe('foldSearchText', () => {
  it('lower-cases with Turkish rules and reads the dotless ı as i', () => {
    expect(foldSearchText('İSTANBUL')).toBe('istanbul');
    expect(foldSearchText('IŞIK')).toBe('işik');
    expect(foldSearchText('Kılıf')).toBe('kilif');
  });

  it('lets a capital I typed for a brand match its lowercase i', () => {
    expect(foldSearchText('iPhone 15 Kılıf').includes(normalizeSearchTerm('IPHONE'))).toBe(true);
  });

  it('keeps a Turkish capital I matching its dotless ı', () => {
    expect(foldSearchText('Işıklı Ayna').includes(normalizeSearchTerm('IŞIKLI'))).toBe(true);
  });
});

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
