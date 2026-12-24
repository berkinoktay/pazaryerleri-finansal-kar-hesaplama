import { CostChargeBasis } from '@pazarsync/db/enums';

import {
  CostProfileType,
  type CostProfile,
  type ListVariantCostProfilesResponse,
  type VariantCostProfile,
} from '@/features/costs/types/cost-profile.types';

// Shared builders for the cost wire types. Every MSW handler of the variant
// cost-profile route (GET .../variants/{variantId}/cost-profiles) answers through
// makeVariantCostProfilesResponse, so a contract change after `pnpm api:sync` is
// absorbed here and no test hands a field `undefined` where the wire sends null.
//
// Defaults describe a variant with no cost at all: no shared profile, no quick
// amount, no total and no default VAT rate. A listed profile without a link quantity
// gets 1, the quantity of a link nobody changed. Ids are deterministic; pass explicit
// ids whenever a test renders several profiles that must stay distinct.

const DEFAULT_ORG_ID = '00000000-0000-0000-0000-000000000001';
const DEFAULT_STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const DEFAULT_TIMESTAMP = '2026-05-01T00:00:00Z';

export function makeCostProfile(overrides: Partial<CostProfile> = {}): CostProfile {
  return {
    id: 'profile-uuid-001',
    organizationId: DEFAULT_ORG_ID,
    storeId: DEFAULT_STORE_ID,
    name: 'Profile',
    type: CostProfileType.COGS,
    chargeBasis: CostChargeBasis.PER_UNIT,
    amountGross: '25.00',
    vatRate: 18,
    note: null,
    archivedAt: null,
    createdBy: null,
    updatedBy: null,
    createdAt: DEFAULT_TIMESTAMP,
    updatedAt: DEFAULT_TIMESTAMP,
    ...overrides,
  };
}

type VariantCostProfilesOverrides = Partial<Omit<ListVariantCostProfilesResponse, 'data'>> & {
  data?: readonly (CostProfile & Partial<Pick<VariantCostProfile, 'linkQuantity'>>)[];
};

export function makeVariantCostProfilesResponse({
  data = [],
  ...overrides
}: VariantCostProfilesOverrides = {}): ListVariantCostProfilesResponse {
  return {
    quickAmount: null,
    currentCostTry: null,
    perOrderCostTry: null,
    defaultQuickVatRate: null,
    ...overrides,
    data: data.map((profile) => ({ ...profile, linkQuantity: profile.linkQuantity ?? 1 })),
  };
}
