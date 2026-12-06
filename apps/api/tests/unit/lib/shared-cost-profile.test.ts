import { describe, expect, it } from 'vitest';

import { requireSharedProfileName } from '@/lib/shared-cost-profile';

const PROFILE_ID = '00000000-0000-4000-8000-000000000001';

describe('requireSharedProfileName', () => {
  it('returns the name of a named profile', () => {
    expect(requireSharedProfileName({ id: PROFILE_ID, name: 'Kargo Kutusu' })).toBe('Kargo Kutusu');
  });

  it('throws an error naming the profile id when the name is null', () => {
    expect(() => requireSharedProfileName({ id: PROFILE_ID, name: null })).toThrow(PROFILE_ID);
  });
});
