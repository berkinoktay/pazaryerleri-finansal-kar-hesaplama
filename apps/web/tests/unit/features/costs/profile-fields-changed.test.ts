import { describe, expect, it } from 'vitest';

import { editedNote, profileFieldsChanged } from '@/features/costs/lib/profile-fields-changed';
import { CostProfileType, type CostProfile } from '@/features/costs/types/cost-profile.types';
import type { CostProfileFormValues } from '@/features/costs/validation/cost-profile.schema';

const PROFILE: CostProfile = {
  id: 'profile-uuid-0001',
  organizationId: '00000000-0000-0000-0000-000000000001',
  storeId: '00000000-0000-0000-0000-0000000000a1',
  name: 'Hammadde COGS',
  type: CostProfileType.COGS,
  amountGross: '25.50',
  vatRate: 18,
  note: null,
  archivedAt: null,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-04-01T10:00:00Z',
  updatedAt: '2026-04-01T10:00:00Z',
};

const SAVED_VALUES: CostProfileFormValues = {
  name: PROFILE.name,
  type: CostProfileType.COGS,
  amountGross: PROFILE.amountGross,
  vatRate: PROFILE.vatRate,
  note: PROFILE.note,
};

describe('profileFieldsChanged', () => {
  it('the saved values are not a change', () => {
    expect(profileFieldsChanged(PROFILE, SAVED_VALUES)).toBe(false);
  });

  it('the saved amount in any notation is not a change', () => {
    for (const amountGross of ['25,50', '25.5', '25.50']) {
      expect(profileFieldsChanged(PROFILE, { ...SAVED_VALUES, amountGross })).toBe(false);
    }
  });

  it('the saved name with surrounding spaces is not a change; another name is', () => {
    expect(profileFieldsChanged(PROFILE, { ...SAVED_VALUES, name: ' Hammadde COGS ' })).toBe(false);
    expect(profileFieldsChanged(PROFILE, { ...SAVED_VALUES, name: 'Packaging' })).toBe(true);
  });

  it('an empty or whitespace note against no saved note is not a change; a note is', () => {
    for (const note of [null, '', '  ']) {
      expect(profileFieldsChanged(PROFILE, { ...SAVED_VALUES, note })).toBe(false);
    }
    expect(profileFieldsChanged(PROFILE, { ...SAVED_VALUES, note: 'x' })).toBe(true);
  });

  it('the saved note with surrounding spaces is not a change; a cleared note is', () => {
    const withNote = { ...PROFILE, note: 'Fabric' };
    const values = { ...SAVED_VALUES, note: 'Fabric' };
    expect(profileFieldsChanged(withNote, { ...values, note: ' Fabric ' })).toBe(false);
    expect(profileFieldsChanged(withNote, { ...values, note: null })).toBe(true);
    expect(profileFieldsChanged(withNote, { ...values, note: '  ' })).toBe(true);
  });

  it('a changed VAT rate or type is a change', () => {
    expect(profileFieldsChanged(PROFILE, { ...SAVED_VALUES, vatRate: 20 })).toBe(true);
    expect(
      profileFieldsChanged(PROFILE, { ...SAVED_VALUES, type: CostProfileType.PACKAGING }),
    ).toBe(true);
  });
});

describe('editedNote', () => {
  it('an empty or whitespace note is sent as null, which clears the saved note', () => {
    expect(editedNote(null)).toBeNull();
    expect(editedNote('')).toBeNull();
    expect(editedNote('   ')).toBeNull();
  });

  it('a written note is sent as typed', () => {
    expect(editedNote('Fabric and sewing')).toBe('Fabric and sewing');
  });
});
