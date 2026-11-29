import { describe, expect, it } from 'vitest';

import { pricedFieldsChanged } from '@/features/costs/lib/priced-fields-changed';
import { CostProfileType, type CostProfile } from '@/features/costs/types/cost-profile.types';
import type { CostProfileFormValues } from '@/features/costs/validation/cost-profile.schema';

const PROFILE: CostProfile = {
  id: 'profile-uuid-0001',
  organizationId: '00000000-0000-0000-0000-000000000001',
  storeId: '00000000-0000-0000-0000-0000000000a1',
  name: 'Raw material',
  type: CostProfileType.COGS,
  amountGross: '45.00',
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

describe('pricedFieldsChanged', () => {
  it('an equal amount in another notation is not a change', () => {
    expect(pricedFieldsChanged(PROFILE, { ...SAVED_VALUES, amountGross: '45' })).toBe(false);
    expect(pricedFieldsChanged(PROFILE, { ...SAVED_VALUES, amountGross: '45.0' })).toBe(false);
    expect(pricedFieldsChanged(PROFILE, SAVED_VALUES)).toBe(false);
  });

  it('a different amount, rate or type is a change', () => {
    expect(pricedFieldsChanged(PROFILE, { ...SAVED_VALUES, amountGross: '45.01' })).toBe(true);
    expect(pricedFieldsChanged(PROFILE, { ...SAVED_VALUES, vatRate: 20 })).toBe(true);
    expect(pricedFieldsChanged(PROFILE, { ...SAVED_VALUES, type: CostProfileType.PACKAGING })).toBe(
      true,
    );
  });

  it('name and note are never a change', () => {
    expect(pricedFieldsChanged(PROFILE, { ...SAVED_VALUES, name: 'Renamed' })).toBe(false);
    expect(pricedFieldsChanged(PROFILE, { ...SAVED_VALUES, note: 'A new note' })).toBe(false);
    expect(
      pricedFieldsChanged(PROFILE, { ...SAVED_VALUES, name: 'Renamed', note: 'A new note' }),
    ).toBe(false);
  });
});
