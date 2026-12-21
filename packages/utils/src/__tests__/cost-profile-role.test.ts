import { CostProfileType } from '@pazarsync/db/enums';
import { describe, expect, it } from 'vitest';

import { isPurchaseCostType, PURCHASE_COST_PROFILE_TYPE } from '../cost-profile-role';

// One predicate answers "is this the purchase role" for the engine, the API and the web.
// The cases iterate the enum, so they hold whatever members the enum has.

describe('PURCHASE_COST_PROFILE_TYPE', () => {
  it('is COGS', () => {
    expect(PURCHASE_COST_PROFILE_TYPE).toBe(CostProfileType.COGS);
  });
});

describe('isPurchaseCostType', () => {
  it('is true for COGS', () => {
    expect(isPurchaseCostType(CostProfileType.COGS)).toBe(true);
  });

  it.each(Object.values(CostProfileType).filter((type) => type !== PURCHASE_COST_PROFILE_TYPE))(
    'is false for %s',
    (type) => {
      expect(isPurchaseCostType(type)).toBe(false);
    },
  );
});
