/**
 * Shared types for the costs feature slice.
 *
 * Re-exports API shapes from @pazarsync/api-client and domain enums from
 * @pazarsync/db/enums — single source of truth, no string-literal duplicates
 * per feedback_no_string_literal_enum_duplicates.
 */

import type { components } from '@pazarsync/api-client';
import { CostChargeBasis, CostProfileType } from '@pazarsync/db/enums';
import { isPurchaseCostType } from '@pazarsync/utils';

// ─── Domain enums (from Prisma-generated enums) ────────────────────────
// Never redeclare as string literals — the enum VALUES live exactly once
// in schema.prisma and flow here after `pnpm db:generate`.
export { CostChargeBasis, CostProfileType };

export type { CostProfileType as CostProfileTypeValue } from '@pazarsync/db/enums';

// ─── API response / request shapes ────────────────────────────────────
export type CostProfile = components['schemas']['CostProfile'];
/** A row of the profile list: the profile plus how many listed variants use it. */
export type CostProfileListItem = components['schemas']['CostProfileListItem'];
/** A cost profile as one variant links it: the profile plus the quantity of that link. */
export type VariantCostProfile = components['schemas']['VariantCostProfile'];
export type CostProfileVersion = components['schemas']['CostProfileVersion'];
export type CreateCostProfileInput = components['schemas']['CreateCostProfileInput'];
export type UpdateCostProfileInput = components['schemas']['UpdateCostProfileInput'];
export type ListCostProfilesResponse = components['schemas']['ListCostProfilesResponse'];
export type ListCostProfileVersionsResponse =
  components['schemas']['ListCostProfileVersionsResponse'];
export type AttachResponse = components['schemas']['AttachResponse'];
export type DetachResponse = components['schemas']['DetachResponse'];
export type ReplaceResponse = components['schemas']['ReplaceResponse'];
export type CostLinkQuantityResponse = components['schemas']['CostLinkQuantityResponse'];
export type RestoreCostProfileInput = components['schemas']['RestoreCostProfileInput'];
/**
 * What a restore does with the profile's links. The wire field is optional (the API
 * reads an omitted one as KEEP), so the alias strips `undefined`: the web always sends it.
 */
export type RestoreLinksMode = NonNullable<RestoreCostProfileInput['links']>;
export type RestoreCostProfileResponse = components['schemas']['RestoreCostProfileResponse'];
export type ListVariantCostProfilesResponse =
  components['schemas']['ListVariantCostProfilesResponse'];
export type SetQuickCostResponse = components['schemas']['SetQuickCostResponse'];
export type ClearQuickCostResponse = components['schemas']['ClearQuickCostResponse'];
/**
 * A variant's quick purchase amount. The generated schema already carries
 * `| null`, so the alias strips it: `QuickAmount | null` then means what it says.
 */
export type QuickAmount = NonNullable<components['schemas']['QuickAmount']>;
export type CursorMeta = components['schemas']['CursorMeta'];

// ─── Profile role ──────────────────────────────────────────────────────
/**
 * True when the profile is a product cost, the purchase cost (its wire `type` is
 * COGS); false for an extra expense (OTHER). The web's profile-shaped entry point to
 * `isPurchaseCostType` from `@pazarsync/utils`, the one role predicate the engine,
 * the API and the web share.
 */
export function isPurchaseProfile(profile: Pick<CostProfile, 'type'>): boolean {
  return isPurchaseCostType(profile.type);
}

const COST_PROFILE_TYPE_SET: ReadonlySet<string> = new Set(Object.values(CostProfileType));

/**
 * True when the text is one of the current profile roles. Guards a value read from
 * outside the typed client (a tab's value, a version row's stored type) before it is
 * used as a role.
 */
export function isCostProfileType(value: string): value is CostProfileType {
  return COST_PROFILE_TYPE_SET.has(value);
}

// ─── Charge basis ──────────────────────────────────────────────────────
const COST_CHARGE_BASIS_SET: ReadonlySet<string> = new Set(Object.values(CostChargeBasis));

/**
 * True when the text is one of the ways an extra expense is charged. Guards a value read
 * from outside the typed client (a radio's value, a version row's stored basis) before it
 * is used as a basis.
 */
export function isCostChargeBasis(value: string): value is CostChargeBasis {
  return COST_CHARGE_BASIS_SET.has(value);
}

// ─── List filter shape ─────────────────────────────────────────────────
export interface ListCostProfileFilters {
  type?: CostProfileType;
  archived?: 'true' | 'false';
  q?: string;
  cursor?: string;
  limit?: number;
}
