import { describe, expect, it } from 'vitest';

import { isRestoreLinksMode } from '@/features/costs/lib/restore-links';

describe('isRestoreLinksMode', () => {
  it('accepts both restore modes', () => {
    expect(isRestoreLinksMode('KEEP')).toBe(true);
    expect(isRestoreLinksMode('REMOVE')).toBe(true);
  });

  it('rejects any other radio value', () => {
    expect(isRestoreLinksMode('')).toBe(false);
    expect(isRestoreLinksMode('keep')).toBe(false);
    expect(isRestoreLinksMode('DETACH')).toBe(false);
  });
});
