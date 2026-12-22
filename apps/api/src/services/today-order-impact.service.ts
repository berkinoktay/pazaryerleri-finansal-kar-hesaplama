import { isOnSaleVariant } from '@pazarsync/catalog-sync';
import { prisma } from '@pazarsync/db';
import type { Prisma } from '@pazarsync/db';
import { CostProfileScope, OrderStatus } from '@pazarsync/db/enums';
import type { CostProfileType, ProductVariantStatus } from '@pazarsync/db/enums';
import { isPurchaseCostType } from '@pazarsync/utils';

import { completedDaysScope } from '../lib/completed-days';
import {
  CostProfileNotArchivedError,
  CostProfileNotFoundError,
  NotFoundError,
} from '../lib/errors';
import { SHARED_COST_PROFILE_WHERE } from '../lib/shared-cost-profile';
import { MISSING_DESI_VARIANT_WHERE } from '../validators/product.validator';
import { readLineBarcodes } from './live-performance-buffer-flip.service';
import { FINALIZING_BUFFER_STATUSES } from './order.service';
import {
  ACTIVE_COST_PROFILE_WHERE,
  ACTIVE_PURCHASE_COST_PROFILE_WHERE,
} from './products-list.service';

const MALFORMED_ENTRY_LOG =
  '[today-order-impact] skipped a buffer entry with malformed mapped order lines';

/**
 * Read-only preview of how many of today's orders a seller-input change reaches
 * (same-day edit window: an order's cost and desi are the values in force at the end
 * of its Istanbul business day, so a change made today reaches every order of today).
 *
 * "Today's orders" = the store's stored orders placed on or after the start of the
 * open business day (`completedDaysScope().cutoff`, the exact complement of the orders
 * page filter), not cancelled. Never "non-final orders": yesterday's orders stay
 * non-final for a short while after 00:00, an edit queues them, and they do not change.
 * Buffered (waiting) orders have no stored profit to change, so the changed count
 * leaves them out; the uncalculable count adds today's buffered orders still waiting to
 * graduate whose line names a variant the change leaves bare (owner decision, plan
 * amendment P3). The recalculated count tells each stored order once: the changed orders
 * that carry no bare line, so a stored order the uncalculable count already tells is not
 * told again as recalculated.
 *
 * The preview reads the API process clock (presentation); which day a write lands on
 * is decided by the database stamp, so in the seconds around 00:00 the preview can
 * describe the other day. Nothing is written here.
 */

/** How many of the other products of a shared cost the preview lists by name. */
export const TODAY_IMPACT_PRODUCT_SAMPLE_LIMIT = 5;

/** The changes the preview describes. The request validator builds its literals from this tuple. */
export const TODAY_ORDER_IMPACT_KINDS = [
  'COST_PROFILE_EDIT',
  'COST_PROFILE_ARCHIVE',
  'COST_PROFILE_RESTORE',
  'COST_DETACH',
  'DESI_CLEAR',
  'QUICK_COST_SET',
  'QUICK_COST_CLEAR',
] as const;

export type TodayOrderImpactKind = (typeof TODAY_ORDER_IMPACT_KINDS)[number];

export type TodayOrderImpactChange =
  | { kind: 'COST_PROFILE_EDIT'; profileId: string; originVariantId?: string }
  | { kind: 'COST_PROFILE_ARCHIVE'; profileId: string }
  | { kind: 'COST_PROFILE_RESTORE'; profileId: string }
  | { kind: 'COST_DETACH'; profileIds: readonly string[]; variantIds: readonly string[] }
  | { kind: 'DESI_CLEAR'; variantIds: readonly string[] }
  | { kind: 'QUICK_COST_SET'; variantIds: readonly string[] }
  | { kind: 'QUICK_COST_CLEAR'; variantIds: readonly string[] };

export interface TodayOrderImpactProduct {
  productId: string;
  title: string;
  imageUrl: string | null;
}

export interface TodayOrderImpact {
  /** The open business date the counts describe (YYYY-MM-DD). */
  businessDate: string;
  /** Today's stored orders whose profit is recalculated by the change. */
  changedOrderCount: number;
  /**
   * Today's orders that carry a line left without a purchase cost or a desi by the
   * change: stored orders plus buffered orders still waiting to graduate (can exceed
   * changedOrderCount). For a restore it is the reverse, an upper bound of the orders
   * without a purchase cost today that a restore keeping the links can make calculable
   * (see resolveProfileRestore).
   */
  uncalculableOrderCount: number;
  /**
   * Today's stored, non-cancelled orders that carry a line of a changed variant and no
   * line the change leaves without a purchase cost or a desi: the orders the confirm
   * tells as recalculated, each order once. An order with a changed line that had no
   * purchase cost before the change and gets none by it has no profit to recalculate, so
   * it is left out too. For COST_PROFILE_RESTORE, the linked orders that already have a
   * purchase cost and are repriced; the orders that get their purchase cost back stay in
   * uncalculableOrderCount only.
   */
  recalculatedOrderCount: number;
  /** Distinct products of the variants the change reaches (cost edit and restore only, else 0). */
  linkedProductCount: number;
  /**
   * Distinct variants of the store the change reaches; the origin variant is counted when
   * it is linked to the changed profile (cost edit and restore only, else 0). Sizes of one
   * product count one each.
   */
  linkedVariantCount: number;
  /**
   * Of linkedVariantCount, the variants that are not on sale on the products page
   * (isOnSaleVariant false: a status other than ON_SALE, or no longer in the marketplace
   * feed). Cost edit and restore only, else 0.
   */
  linkedNotOnSaleVariantCount: number;
  /** Those products except the product the edit was started from (cost edit only, else 0). */
  otherProductCount: number;
  /** True when the edit reaches another product than the one it was started from. */
  sharedAcrossProducts: boolean;
  /** At most TODAY_IMPACT_PRODUCT_SAMPLE_LIMIT of the other products, ordered by title. */
  otherProducts: TodayOrderImpactProduct[];
}

interface StoreScope {
  organizationId: string;
  storeId: string;
}

interface ProductImpact {
  linkedProductCount: number;
  linkedVariantCount: number;
  linkedNotOnSaleVariantCount: number;
  otherProductCount: number;
  sharedAcrossProducts: boolean;
  otherProducts: TodayOrderImpactProduct[];
}

/**
 * The variant ids a change reaches: `changed` (their orders are recalculated) and
 * `bare` (the subset left without a purchase cost or a desi).
 */
interface ResolvedChange {
  changed: string[];
  /** Changed variants the change leaves without a purchase cost or a desi (restore: the reverse). */
  bare: string[];
  /**
   * Changed variants that have no purchase cost with or without the change. Their orders
   * have no profit to recalculate, and the change is not what keeps it away.
   */
  alreadyUncosted: string[];
  products: ProductImpact;
}

type ChangeOfKind<K extends TodayOrderImpactKind> = Extract<TodayOrderImpactChange, { kind: K }>;

function noProductImpact(): ProductImpact {
  return {
    linkedProductCount: 0,
    linkedVariantCount: 0,
    linkedNotOnSaleVariantCount: 0,
    otherProductCount: 0,
    sharedAcrossProducts: false,
    otherProducts: [],
  };
}

/**
 * The number of distinct stored orders of the store placed on or after `cutoff`, not
 * cancelled, carrying at least one item of the given variants. With
 * `excludingVariantIds`, orders carrying any item of those variants are left out. The
 * ONLY place that counts stored orders for the preview (buffered orders:
 * countTodayWaitingBufferEntriesForVariants). An empty variant list returns 0 without a
 * query.
 */
export async function countTodayOrdersForVariants(
  client: Prisma.TransactionClient,
  args: {
    organizationId: string;
    storeId: string;
    variantIds: readonly string[];
    cutoff: Date;
    excludingVariantIds?: readonly string[];
  },
): Promise<number> {
  const { organizationId, storeId, variantIds, cutoff, excludingVariantIds = [] } = args;
  if (variantIds.length === 0) {
    return 0;
  }
  return client.order.count({
    where: {
      organizationId,
      storeId,
      orderDate: { gte: cutoff },
      status: { not: OrderStatus.CANCELLED },
      items: {
        some: { organizationId, productVariantId: { in: [...variantIds] } },
        ...(excludingVariantIds.length > 0
          ? { none: { organizationId, productVariantId: { in: [...excludingVariantIds] } } }
          : {}),
      },
    },
  });
}

/**
 * The number of distinct buffer entries of the store dated `openDayAnchor` (today's
 * business date; `order_date` is a DATE, so the anchor, never the instant cutoff) that
 * are still waiting to graduate (FINALIZING_BUFFER_STATUSES; a PERMANENT_FAILED entry
 * never becomes an order) and carry a line naming one of the given variants.
 *
 * A buffered line carries a barcode, not a variant. It names the barcode's FIRST
 * variant in the store (lowest id), the variant the calculability gate checks
 * (findFirstVariantByBarcode), so a barcode whose first variant is outside the set
 * does not count. An entry whose lines cannot be read is not counted. An empty
 * variant list returns 0 without a query.
 */
async function countTodayWaitingBufferEntriesForVariants(
  client: Prisma.TransactionClient,
  args: {
    organizationId: string;
    storeId: string;
    variantIds: readonly string[];
    openDayAnchor: Date;
  },
): Promise<number> {
  const { organizationId, storeId, variantIds, openDayAnchor } = args;
  if (variantIds.length === 0) {
    return 0;
  }
  const setVariants = await client.productVariant.findMany({
    where: { organizationId, storeId, id: { in: [...variantIds] } },
    select: { barcode: true },
  });
  if (setVariants.length === 0) {
    return 0;
  }

  // Every variant of those barcodes in the store, in id order: the first row of a
  // barcode is the variant its lines name (one batched lookup, no per-barcode query).
  const sameBarcodeVariants = await client.productVariant.findMany({
    where: {
      organizationId,
      storeId,
      barcode: { in: [...new Set(setVariants.map((variant) => variant.barcode))] },
    },
    orderBy: { id: 'asc' },
    select: { id: true, barcode: true },
  });
  const firstVariantByBarcode = new Map<string, string>();
  for (const variant of sameBarcodeVariants) {
    if (!firstVariantByBarcode.has(variant.barcode)) {
      firstVariantByBarcode.set(variant.barcode, variant.id);
    }
  }
  const inSet = new Set(variantIds);
  const namingBarcodes = new Set(
    [...firstVariantByBarcode]
      .filter(([, variantId]) => inSet.has(variantId))
      .map(([barcode]) => barcode),
  );
  if (namingBarcodes.size === 0) {
    return 0;
  }

  const entries = await client.livePerformanceBuffer.findMany({
    where: {
      organizationId,
      storeId,
      orderDate: openDayAnchor,
      status: { in: [...FINALIZING_BUFFER_STATUSES] },
    },
    select: { id: true, mappedOrder: true },
  });
  let count = 0;
  for (const entry of entries) {
    const lineBarcodes = readLineBarcodes(entry.mappedOrder);
    if (lineBarcodes === null) {
      console.warn(MALFORMED_ENTRY_LOG, { organizationId, storeId, entryId: entry.id });
      continue;
    }
    if (lineBarcodes.some((barcode) => namingBarcodes.has(barcode))) {
      count += 1;
    }
  }
  return count;
}

/**
 * The SHARED profile of the store, or 404 (same answer for a missing, foreign-org,
 * foreign-store or own (quick amount) profile id).
 */
async function findStoreProfile(
  scope: StoreScope,
  profileId: string,
): Promise<{ archivedAt: Date | null; type: CostProfileType }> {
  const profile = await prisma.costProfile.findFirst({
    where: {
      id: profileId,
      organizationId: scope.organizationId,
      storeId: scope.storeId,
      ...SHARED_COST_PROFILE_WHERE,
    },
    select: { archivedAt: true, type: true },
  });
  if (profile === null) {
    throw new CostProfileNotFoundError(profileId);
  }
  return profile;
}

/** The product of the variant the edit was started from, or 404 outside the store. */
async function findOriginProductId(scope: StoreScope, originVariantId: string): Promise<string> {
  const origin = await prisma.productVariant.findFirst({
    where: { id: originVariantId, organizationId: scope.organizationId, storeId: scope.storeId },
    select: { productId: true },
  });
  if (origin === null) {
    throw new NotFoundError('ProductVariant', originVariantId);
  }
  return origin.productId;
}

/** A variant of the store linked to a profile, with the listing state the preview counts. */
interface LinkedStoreVariant {
  id: string;
  productId: string;
  status: ProductVariantStatus;
  delistedAt: Date | null;
}

/** The store's variants linked to the profile (a link to a variant outside the store adds nothing). */
async function linkedStoreVariants(
  scope: StoreScope,
  profileId: string,
): Promise<LinkedStoreVariant[]> {
  return prisma.productVariant.findMany({
    where: {
      organizationId: scope.organizationId,
      storeId: scope.storeId,
      costProfileLinks: { some: { organizationId: scope.organizationId, profileId } },
    },
    select: { id: true, productId: true, status: true, delistedAt: true },
  });
}

/**
 * Of `variantIds`, the ones with ZERO active purchase cost profiles (product cost, any
 * scope, the quick amount included) when `ignoredProfileIds` do not count. Only a
 * purchase cost makes a variant costed, so an extra expense never keeps one out of this
 * list.
 */
async function variantsWithoutPurchaseCost(
  scope: StoreScope,
  variantIds: readonly string[],
  ignoredProfileIds: readonly string[] = [],
): Promise<string[]> {
  if (variantIds.length === 0) {
    return [];
  }
  const rows = await prisma.productVariant.findMany({
    where: {
      organizationId: scope.organizationId,
      storeId: scope.storeId,
      id: { in: [...variantIds] },
      costProfileLinks: {
        none: {
          organizationId: scope.organizationId,
          profileId: { notIn: [...ignoredProfileIds] },
          profile: {
            organizationId: scope.organizationId,
            storeId: scope.storeId,
            ...ACTIVE_PURCHASE_COST_PROFILE_WHERE,
          },
        },
      },
    },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/**
 * Splits the variants that have no purchase cost once `removedProfileIds` stop counting:
 * `bare` loses its last purchase cost by this change, `alreadyUncosted` had none before it.
 */
async function splitUncostedByRemoval(
  scope: StoreScope,
  variantIds: readonly string[],
  removedProfileIds: readonly string[],
): Promise<Pick<ResolvedChange, 'bare' | 'alreadyUncosted'>> {
  const [after, alreadyUncosted] = await Promise.all([
    variantsWithoutPurchaseCost(scope, variantIds, removedProfileIds),
    variantsWithoutPurchaseCost(scope, variantIds),
  ]);
  const before = new Set(alreadyUncosted);
  return { bare: after.filter((id) => !before.has(id)), alreadyUncosted };
}

type LinkedCounts = Pick<
  ProductImpact,
  'linkedProductCount' | 'linkedVariantCount' | 'linkedNotOnSaleVariantCount'
>;

/** The linked product and variant counts of the store's linked variants (no read). */
function linkedCounts(changed: readonly Omit<LinkedStoreVariant, 'id'>[]): LinkedCounts {
  return {
    linkedProductCount: new Set(changed.map((variant) => variant.productId)).size,
    // linkedStoreVariants returns each linked variant once, so every entry is distinct.
    linkedVariantCount: changed.length,
    linkedNotOnSaleVariantCount: changed.filter((variant) => !isOnSaleVariant(variant)).length,
  };
}

/**
 * The products a cost edit reaches. The product of `originProductId` is the one the
 * seller is editing from; every other product is "another product" (sizes of one
 * product share one product row and never count as other products).
 */
async function productImpact(
  scope: StoreScope,
  changed: readonly Omit<LinkedStoreVariant, 'id'>[],
  originProductId: string | null,
): Promise<ProductImpact> {
  const linkedProductIds = new Set(changed.map((variant) => variant.productId));
  const otherProductIds = [...linkedProductIds].filter((id) => id !== originProductId);
  const sharedAcrossProducts =
    originProductId === null ? linkedProductIds.size > 1 : otherProductIds.length > 0;

  const otherProducts =
    otherProductIds.length === 0
      ? []
      : await prisma.product.findMany({
          where: {
            organizationId: scope.organizationId,
            storeId: scope.storeId,
            id: { in: otherProductIds },
          },
          orderBy: [{ title: 'asc' }, { id: 'asc' }],
          take: TODAY_IMPACT_PRODUCT_SAMPLE_LIMIT,
          // imageUrls[0] is the primary image (Trendyol order).
          select: { id: true, title: true, imageUrls: true },
        });

  return {
    ...linkedCounts(changed),
    otherProductCount: otherProductIds.length,
    sharedAcrossProducts,
    otherProducts: otherProducts.map((product) => ({
      productId: product.id,
      title: product.title,
      imageUrl: product.imageUrls[0] ?? null,
    })),
  };
}

async function resolveProfileEdit(
  scope: StoreScope,
  change: ChangeOfKind<'COST_PROFILE_EDIT'>,
): Promise<ResolvedChange> {
  const profile = await findStoreProfile(scope, change.profileId);
  const originProductId =
    change.originVariantId === undefined
      ? null
      : await findOriginProductId(scope, change.originVariantId);
  // An archived profile prices no order, so editing it changes none.
  const changed =
    profile.archivedAt === null ? await linkedStoreVariants(scope, change.profileId) : [];
  const changedIds = changed.map((variant) => variant.id);
  return {
    changed: changedIds,
    bare: [],
    alreadyUncosted: await variantsWithoutPurchaseCost(scope, changedIds),
    products: await productImpact(scope, changed, originProductId),
  };
}

async function resolveProfileArchive(
  scope: StoreScope,
  change: ChangeOfKind<'COST_PROFILE_ARCHIVE'>,
): Promise<ResolvedChange> {
  const profile = await findStoreProfile(scope, change.profileId);
  if (profile.archivedAt !== null) {
    return { changed: [], bare: [], alreadyUncosted: [], products: noProductImpact() };
  }
  const changed = (await linkedStoreVariants(scope, change.profileId)).map((variant) => variant.id);
  return {
    changed,
    ...(await splitUncostedByRemoval(scope, changed, [change.profileId])),
    products: noProductImpact(),
  };
}

/**
 * What a restore of an archived profile does to today's orders, counted for the KEEP
 * mode (the REMOVE mode changes none). `changed`: every linked variant of the store,
 * whose today's orders get the profile's cost back (counted as archive counts its own).
 * `bare`: when the profile is a purchase cost, those with no other active purchase
 * profile, so they have no purchase cost today (restoring an extra expense makes no
 * variant costed, so then they are `alreadyUncosted` instead). Their orders are an upper bound: a KEEP restore gives
 * those lines their purchase cost back (an order that also misses another cost or a
 * desi stays uncalculable), and a REMOVE leaves them without a purchase cost.
 * A profile that is not archived cannot be restored, so it is refused like the write.
 */
async function resolveProfileRestore(
  scope: StoreScope,
  change: ChangeOfKind<'COST_PROFILE_RESTORE'>,
): Promise<ResolvedChange> {
  const profile = await findStoreProfile(scope, change.profileId);
  if (profile.archivedAt === null) {
    throw new CostProfileNotArchivedError(change.profileId);
  }
  const linked = await linkedStoreVariants(scope, change.profileId);
  const changed = linked.map((variant) => variant.id);
  // The profile itself is archived, so it does not count as an active purchase cost here.
  const uncosted = await variantsWithoutPurchaseCost(scope, changed);
  const givesPurchaseCost = isPurchaseCostType(profile.type);
  return {
    changed,
    bare: givesPurchaseCost ? uncosted : [],
    alreadyUncosted: givesPurchaseCost ? [] : uncosted,
    // A restore has no origin product, so nothing is "another product": the confirm
    // shows the linked counts only and lists no product.
    products: {
      ...linkedCounts(linked),
      otherProductCount: 0,
      sharedAcrossProducts: false,
      otherProducts: [],
    },
  };
}

async function resolveDetach(
  scope: StoreScope,
  change: ChangeOfKind<'COST_DETACH'>,
): Promise<ResolvedChange> {
  // Ids outside the store are dropped and contribute nothing. Only an active profile
  // prices an order, so detaching an archived one changes none. An active profile of any
  // role prices today's orders, so detaching an extra expense is a change too (it leaves
  // nothing bare). A detach addresses SHARED profiles only, so an own (quick amount)
  // profile id is dropped too.
  const rows = await prisma.productVariant.findMany({
    where: {
      organizationId: scope.organizationId,
      storeId: scope.storeId,
      id: { in: [...change.variantIds] },
      costProfileLinks: {
        some: {
          organizationId: scope.organizationId,
          profileId: { in: [...change.profileIds] },
          profile: {
            organizationId: scope.organizationId,
            storeId: scope.storeId,
            ...ACTIVE_COST_PROFILE_WHERE,
            ...SHARED_COST_PROFILE_WHERE,
          },
        },
      },
    },
    select: { id: true },
  });
  const changed = rows.map((row) => row.id);
  // Only the store's SHARED ids stop counting: an own (quick amount) profile id is
  // answered like a missing id here too, so the own link it names keeps pricing the
  // variant. variantsWithoutPurchaseCost counts every scope and takes no SHARED
  // filter.
  const sharedProfiles = await prisma.costProfile.findMany({
    where: {
      id: { in: [...change.profileIds] },
      organizationId: scope.organizationId,
      storeId: scope.storeId,
      ...SHARED_COST_PROFILE_WHERE,
    },
    select: { id: true },
  });
  return {
    changed,
    ...(await splitUncostedByRemoval(
      scope,
      changed,
      sharedProfiles.map((profile) => profile.id),
    )),
    products: noProductImpact(),
  };
}

async function resolveDesiClear(
  scope: StoreScope,
  change: ChangeOfKind<'DESI_CLEAR'>,
): Promise<ResolvedChange> {
  // Only a physical variant with a seller desi changes: a digital line ships no parcel,
  // so its profit does not depend on the desi. After the clear the override is empty,
  // so a changed variant is bare under the missing-desi rule when Trendyol has no desi
  // either (MISSING_DESI_VARIANT_WHERE, defined once).
  const rows = await prisma.productVariant.findMany({
    where: {
      organizationId: scope.organizationId,
      storeId: scope.storeId,
      id: { in: [...change.variantIds] },
      dimensionalWeightOverride: { not: MISSING_DESI_VARIANT_WHERE.dimensionalWeightOverride },
      isDigital: MISSING_DESI_VARIANT_WHERE.isDigital,
    },
    select: { id: true, syncedDimensionalWeight: true },
  });
  return {
    changed: rows.map((row) => row.id),
    bare: rows
      .filter(
        (row) => row.syncedDimensionalWeight === MISSING_DESI_VARIANT_WHERE.syncedDimensionalWeight,
      )
      .map((row) => row.id),
    alreadyUncosted: [],
    products: noProductImpact(),
  };
}

async function resolveQuickCostSet(
  scope: StoreScope,
  change: ChangeOfKind<'QUICK_COST_SET'>,
): Promise<ResolvedChange> {
  // Every variant of the store in the list changes, and none is left without a purchase cost:
  // the quick amount is its own purchase cost (also when it replaces a purchase profile).
  // The preview is an upper bound: a variant resubmitted with the amount and VAT its
  // quick amount already holds is counted here, though the real write may leave it
  // unchanged (setQuickCost counts only variants it actually writes).
  const rows = await prisma.productVariant.findMany({
    where: {
      organizationId: scope.organizationId,
      storeId: scope.storeId,
      id: { in: [...change.variantIds] },
    },
    select: { id: true },
  });
  return {
    changed: rows.map((row) => row.id),
    bare: [],
    alreadyUncosted: [],
    products: noProductImpact(),
  };
}

async function resolveQuickCostClear(
  scope: StoreScope,
  change: ChangeOfKind<'QUICK_COST_CLEAR'>,
): Promise<ResolvedChange> {
  // Only a variant of the store with an own (quick amount) link changes: the clear
  // deletes that link. The variant is bare when no other active purchase profile
  // remains (variantsWithoutPurchaseCost counts every scope); an extra expense left
  // on the variant does not keep it costed. The link row carries no store, so both of
  // its relations are filtered by the store.
  const ownLinks = await prisma.productVariantCostProfile.findMany({
    where: {
      organizationId: scope.organizationId,
      productVariantId: { in: [...change.variantIds] },
      productVariant: { organizationId: scope.organizationId, storeId: scope.storeId },
      profile: {
        organizationId: scope.organizationId,
        storeId: scope.storeId,
        scope: CostProfileScope.LISTING_OWN,
      },
    },
    select: { productVariantId: true, profileId: true },
  });
  const changed = ownLinks.map((ownLink) => ownLink.productVariantId);
  return {
    changed,
    bare: await variantsWithoutPurchaseCost(
      scope,
      changed,
      ownLinks.map((ownLink) => ownLink.profileId),
    ),
    alreadyUncosted: [], // the own link being cleared is a purchase cost
    products: noProductImpact(),
  };
}

function resolveChange(scope: StoreScope, change: TodayOrderImpactChange): Promise<ResolvedChange> {
  switch (change.kind) {
    case 'COST_PROFILE_EDIT':
      return resolveProfileEdit(scope, change);
    case 'COST_PROFILE_ARCHIVE':
      return resolveProfileArchive(scope, change);
    case 'COST_PROFILE_RESTORE':
      return resolveProfileRestore(scope, change);
    case 'COST_DETACH':
      return resolveDetach(scope, change);
    case 'DESI_CLEAR':
      return resolveDesiClear(scope, change);
    case 'QUICK_COST_SET':
      return resolveQuickCostSet(scope, change);
    case 'QUICK_COST_CLEAR':
      return resolveQuickCostClear(scope, change);
    default: {
      const _exhaustive: never = change;
      throw new Error(`Unhandled today-order impact change: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/**
 * How many of today's orders of the store `change` reaches, and how many of them it
 * leaves without a purchase cost or a desi. Every read is filtered by the organization and the
 * store. A profile id outside the store is a 404 (CostProfileNotFoundError), as is an
 * origin variant outside it (NotFoundError); in the list kinds, ids outside the store
 * are dropped. COST_PROFILE_RESTORE describes restoring an archived profile with its
 * links kept; a profile that is not archived answers 409 (CostProfileNotArchivedError).
 */
export async function getTodayOrderImpact(args: {
  organizationId: string;
  storeId: string;
  change: TodayOrderImpactChange;
  now?: Date;
}): Promise<TodayOrderImpact> {
  const scope: StoreScope = { organizationId: args.organizationId, storeId: args.storeId };
  const { cutoff, openBusinessDate, openDayAnchor } = completedDaysScope(args.now);
  const resolved = await resolveChange(scope, args.change);
  const withoutProfit = [...resolved.bare, ...resolved.alreadyUncosted];

  // Separate reads: an entry promoted between them can be seen on both sides or on
  // neither for that one preview (a display risk only; nothing is written here).
  const [changedOrderCount, uncalculableStoredCount, uncalculableWaitingCount, recalculated] =
    await Promise.all([
      countTodayOrdersForVariants(prisma, { ...scope, variantIds: resolved.changed, cutoff }),
      countTodayOrdersForVariants(prisma, { ...scope, variantIds: resolved.bare, cutoff }),
      countTodayWaitingBufferEntriesForVariants(prisma, {
        ...scope,
        variantIds: resolved.bare,
        openDayAnchor,
      }),
      // Without such a variant the where clause equals the changed count's: no extra read.
      withoutProfit.length === 0
        ? null
        : countTodayOrdersForVariants(prisma, {
            ...scope,
            variantIds: resolved.changed,
            cutoff,
            excludingVariantIds: withoutProfit,
          }),
    ]);

  return {
    businessDate: openBusinessDate,
    changedOrderCount,
    uncalculableOrderCount: uncalculableStoredCount + uncalculableWaitingCount,
    recalculatedOrderCount: recalculated ?? changedOrderCount,
    linkedProductCount: resolved.products.linkedProductCount,
    linkedVariantCount: resolved.products.linkedVariantCount,
    linkedNotOnSaleVariantCount: resolved.products.linkedNotOnSaleVariantCount,
    otherProductCount: resolved.products.otherProductCount,
    sharedAcrossProducts: resolved.products.sharedAcrossProducts,
    otherProducts: resolved.products.otherProducts,
  };
}
