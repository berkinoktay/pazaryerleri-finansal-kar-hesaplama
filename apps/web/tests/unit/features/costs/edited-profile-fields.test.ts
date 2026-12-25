import { describe, expect, it } from 'vitest';

import { editedProfileFields } from '@/features/costs/lib/edited-profile-fields';
import {
  CostChargeBasis,
  CostProfileType,
  type CostProfile,
} from '@/features/costs/types/cost-profile.types';
import type { CostProfileFormValues } from '@/features/costs/validation/cost-profile.schema';

const PROFILE: CostProfile = {
  id: '00000000-0000-0000-0000-000000000001',
  organizationId: '00000000-0000-0000-0000-000000000002',
  storeId: '00000000-0000-0000-0000-000000000003',
  name: 'Gift card',
  type: CostProfileType.OTHER,
  chargeBasis: CostChargeBasis.PER_UNIT,
  amountGross: '10.00',
  vatRate: 20,
  note: 'Printed',
  archivedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  createdBy: null,
  updatedBy: null,
};

const LOADED: CostProfileFormValues = {
  name: PROFILE.name,
  type: PROFILE.type,
  chargeBasis: PROFILE.chargeBasis,
  amountGross: PROFILE.amountGross,
  vatRate: PROFILE.vatRate,
  note: PROFILE.note,
};

describe('editedProfileFields', () => {
  it('sends nothing when no field changed', () => {
    expect(editedProfileFields(PROFILE, LOADED)).toStrictEqual({});
  });

  it.each([
    ['name', { name: 'Gift box' }, { name: 'Gift box' }],
    ['amount', { amountGross: '12.50' }, { amountGross: '12.50' }],
    ['VAT rate', { vatRate: 10 }, { vatRate: 10 }],
    ['VAT rate of zero', { vatRate: 0 }, { vatRate: 0 }],
    [
      'charge basis',
      { chargeBasis: CostChargeBasis.PER_ORDER },
      { chargeBasis: CostChargeBasis.PER_ORDER },
    ],
    ['note', { note: 'Plain' }, { note: 'Plain' }],
    ['cleared note', { note: '  ' }, { note: null }],
  ] satisfies [string, Partial<CostProfileFormValues>, object][])(
    'sends only the changed field: %s',
    (_field, change, expected) => {
      expect(editedProfileFields(PROFILE, { ...LOADED, ...change })).toStrictEqual(expected);
    },
  );

  it('the same value in another notation is not a change', () => {
    const values = { ...LOADED, name: ' Gift card ', amountGross: '10' };
    expect(editedProfileFields(PROFILE, values)).toStrictEqual({});
    expect(
      editedProfileFields({ ...PROFILE, note: null }, { ...LOADED, note: '  ' }),
    ).toStrictEqual({});
  });

  it('never sends the role, nor a basis for a product cost', () => {
    const purchase: CostProfile = { ...PROFILE, type: CostProfileType.COGS };
    expect(
      editedProfileFields(purchase, {
        ...LOADED,
        type: CostProfileType.OTHER,
        chargeBasis: CostChargeBasis.PER_ORDER,
      }),
    ).toStrictEqual({});
  });
});
