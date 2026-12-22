import { describe, expect, it } from 'vitest';

import { isCostProfileType } from '@/features/costs/types/cost-profile.types';

describe('isCostProfileType', () => {
  it('accepts the two roles', () => {
    expect(isCostProfileType('COGS')).toBe(true);
    expect(isCostProfileType('OTHER')).toBe(true);
  });

  it('refuses a retired type and an empty value', () => {
    expect(isCostProfileType('PACKAGING')).toBe(false);
    expect(isCostProfileType('')).toBe(false);
  });
});
