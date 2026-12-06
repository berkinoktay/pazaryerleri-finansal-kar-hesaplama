import {
  CostProfileType,
  type CostProfile,
  type ListVariantCostProfilesResponse,
} from '@/features/costs/types/cost-profile.types';

// Shared builders for the cost wire types. Every MSW handler of the variant
// cost-profile route (GET .../variants/{variantId}/cost-profiles) answers through
// makeVariantCostProfilesResponse, so a contract change after `pnpm api:sync` is
// absorbed here and no test hands a field `undefined` where the wire sends null.
//
// Defaults describe a variant with no cost at all: no shared profile, no quick
// amount, no total and no default VAT rate. Ids are deterministic; pass explicit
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

export function makeVariantCostProfilesResponse(
  overrides: Partial<ListVariantCostProfilesResponse> = {},
): ListVariantCostProfilesResponse {
  return {
    data: [],
    quickAmount: null,
    currentCostTry: null,
    defaultQuickVatRate: null,
    ...overrides,
  };
}
