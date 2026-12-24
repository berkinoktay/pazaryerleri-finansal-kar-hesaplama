import { describe, expect, it } from 'vitest';

import { chargeBasisToSend, isPerOrderExpense } from '@/features/costs/lib/charge-basis';
import {
  CostChargeBasis,
  CostProfileType,
  isCostChargeBasis,
} from '@/features/costs/types/cost-profile.types';

describe('chargeBasisToSend', () => {
  it.each(Object.values(CostChargeBasis))('an extra expense sends its basis %s', (basis) => {
    expect(chargeBasisToSend(CostProfileType.OTHER, basis)).toBe(basis);
  });

  it.each(Object.values(CostChargeBasis))(
    'a product cost sends no basis, also while the form still holds %s',
    (basis) => {
      expect(chargeBasisToSend(CostProfileType.COGS, basis)).toBeUndefined();
    },
  );
});

describe('isPerOrderExpense', () => {
  it.each([
    [CostProfileType.OTHER, CostChargeBasis.PER_ORDER, true],
    [CostProfileType.OTHER, CostChargeBasis.PER_UNIT, false],
    [CostProfileType.COGS, CostChargeBasis.PER_ORDER, false],
    [CostProfileType.COGS, CostChargeBasis.PER_UNIT, false],
  ])('%s charged %s: %s', (type, chargeBasis, expected) => {
    expect(isPerOrderExpense({ type, chargeBasis })).toBe(expected);
  });
});

describe('isCostChargeBasis', () => {
  it("accepts exactly the enum's values", () => {
    expect(Object.values(CostChargeBasis).every(isCostChargeBasis)).toBe(true);
    expect(isCostChargeBasis('PER_PARCEL')).toBe(false);
    expect(isCostChargeBasis('')).toBe(false);
  });
});
