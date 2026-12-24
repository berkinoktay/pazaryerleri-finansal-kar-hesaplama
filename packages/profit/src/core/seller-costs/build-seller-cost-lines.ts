import { type Decimal } from 'decimal.js';
import {
  CostChargeBasis,
  type CostProfileType,
  ProfitIssueCode,
  ProfitLineCertainty,
  ProfitLineLevel,
  ProfitLineSource,
  ProfitLineType,
} from '@pazarsync/db/enums';

import { COST_PROFILE_LINE_TYPE } from '../catalog/cost-profile-line-type';
import { activeItems, type ParcelItemSnapshot, type ParcelSnapshot } from '../parcel-snapshot';
import { createProfitLine, type ProfitLine, type ProfitLineInputs } from '../profit-line';
import { type ProfitIssue } from '../profit-issue';
import { vatFromGross } from '../../tax/tr/vat';
import { isLinkQuantity } from './cost-pins';
import { costDecisionTime } from './cost-profile-in-force';
import { latestVersionAt, versionPrecedes } from './cost-version-order';
import { chargedOncePerOrder } from './per-order-expense-rule';
import {
  isCostingVersion,
  purchaseCostRequiredAt,
  type ProfitRuleCutovers,
} from './purchase-cost-rule';

/** One version of a seller cost profile, as it stood at a point in time. All amounts are in Turkish lira. */
export interface CostProfileVersionInput {
  readonly id: string; // the version row; a cost line records it, an order's capture pins it
  readonly quickAmount: boolean; // a purchase amount typed on the product: the version has no name
  readonly type: CostProfileType; // the role this version was written with
  readonly chargeBasis: CostChargeBasis; // how this version is charged
  readonly effectiveFrom: Date;
  readonly versionNumber: number; // orders versions: the higher number is the newer version
  readonly amountGross: Decimal; // per piece, or per order by `chargeBasis`, in Turkish lira
  readonly vatRatePct: Decimal;
  readonly archivedAt: Date | null; // version snapshot: non-null = the profile is archived from this version on
}

/** A seller cost profile attached to an order item, with its full version history. */
export interface ItemCostProfileInput {
  readonly profileId: string;
  /** How many pieces of the profile one ordered unit contains: a positive integer. */
  readonly linkQuantity: number;
  readonly versions: readonly CostProfileVersionInput[];
}

/** The seller cost profiles that apply to one order item. */
export interface ItemCostInput {
  readonly orderItemId: string;
  readonly profiles: readonly ItemCostProfileInput[];
}

/** Only a purchase cost can be linked with a quantity; an extra expense is always linked once. */
const PARCEL_EXPENSE_LINK_QUANTITY = 1;

/**
 * Chooses the version that applies at `orderDate`: the version in force then
 * (`latestVersionAt`, the highest version number among those whose `effectiveFrom`
 * is on or before the order date; amendment A11). When none qualifies the oldest
 * version by the same order is used (the first-version rule, design section 6.6).
 * Throws `RangeError` on an empty list.
 *
 * The order path never relies on this choice: its loader hands each profile as ONE
 * version already chosen at the order's business-day end (the captured pin, or
 * `chooseOrderCostVersion` at the day end for an uncaptured item; same-day edit window,
 * plan PR-1), so the result is that version even when it became effective after the
 * order instant (the fallback above returns the only version). A caller that passes a
 * profile's version history (the price scenario, at its scenario date) gets the choice
 * described above.
 *
 * Generic so a caller can keep its own version element; the chosen element is
 * returned as passed in.
 */
export function chooseCostVersion<T extends CostProfileVersionInput>(
  versions: readonly T[],
  orderDate: Date,
): T {
  const applicable = latestVersionAt(versions, orderDate);
  if (applicable !== null) return applicable;
  let earliest: T | null = null;
  for (const version of versions) {
    if (earliest === null || versionPrecedes(version, earliest)) {
      earliest = version;
    }
  }
  if (earliest === null) {
    throw new RangeError('a cost profile must have at least one version');
  }
  return earliest;
}

/**
 * Indexes the cost entries by order item id, rejecting loader bugs: an entry for
 * an item that is not in the parcel, two entries for the same item, a profile with no
 * versions, and a link quantity that is not a positive integer. Each throws
 * `RangeError`.
 */
function indexCosts(
  snapshot: ParcelSnapshot,
  costs: readonly ItemCostInput[],
): ReadonlyMap<string, ItemCostInput> {
  const itemIds = new Set(snapshot.items.map((item) => item.orderItemId));
  const byItemId = new Map<string, ItemCostInput>();
  for (const entry of costs) {
    if (!itemIds.has(entry.orderItemId)) {
      throw new RangeError(
        `cost entry orderItemId '${entry.orderItemId}' is not an item of the parcel`,
      );
    }
    if (byItemId.has(entry.orderItemId)) {
      throw new RangeError(
        `cost entry orderItemId '${entry.orderItemId}' is listed more than once`,
      );
    }
    for (const profile of entry.profiles) {
      if (profile.versions.length === 0) {
        throw new RangeError(`cost profile '${profile.profileId}' has no versions`);
      }
      if (!isLinkQuantity(profile.linkQuantity)) {
        throw new RangeError(
          `cost profile '${profile.profileId}' has link quantity ${String(profile.linkQuantity)}, not a positive integer`,
        );
      }
    }
    byItemId.set(entry.orderItemId, entry);
  }
  return byItemId;
}

/**
 * The inputs of a cost line that say which version of which profile its amount comes from.
 * A cost return line copies them from the line it takes back.
 */
export const COST_SOURCE_IDENTITY_INPUTS = [
  'profileId',
  'versionEffectiveFrom',
  'versionId',
] as const;

/** What a cost line records about where its amount comes from. */
function costLineInputs(params: {
  readonly profileId: string;
  readonly version: CostProfileVersionInput;
  /** The basis that was applied, which is not the version's own basis before the cutover. */
  readonly appliedBasis: CostChargeBasis;
  readonly linkQuantity: number;
}): ProfitLineInputs {
  const { profileId, version, appliedBasis, linkQuantity } = params;
  return {
    profileId,
    profileType: version.type,
    chargeBasis: appliedBasis,
    versionId: version.id,
    versionEffectiveFrom: version.effectiveFrom.toISOString(),
    // The version's own amount: per piece, or per order on the parcel's line. An amount and
    // a quantity are text: a stored line input is a string, a boolean or null, never a number.
    unitAmountGross: version.amountGross.toFixed(2),
    quickAmount: version.quickAmount,
    linkQuantity: String(linkQuantity),
  };
}

/** An extra expense charged once for the whole parcel, and the version that prices it. */
interface ParcelExpense {
  readonly profileId: string;
  readonly version: CostProfileVersionInput;
}

/**
 * Builds the cost lines for one active item, and names the profiles the parcel is charged
 * for once: those write no item line, their line is built after the items.
 * `requirePurchaseCost` is the purchase cost rule for this order: when true only a purchase
 * version makes the item costed. `decisionTime` is the order's business-day end, at which
 * the per-order expense rule is judged.
 */
function buildItemCostLines(params: {
  readonly item: ParcelItemSnapshot;
  readonly entry: ItemCostInput;
  readonly snapshot: ParcelSnapshot;
  readonly requirePurchaseCost: boolean;
  readonly cutovers: ProfitRuleCutovers;
  readonly decisionTime: Date;
}): {
  readonly lines: ProfitLine[];
  readonly parcelExpenses: ParcelExpense[];
  readonly costed: boolean;
} {
  const { item, entry, snapshot, requirePurchaseCost, cutovers, decisionTime } = params;
  const lines: ProfitLine[] = [];
  const parcelExpenses: ParcelExpense[] = [];
  let costed = false;

  for (const profile of entry.profiles) {
    // For an order the profile carries the one version chosen at its day end. An
    // archived version contributes nothing. A usable version is always charged (an extra
    // expense is a real expense), but under the purchase cost rule only a purchase
    // version makes the item costed.
    const version = chooseCostVersion(profile.versions, snapshot.orderDate);
    if (version.archivedAt !== null) {
      continue; // archived in the chosen version: not usable, contributes nothing
    }
    if (isCostingVersion(requirePurchaseCost, version.type)) {
      costed = true;
    }
    if (chargedOncePerOrder(cutovers, decisionTime, version.chargeBasis)) {
      parcelExpenses.push({ profileId: profile.profileId, version });
      continue; // charged once for the parcel, never on top of an item line
    }

    // A zero amount writes its line too: the seller entered it, so the order shows it.
    const gross = version.amountGross.mul(profile.linkQuantity).mul(item.quantity);
    lines.push(
      createProfitLine({
        type: COST_PROFILE_LINE_TYPE[version.type],
        level: ProfitLineLevel.ITEM,
        orderItemId: item.orderItemId,
        certainty: ProfitLineCertainty.ACTUAL,
        source: ProfitLineSource.SELLER_INPUT,
        amount: { gross, vat: vatFromGross(gross, version.vatRatePct) },
        vatRatePct: version.vatRatePct,
        inputs: costLineInputs({
          profileId: profile.profileId,
          version,
          appliedBasis: CostChargeBasis.PER_UNIT,
          linkQuantity: profile.linkQuantity,
        }),
        externalRecord: null,
      }),
    );
  }

  return { lines, parcelExpenses, costed };
}

/**
 * The one line of an extra expense charged once per order: the version's amount as it is,
 * at parcel level, so the catalog's equal split shares it over the active items. The
 * ordered quantities and the items linked to the profile play no part. A zero amount
 * writes its line, as on an item.
 */
function buildParcelExpenseLine({ profileId, version }: ParcelExpense): ProfitLine {
  const gross = version.amountGross;
  return createProfitLine({
    type: ProfitLineType.SELLER_ORDER_EXPENSE,
    level: ProfitLineLevel.PARCEL,
    orderItemId: null,
    certainty: ProfitLineCertainty.ACTUAL,
    source: ProfitLineSource.SELLER_INPUT,
    amount: { gross, vat: vatFromGross(gross, version.vatRatePct) },
    vatRatePct: version.vatRatePct,
    inputs: costLineInputs({
      profileId,
      version,
      appliedBasis: CostChargeBasis.PER_ORDER,
      linkQuantity: PARCEL_EXPENSE_LINK_QUANTITY,
    }),
    externalRecord: null,
  });
}

/**
 * Builds the seller cost lines for a parcel from its cost profiles. For each
 * active item, one version is chosen per profile (`chooseCostVersion`: for an order,
 * the single version its loader chose at the order's business-day end), its type
 * (the line type), its charge basis and its archived state are read from that version,
 * never from the profile row, and the amount is the version's per-piece lira amount times
 * the link quantity times the item quantity. An amount of zero writes a line of 0.00.
 *
 * Under the per-order expense rule (`chargedOncePerOrder`) a version charged once per
 * order writes no item line. The parcel gets one `SELLER_ORDER_EXPENSE` line per distinct
 * profile instead, at the version's amount. When its items carry different per-order
 * versions of one profile (a deleted variant keeps its old pin), the newest prices that
 * line; a per-unit version of the same profile on another item keeps its own item line.
 *
 * An active item with no cost entry, or whose every chosen version is archived, or, under
 * the purchase cost rule, whose every usable chosen version is an extra expense, yields a
 * `MISSING_COST` issue; its extra expenses are still charged. Each rule applies when the
 * order's business-day end (`costDecisionTime(orderDate)`) falls after its own cutover in
 * `cutovers`. Item lines come in snapshot item order then profile input order, the parcel
 * lines after them in the order their profiles were first seen; issues come in item order.
 */
export function buildSellerCostLines(params: {
  readonly snapshot: ParcelSnapshot;
  readonly costs: readonly ItemCostInput[];
  readonly cutovers: ProfitRuleCutovers;
}): { readonly lines: ProfitLine[]; readonly issues: ProfitIssue[] } {
  const { snapshot, costs, cutovers } = params;
  const costByItemId = indexCosts(snapshot, costs);
  const decisionTime = costDecisionTime(snapshot.orderDate);
  const requirePurchaseCost = purchaseCostRequiredAt(cutovers, decisionTime);

  const lines: ProfitLine[] = [];
  // Profile id -> the version that prices its one line. A `Map` keeps the first-seen order
  // when a newer version replaces an older one.
  const parcelExpenseVersions = new Map<string, CostProfileVersionInput>();
  const issues: ProfitIssue[] = [];

  for (const item of activeItems(snapshot)) {
    const entry = costByItemId.get(item.orderItemId);
    if (entry === undefined) {
      issues.push({
        code: ProfitIssueCode.MISSING_COST,
        orderItemId: item.orderItemId,
        detail: null,
      });
      continue;
    }

    const result = buildItemCostLines({
      item,
      entry,
      snapshot,
      requirePurchaseCost,
      cutovers,
      decisionTime,
    });
    lines.push(...result.lines);
    for (const { profileId, version } of result.parcelExpenses) {
      const seen = parcelExpenseVersions.get(profileId);
      if (seen === undefined || versionPrecedes(seen, version)) {
        parcelExpenseVersions.set(profileId, version);
      }
    }
    if (!result.costed) {
      issues.push({
        code: ProfitIssueCode.MISSING_COST,
        orderItemId: item.orderItemId,
        detail: null,
      });
    }
  }

  for (const [profileId, version] of parcelExpenseVersions) {
    lines.push(buildParcelExpenseLine({ profileId, version }));
  }

  return { lines, issues };
}
