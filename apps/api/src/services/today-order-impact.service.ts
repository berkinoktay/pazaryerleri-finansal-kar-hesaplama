import { prisma } from '@pazarsync/db';
import type { Prisma } from '@pazarsync/db';
import { OrderStatus } from '@pazarsync/db/enums';

import { completedDaysScope } from '../lib/completed-days';
import { CostProfileNotFoundError, NotFoundError } from '../lib/errors';
import { MISSING_DESI_VARIANT_WHERE } from '../validators/product.validator';

/**
 * Read-only preview of how many of today's orders a seller-input change reaches
 * (same-day edit window: an order's cost and desi are the values in force at the end
 * of its Istanbul business day, so a change made today reaches every order of today).
 *
 * "Today's orders" = the store's stored orders placed on or after the start of the
 * open business day (`completedDaysScope().cutoff`, the exact complement of the orders
 * page filter), not cancelled. Never "non-final orders": yesterday's orders stay
 * non-final for a short while after 00:00, an edit queues them, and they do not change.
 * Buffered (waiting) orders are not counted: they have no stored profit to change.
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
  'COST_DETACH',
  'DESI_CLEAR',
] as const;

export type TodayOrderImpactKind = (typeof TODAY_ORDER_IMPACT_KINDS)[number];

export type TodayOrderImpactChange =
  | { kind: 'COST_PROFILE_EDIT'; profileId: string; originVariantId?: string }
  | { kind: 'COST_PROFILE_ARCHIVE'; profileId: string }
  | { kind: 'COST_DETACH'; profileIds: readonly string[]; variantIds: readonly string[] }
  | { kind: 'DESI_CLEAR'; variantIds: readonly string[] };

export interface TodayOrderImpactProduct {
  productId: string;
  title: string;
  imageUrl: string | null;
}

export interface TodayOrderImpact {
  /** The open business date the counts describe (YYYY-MM-DD). */
  businessDate: string;
  /** Today's orders whose profit is recalculated by the change. */
  changedOrderCount: number;
  /** Today's orders that carry a line left without a cost or a desi by the change. */
  uncalculableOrderCount: number;
  /** Distinct products of the variants the change reaches (cost edit only, else 0). */
  linkedProductCount: number;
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
  otherProductCount: number;
  sharedAcrossProducts: boolean;
  otherProducts: TodayOrderImpactProduct[];
}

/**
 * The variant ids a change reaches: `changed` (their orders are recalculated) and
 * `bare` (the subset left without a cost or a desi).
 */
interface ResolvedChange {
  changed: string[];
  bare: string[];
  products: ProductImpact;
}

type ChangeOfKind<K extends TodayOrderImpactKind> = Extract<TodayOrderImpactChange, { kind: K }>;

/** A cost profile that is not archived; only such a profile prices an order. */
const ACTIVE_PROFILE_WHERE = { archivedAt: null } as const satisfies Prisma.CostProfileWhereInput;

function noProductImpact(): ProductImpact {
  return {
    linkedProductCount: 0,
    otherProductCount: 0,
    sharedAcrossProducts: false,
    otherProducts: [],
  };
}

/**
 * The number of distinct stored orders of the store placed on or after `cutoff`, not
 * cancelled, carrying at least one item of the given variants. The ONLY place that
 * counts for the preview. An empty variant list returns 0 without a query.
 */
export async function countTodayOrdersForVariants(
  client: Prisma.TransactionClient,
  args: { organizationId: string; storeId: string; variantIds: readonly string[]; cutoff: Date },
): Promise<number> {
  const { organizationId, storeId, variantIds, cutoff } = args;
  if (variantIds.length === 0) {
    return 0;
  }
  return client.order.count({
    where: {
      organizationId,
      storeId,
      orderDate: { gte: cutoff },
      status: { not: OrderStatus.CANCELLED },
      items: { some: { organizationId, productVariantId: { in: [...variantIds] } } },
    },
  });
}

/** The profile of the store, or 404 (same answer for a missing, foreign-org or foreign-store id). */
async function findStoreProfile(
  scope: StoreScope,
  profileId: string,
): Promise<{ archivedAt: Date | null }> {
  const profile = await prisma.costProfile.findFirst({
    where: { id: profileId, organizationId: scope.organizationId, storeId: scope.storeId },
    select: { archivedAt: true },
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

/** The store's variants linked to the profile (a link to a variant outside the store adds nothing). */
async function linkedStoreVariants(
  scope: StoreScope,
  profileId: string,
): Promise<{ id: string; productId: string }[]> {
  return prisma.productVariant.findMany({
    where: {
      organizationId: scope.organizationId,
      storeId: scope.storeId,
      costProfileLinks: { some: { organizationId: scope.organizationId, profileId } },
    },
    select: { id: true, productId: true },
  });
}

/**
 * Of `variantIds`, the ones left with ZERO active cost profiles once the profiles in
 * `removedProfileIds` stop counting (a variant that keeps another active profile is
 * changed, not bare).
 */
async function variantsLeftWithoutCost(
  scope: StoreScope,
  variantIds: readonly string[],
  removedProfileIds: readonly string[],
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
          profileId: { notIn: [...removedProfileIds] },
          profile: {
            organizationId: scope.organizationId,
            storeId: scope.storeId,
            ...ACTIVE_PROFILE_WHERE,
          },
        },
      },
    },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/**
 * The products a cost edit reaches. The product of `originProductId` is the one the
 * seller is editing from; every other product is "another product" (sizes of one
 * product share one product row and never count as other products).
 */
async function productImpact(
  scope: StoreScope,
  changed: readonly { productId: string }[],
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
    linkedProductCount: linkedProductIds.size,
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
  return {
    changed: changed.map((variant) => variant.id),
    bare: [],
    products: await productImpact(scope, changed, originProductId),
  };
}

async function resolveProfileArchive(
  scope: StoreScope,
  change: ChangeOfKind<'COST_PROFILE_ARCHIVE'>,
): Promise<ResolvedChange> {
  const profile = await findStoreProfile(scope, change.profileId);
  if (profile.archivedAt !== null) {
    return { changed: [], bare: [], products: noProductImpact() };
  }
  const changed = (await linkedStoreVariants(scope, change.profileId)).map((variant) => variant.id);
  return {
    changed,
    bare: await variantsLeftWithoutCost(scope, changed, [change.profileId]),
    products: noProductImpact(),
  };
}

async function resolveDetach(
  scope: StoreScope,
  change: ChangeOfKind<'COST_DETACH'>,
): Promise<ResolvedChange> {
  // Ids outside the store are dropped and contribute nothing. Only an active profile
  // prices an order, so detaching an archived one changes none.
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
            ...ACTIVE_PROFILE_WHERE,
          },
        },
      },
    },
    select: { id: true },
  });
  const changed = rows.map((row) => row.id);
  return {
    changed,
    bare: await variantsLeftWithoutCost(scope, changed, change.profileIds),
    products: noProductImpact(),
  };
}

async function resolveDesiClear(
  scope: StoreScope,
  change: ChangeOfKind<'DESI_CLEAR'>,
): Promise<ResolvedChange> {
  // Only a variant with a seller desi changes. After the clear its override is empty,
  // so it is bare under the missing-desi rule when Trendyol has no desi either and the
  // variant is physical (MISSING_DESI_VARIANT_WHERE, defined once).
  const rows = await prisma.productVariant.findMany({
    where: {
      organizationId: scope.organizationId,
      storeId: scope.storeId,
      id: { in: [...change.variantIds] },
      dimensionalWeightOverride: { not: MISSING_DESI_VARIANT_WHERE.dimensionalWeightOverride },
    },
    select: { id: true, syncedDimensionalWeight: true, isDigital: true },
  });
  return {
    changed: rows.map((row) => row.id),
    bare: rows
      .filter(
        (row) =>
          row.syncedDimensionalWeight === MISSING_DESI_VARIANT_WHERE.syncedDimensionalWeight &&
          row.isDigital === MISSING_DESI_VARIANT_WHERE.isDigital,
      )
      .map((row) => row.id),
    products: noProductImpact(),
  };
}

function resolveChange(scope: StoreScope, change: TodayOrderImpactChange): Promise<ResolvedChange> {
  switch (change.kind) {
    case 'COST_PROFILE_EDIT':
      return resolveProfileEdit(scope, change);
    case 'COST_PROFILE_ARCHIVE':
      return resolveProfileArchive(scope, change);
    case 'COST_DETACH':
      return resolveDetach(scope, change);
    case 'DESI_CLEAR':
      return resolveDesiClear(scope, change);
    default: {
      const _exhaustive: never = change;
      throw new Error(`Unhandled today-order impact change: ${JSON.stringify(_exhaustive)}`);
    }
  }
}

/**
 * How many of today's orders of the store `change` reaches, and how many of them it
 * leaves without a cost or a desi. Every read is filtered by the organization and the
 * store. A profile id outside the store is a 404 (CostProfileNotFoundError), as is an
 * origin variant outside it (NotFoundError); in the list kinds, ids outside the store
 * are dropped.
 */
export async function getTodayOrderImpact(args: {
  organizationId: string;
  storeId: string;
  change: TodayOrderImpactChange;
  now?: Date;
}): Promise<TodayOrderImpact> {
  const scope: StoreScope = { organizationId: args.organizationId, storeId: args.storeId };
  const { cutoff, openBusinessDate } = completedDaysScope(args.now);
  const resolved = await resolveChange(scope, args.change);

  const [changedOrderCount, uncalculableOrderCount] = await Promise.all([
    countTodayOrdersForVariants(prisma, { ...scope, variantIds: resolved.changed, cutoff }),
    countTodayOrdersForVariants(prisma, { ...scope, variantIds: resolved.bare, cutoff }),
  ]);

  return {
    businessDate: openBusinessDate,
    changedOrderCount,
    uncalculableOrderCount,
    linkedProductCount: resolved.products.linkedProductCount,
    otherProductCount: resolved.products.otherProductCount,
    sharedAcrossProducts: resolved.products.sharedAcrossProducts,
    otherProducts: resolved.products.otherProducts,
  };
}
