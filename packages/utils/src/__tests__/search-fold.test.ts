import { describe, expect, it } from 'vitest';

import { foldSearchText } from '../search-fold';

describe('foldSearchText', () => {
  it('lower-cases with Turkish rules and reads the dotless ı as i', () => {
    expect(foldSearchText('İSTANBUL')).toBe('istanbul');
    expect(foldSearchText('IŞIK')).toBe('işik');
    expect(foldSearchText('Kılıf')).toBe('kilif');
  });

  it('lets a capital I typed for a brand match its lowercase i', () => {
    expect(foldSearchText('iPhone 15 Kılıf').includes(foldSearchText('IPHONE'))).toBe(true);
  });

  it('keeps a Turkish capital I matching its dotless ı', () => {
    expect(foldSearchText('Işıklı Ayna').includes(foldSearchText('IŞIKLI'))).toBe(true);
  });
});
