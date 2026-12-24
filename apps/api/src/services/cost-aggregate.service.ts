// Per-variant cost aggregate: the TL totals of the active (non-archived) cost profiles
// linked to each variant, read in one raw-SQL query. Every surface that shows a variant's
// current cost (e.g. the products list cost cell) reads it.
//
// Two totals, never added together: currentCostTry is what one unit sold costs, the
// PER_UNIT profiles' amounts, each times its link's quantity; perOrderCostTry is the sum
// of the PER_ORDER profiles' amounts, charged once however many units an order holds, so a
// sum of the two would be wrong for every order of more than one unit. A total is null
// when no profile of its basis is linked, and 0.00 when those linked are 0.
//
// The sums have no DECIMAL cast: an amount is DECIMAL(12,2) and a quantity is an integer,
// so a total keeps two decimals but can be longer than twelve digits, and a cast that
// overflows on one variant would fail the whole page's query.
//
// Status: a variant is costed only by a purchase cost, its quick amount or an active
// product cost (COGS) profile; an extra expense alone leaves it NO_PURCHASE_COST.
// purchase_profile_count is the per-row reading of MISSING_COST_VARIANT_WHERE
// (products-list.service.ts). The totals still sum the active profiles of any role,
// so an extra-expense-only variant has a non-null total and is still missing.
//
// Tenant scope: the variant must belong to the caller's organization AND store;
// the link and the profile must belong to the variant's organization, so a link
// to another organization's profile is never summed. The profile's store is NOT
// filtered: the cost rule (loadSellerInputsAt) is organization-scoped and the
// attach guard already refuses a cross-store attach.
//
// Agreement with the cost rule: the rule reads each link's version in force at the
// day end, this reads the profile row. Every writer of cost_profiles (create,
// update, archive, restore) writes the row and its matching version in one
// transaction with DB-clock stamps, so for an open day the two agree. A profile
// row with no version (no writer creates one) would count here but not in the
// rule.
//
// Scopes: the totals, the counts and the status cover every scope, so a variant's
// quick amount (its LISTING_OWN profile, always a per-unit purchase cost) is a cost like
// any other. Two additive fields split it out: sharedProfileCount counts the SHARED
// profiles only, and quickAmount carries the own profile's amount and VAT.

import { Decimal } from 'decimal.js';

import { prisma } from '@pazarsync/db';
import { CostChargeBasis, CostProfileScope } from '@pazarsync/db/enums';
import { PURCHASE_COST_PROFILE_TYPE } from '@pazarsync/utils';

import { toQuickAmount } from '../validators/product.validator';
import type { CostStatus, VariantCostAggregate } from '../validators/product.validator';

interface CostAggregateRow {
  variant_id: string;
  current_cost_try: unknown; // Decimal from PG, or null when no PER_UNIT profile is linked
  per_order_cost_try: unknown; // Decimal from PG, or null when no PER_ORDER profile is linked
  profile_count: bigint; // Prisma $queryRaw returns bigint for COUNT
  purchase_profile_count: bigint;
  shared_profile_count: bigint;
  quick_amount_gross: unknown; // Decimal from PG, or null when the variant has no quick amount
  quick_vat_rate: unknown; // Decimal from PG, or null when the variant has no quick amount
}

function deriveCostStatus(purchaseProfileCount: number): CostStatus {
  return purchaseProfileCount === 0 ? 'NO_PURCHASE_COST' : 'OK';
}

/** The wire form of one SQL sum: two decimals, or null when nothing was summed. */
function toCostTotal(sum: unknown): string | null {
  return sum === null || sum === undefined ? null : new Decimal(String(sum)).toFixed(2);
}

/**
 * Cost aggregate per variant id, keyed by variant id. A variant outside the
 * (organizationId, storeId) scope is absent from the map. Status is OK when the
 * variant has at least one active purchase cost (COGS) profile of any scope, the quick
 * amount included, NO_PURCHASE_COST otherwise. `currentCostTry` sums the active PER_UNIT
 * profiles of any role, each amount times its link's quantity; `perOrderCostTry` sums the
 * active PER_ORDER profiles' amounts; each is null only when there is no such profile. The
 * counts count profiles of either basis, never pieces. `sharedProfileCount` counts the
 * SHARED profiles only; `quickAmount` is the own profile's amount and VAT, or null.
 */
export async function fetchCostAggregates(args: {
  organizationId: string;
  storeId: string;
  variantIds: readonly string[];
}): Promise<Map<string, VariantCostAggregate>> {
  const { organizationId, storeId, variantIds } = args;
  if (variantIds.length === 0) return new Map();

  // The organization predicates sit in the ON clauses, not in WHERE, so a variant
  // with no matching link or profile still yields a row (count 0). Cast to uuid[]
  // so Postgres can match against the typed column. A variant has at most one own
  // link (owner_variant_id is unique and the purchase-source trigger refuses an own
  // link on another variant), so the two MAX(...) FILTER columns read that one
  // profile; both are NULL when it has none.
  const rows = await prisma.$queryRaw<CostAggregateRow[]>`
    SELECT
      pv.id                                                         AS variant_id,
      SUM(cp.amount_gross * pvcp.quantity) FILTER (
        WHERE cp.charge_basis = ${CostChargeBasis.PER_UNIT}::"CostChargeBasis"
      )                                                             AS current_cost_try,
      SUM(cp.amount_gross) FILTER (
        WHERE cp.charge_basis = ${CostChargeBasis.PER_ORDER}::"CostChargeBasis"
      )                                                             AS per_order_cost_try,
      COUNT(cp.id)                                                  AS profile_count,
      COUNT(cp.id) FILTER (
        WHERE cp.type = ${PURCHASE_COST_PROFILE_TYPE}::"CostProfileType"
      )                                                             AS purchase_profile_count,
      COUNT(cp.id) FILTER (
        WHERE cp.scope = ${CostProfileScope.SHARED}::"CostProfileScope"
      )                                                             AS shared_profile_count,
      MAX(cp.amount_gross) FILTER (
        WHERE cp.scope = ${CostProfileScope.LISTING_OWN}::"CostProfileScope"
      )                                                             AS quick_amount_gross,
      MAX(cp.vat_rate) FILTER (
        WHERE cp.scope = ${CostProfileScope.LISTING_OWN}::"CostProfileScope"
      )                                                             AS quick_vat_rate
    FROM product_variants pv
    LEFT JOIN product_variant_cost_profiles pvcp
      ON pvcp.product_variant_id = pv.id
      AND pvcp.organization_id = pv.organization_id
    LEFT JOIN cost_profiles cp
      ON cp.id = pvcp.profile_id
      AND cp.organization_id = pv.organization_id
      AND cp.archived_at IS NULL
    WHERE pv.id = ANY(${[...variantIds]}::uuid[])
      AND pv.organization_id = ${organizationId}::uuid
      AND pv.store_id = ${storeId}::uuid
    GROUP BY pv.id
  `;

  const result = new Map<string, VariantCostAggregate>();
  for (const row of rows) {
    const purchaseProfileCount = Number(row.purchase_profile_count);
    const costStatus = deriveCostStatus(purchaseProfileCount);
    // Presence is the SQL NULL of the own columns, never the amount: a quick
    // amount of 0 is a real entry.
    const rawQuickAmount = row.quick_amount_gross;
    const rawQuickVat = row.quick_vat_rate;
    const hasQuickAmount =
      rawQuickAmount !== null &&
      rawQuickAmount !== undefined &&
      rawQuickVat !== null &&
      rawQuickVat !== undefined;
    result.set(row.variant_id, {
      currentCostTry: toCostTotal(row.current_cost_try),
      perOrderCostTry: toCostTotal(row.per_order_cost_try),
      profileCount: Number(row.profile_count),
      purchaseProfileCount,
      sharedProfileCount: Number(row.shared_profile_count),
      quickAmount: hasQuickAmount
        ? toQuickAmount(String(rawQuickAmount), String(rawQuickVat))
        : null,
      costStatus,
    });
  }
  return result;
}
