import { randomUUID } from 'node:crypto';

import { Prisma, prisma } from '@pazarsync/db';
import type { CostProfile, PrismaClient } from '@pazarsync/db';
import {
  CostChargeBasis,
  CostProfileScope,
  CostProfileType,
  ProfitRecomputeReason,
} from '@pazarsync/db/enums';
import { enqueueProfitRecomputeForVariants } from '@pazarsync/profit';
import { PURCHASE_COST_PROFILE_TYPE } from '@pazarsync/utils';

import { QUICK_COST_MAX_VARIANTS } from '../config/cost-write-limits';
import {
  CostProfileNameTakenError,
  CostProfileVariantOrgMismatchError,
  NotFoundError,
  QuickCostNotFoundError,
  QuickCostPurchaseProfileConflictError,
  ValidationError,
} from '../lib/errors';
import { isUniqueViolationOn } from '../lib/map-transaction-error';
import { runStoreCostWrite } from '../lib/store-cost-write';
import type { QuickCostTarget } from '../validators/quick-cost.validator';
import { flipBufferForVariants } from './live-performance-buffer-flip.service';

/**
 * Quick amounts (cost entry redesign, slice 1, plan D11; spec 5.4, 5.5, 7.5). A quick
 * amount is a variant's own, nameless product cost (COGS) profile (`scope = LISTING_OWN`,
 * owned by the variant through `ownerVariantId`) and the variant's link to it. A set creates the own
 * profile or appends a version to it, and links it; a clear removes the link only, so the
 * profile and its history stay and the next set reuses them. A convert turns the own
 * profile, in place, into a named SHARED profile that the variant stays linked to.
 *
 * A variant's purchase cost comes either from its quick amount or from SHARED product
 * cost (COGS) profiles, never both: a set refuses a target linked to a non-archived SHARED COGS
 * profile unless the request detaches it, and always removes links to archived ones.
 *
 * Every write runs under the store cost lock (`runStoreCostWrite`), reads before writes,
 * and its statement count does not grow with the number of variants (one grouped
 * `updateMany` per distinct VAT rate aside).
 */

export interface ResolvedQuickCostTarget {
  readonly storeId: string;
  readonly variantIds: string[];
}

export interface SetQuickCostArgs {
  readonly orgId: string;
  readonly actorId: string;
  readonly accessibleStoreIds: string[] | null;
  readonly target: QuickCostTarget;
  readonly amountGross: string;
  readonly vatRate: number | undefined;
  readonly detachPurchaseProfiles: boolean;
}

export interface SetQuickCostResult {
  readonly changedVariantCount: number;
  readonly bufferEntriesPromoted: number;
}

export interface ClearQuickCostArgs {
  readonly orgId: string;
  readonly accessibleStoreIds: string[] | null;
  readonly target: QuickCostTarget;
}

export interface ClearQuickCostResult {
  readonly clearedVariantCount: number;
}

export interface ConvertQuickCostArgs {
  readonly orgId: string;
  readonly actorId: string;
  readonly accessibleStoreIds: string[] | null;
  readonly variantId: string;
  /** The profile name, already trimmed by the validator. */
  readonly name: string;
}

const NOTHING_SET: SetQuickCostResult = { changedVariantCount: 0, bufferEntriesPromoted: 0 };

/** A quick amount is a purchase cost, so each of its versions is charged per unit. */
const QUICK_COST_CHARGE_BASIS = CostChargeBasis.PER_UNIT;

/** The fields a quick amount version may record as changed. */
type QuickCostChangedField = 'amountGross' | 'vatRate';

/** A variant's own profile as the set reads it, under its row lock. */
interface OwnProfileState {
  readonly id: string;
  readonly variantId: string;
  readonly type: CostProfileType;
  readonly amountGross: Prisma.Decimal;
  readonly vatRate: Prisma.Decimal;
  readonly note: string | null;
  readonly archivedAt: Date | null;
  readonly latestVersion: number;
}

/** An existing own profile the set changes, with its next version. */
interface OwnProfileUpdate {
  readonly profile: OwnProfileState;
  readonly vatRate: Prisma.Decimal;
  readonly changedFields: QuickCostChangedField[];
}

// --- Target resolution -------------------------------------------------------

/**
 * VARIANTS target: the same rules and error as the attach routes' variant guard. Every
 * id must be a variant of the organization in a store the caller may access
 * (`accessibleStoreIds` null = every store), else 422; an ungranted store's variant is
 * indistinguishable from a missing one. All of them must share one store (422 too).
 * Ids are lowercased before they are deduped (Postgres reads a uuid case-insensitively
 * but always returns it lowercase), and the result carries the ids the database
 * returned, so every later Map/Set lookup keyed by a variant id matches.
 */
async function resolveVariantsTarget(
  orgId: string,
  accessibleStoreIds: string[] | null,
  variantIds: readonly string[],
): Promise<ResolvedQuickCostTarget> {
  const ids = [...new Set(variantIds.map((id) => id.toLowerCase()))].sort();
  const rows = await prisma.productVariant.findMany({
    where: {
      id: { in: ids },
      organizationId: orgId,
      ...(accessibleStoreIds !== null ? { storeId: { in: accessibleStoreIds } } : {}),
    },
    select: { id: true, storeId: true },
  });
  if (rows.length !== ids.length) {
    throw new CostProfileVariantOrgMismatchError('(multiple)', '(multiple)');
  }
  const storeId = rows[0]?.storeId;
  if (storeId === undefined || rows.some((row) => row.storeId !== storeId)) {
    throw new CostProfileVariantOrgMismatchError('(cross-store)', '(cross-store)');
  }
  return { storeId, variantIds: rows.map((row) => row.id).sort() };
}

/**
 * PRODUCT target: every variant of a product of the organization in a store the caller
 * may access, in ascending id order. Another product id is a 404 (never disclosing a
 * product of another tenant or store); more than QUICK_COST_MAX_VARIANTS variants is a
 * 422 on `target`.
 */
async function resolveProductTarget(
  orgId: string,
  accessibleStoreIds: string[] | null,
  productId: string,
): Promise<ResolvedQuickCostTarget> {
  const product = await prisma.product.findFirst({
    where: {
      id: productId,
      organizationId: orgId,
      ...(accessibleStoreIds !== null ? { storeId: { in: accessibleStoreIds } } : {}),
    },
    select: { storeId: true },
  });
  if (product === null) {
    throw new NotFoundError('Product', productId);
  }
  const variants = await prisma.productVariant.findMany({
    where: { productId, organizationId: orgId, storeId: product.storeId },
    select: { id: true },
    orderBy: { id: 'asc' },
    take: QUICK_COST_MAX_VARIANTS + 1,
  });
  if (variants.length > QUICK_COST_MAX_VARIANTS) {
    throw new ValidationError([{ field: 'target', code: 'QUICK_COST_TOO_MANY_VARIANTS' }]);
  }
  return { storeId: product.storeId, variantIds: variants.map((variant) => variant.id) };
}

/**
 * Resolves a quick-cost target to its one store and its variant ids, before the write's
 * transaction (the store and the variants' ids are immutable, so the read cannot go
 * stale). The store is the one whose cost lock the write takes.
 */
export async function resolveQuickCostTarget(
  orgId: string,
  accessibleStoreIds: string[] | null,
  target: QuickCostTarget,
): Promise<ResolvedQuickCostTarget> {
  switch (target.kind) {
    case 'VARIANTS':
      return resolveVariantsTarget(orgId, accessibleStoreIds, target.variantIds);
    case 'PRODUCT':
      return resolveProductTarget(orgId, accessibleStoreIds, target.productId);
    default: {
      const exhaustive: never = target;
      throw new Error(`Unhandled quick-cost target: ${JSON.stringify(exhaustive)}`);
    }
  }
}

// --- Reads under the store cost lock -----------------------------------------

/** The links of `variantIds` to their own (LISTING_OWN) profiles. */
function ownLinkWhere(
  orgId: string,
  storeId: string,
  variantIds: readonly string[],
): Prisma.ProductVariantCostProfileWhereInput {
  return {
    productVariantId: { in: [...variantIds] },
    organizationId: orgId,
    profile: { organizationId: orgId, storeId, scope: CostProfileScope.LISTING_OWN },
  };
}

/**
 * The own profiles of `variantIds`, row-locked (`FOR UPDATE`) in id order, each with its
 * latest version number, keyed by owner variant id. The lock is taken by a raw id-only
 * select; the rows are then read through Prisma for typed columns.
 */
async function lockOwnProfiles(
  tx: Prisma.TransactionClient,
  orgId: string,
  storeId: string,
  variantIds: readonly string[],
): Promise<Map<string, OwnProfileState>> {
  const ids = [...variantIds];
  const locked = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM cost_profiles
    WHERE organization_id = ${orgId}::uuid
      AND store_id = ${storeId}::uuid
      AND scope = ${CostProfileScope.LISTING_OWN}::"CostProfileScope"
      AND owner_variant_id = ANY(${ids}::uuid[])
    ORDER BY id
    FOR UPDATE
  `;
  const byVariant = new Map<string, OwnProfileState>();
  if (locked.length === 0) return byVariant;

  const profileIds = locked.map((row) => row.id);
  const profiles = await tx.costProfile.findMany({
    where: { id: { in: profileIds }, organizationId: orgId, storeId },
    select: {
      id: true,
      ownerVariantId: true,
      type: true,
      amountGross: true,
      vatRate: true,
      note: true,
      archivedAt: true,
    },
  });
  const latestVersions = await tx.costProfileVersion.groupBy({
    by: ['profileId'],
    where: { profileId: { in: profileIds }, organizationId: orgId },
    _max: { version: true },
  });
  const latestByProfile = new Map<string, number>(
    latestVersions.map((row) => [row.profileId, row._max.version ?? 0]),
  );
  for (const profile of profiles) {
    if (profile.ownerVariantId === null) continue;
    byVariant.set(profile.ownerVariantId, {
      id: profile.id,
      variantId: profile.ownerVariantId,
      type: profile.type,
      amountGross: profile.amountGross,
      vatRate: profile.vatRate,
      note: profile.note,
      archivedAt: profile.archivedAt,
      latestVersion: latestByProfile.get(profile.id) ?? 0,
    });
  }
  return byVariant;
}

// --- Default VAT rate --------------------------------------------------------

/**
 * The VAT rate a quick-cost set without a request rate applies to each variant: the
 * rate of the variant's own (LISTING_OWN) profile, found by its owner variant whether or
 * not it is linked (a clear keeps the profile), else the rate of a linked profile that
 * once was a quick amount (a convert takes the own profile away, not the seller's rate),
 * else the variant's marketplace sale VAT rate, else null. Keyed by the database's variant id; a variant outside the
 * (orgId, storeId) scope is absent. The one resolver of that precedence: the set
 * (`resolveTargetVatRates`, inside its transaction, where the own profiles are already
 * row-locked) and the variant cost-profile read (`defaultQuickVatRate`) both call it,
 * with the same organization and store filters, so the read shows the rate the set saves.
 */
export async function readDefaultQuickVatRates(
  client: Prisma.TransactionClient | PrismaClient,
  orgId: string,
  storeId: string,
  variantIds: readonly string[],
): Promise<Map<string, number | null>> {
  const rates = new Map<string, number | null>();
  if (variantIds.length === 0) return rates;

  const ids = [...variantIds];
  // Sequential, not Promise.all: inside an interactive transaction the client runs one
  // statement at a time anyway.
  const ownProfiles = await client.costProfile.findMany({
    where: {
      organizationId: orgId,
      storeId,
      scope: CostProfileScope.LISTING_OWN,
      ownerVariantId: { in: ids },
    },
    select: { ownerVariantId: true, vatRate: true },
  });
  const convertedLinks = await client.productVariantCostProfile.findMany({
    where: {
      organizationId: orgId,
      productVariantId: { in: ids },
      profile: {
        organizationId: orgId,
        storeId,
        type: CostProfileType.COGS,
        scope: CostProfileScope.SHARED,
        // A version without a name was written while the profile was a quick amount.
        versions: { some: { name: null } },
      },
    },
    // Oldest first, so the profile attached last, or whose link quantity changed last (a
    // quantity change moves attachedAt), wins below.
    orderBy: [{ attachedAt: 'asc' }, { id: 'asc' }],
    select: { productVariantId: true, profile: { select: { vatRate: true } } },
  });
  const variants = await client.productVariant.findMany({
    where: { id: { in: ids }, organizationId: orgId, storeId },
    select: { id: true, vatRate: true },
  });

  const quickRateByVariant = new Map<string, Prisma.Decimal>();
  for (const link of convertedLinks) {
    quickRateByVariant.set(link.productVariantId, link.profile.vatRate);
  }
  for (const profile of ownProfiles) {
    if (profile.ownerVariantId !== null) {
      quickRateByVariant.set(profile.ownerVariantId, profile.vatRate);
    }
  }
  for (const variant of variants) {
    const quickRate = quickRateByVariant.get(variant.id);
    rates.set(variant.id, quickRate !== undefined ? quickRate.toNumber() : variant.vatRate);
  }
  return rates;
}

/**
 * The VAT rate each target's quick amount takes: the request's rate, else the default of
 * `readDefaultQuickVatRates` (quick amount rate, else marketplace sale VAT rate). Throws
 * a 422 on `vatRate` when any target resolves to none.
 */
async function resolveTargetVatRates(
  tx: Prisma.TransactionClient,
  orgId: string,
  storeId: string,
  variantIds: readonly string[],
  requestVatRate: Prisma.Decimal | undefined,
): Promise<Map<string, Prisma.Decimal>> {
  const resolved = new Map<string, Prisma.Decimal>();
  if (requestVatRate !== undefined) {
    for (const variantId of variantIds) resolved.set(variantId, requestVatRate);
    return resolved;
  }

  const defaults = await readDefaultQuickVatRates(tx, orgId, storeId, variantIds);
  for (const variantId of variantIds) {
    const rate = defaults.get(variantId);
    if (rate === undefined || rate === null) {
      throw new ValidationError([{ field: 'vatRate', code: 'QUICK_COST_VAT_RATE_REQUIRED' }]);
    }
    resolved.set(variantId, new Prisma.Decimal(rate));
  }
  return resolved;
}

/** The fields of an existing own profile the set changes; empty when none. */
function changedFieldsOf(
  profile: OwnProfileState,
  amountGross: Prisma.Decimal,
  vatRate: Prisma.Decimal,
): QuickCostChangedField[] {
  const changed: QuickCostChangedField[] = [];
  if (!profile.amountGross.equals(amountGross)) changed.push('amountGross');
  if (!profile.vatRate.equals(vatRate)) changed.push('vatRate');
  return changed;
}

/** Groups items by the string form of a VAT rate, so one updateMany serves each rate. */
function groupByVatRate(updates: readonly OwnProfileUpdate[]): Map<string, OwnProfileUpdate[]> {
  const groups = new Map<string, OwnProfileUpdate[]>();
  for (const update of updates) {
    const key = update.vatRate.toString();
    const group = groups.get(key);
    if (group === undefined) {
      groups.set(key, [update]);
    } else {
      group.push(update);
    }
  }
  return groups;
}

// --- Service functions -------------------------------------------------------

/**
 * Writes a quick amount (`amountGross`, VAT included) on every target. Inside the store
 * cost lock, reads before writes:
 *   1. the targets' links to SHARED product cost (COGS) profiles: a non-archived one without
 *      `detachPurchaseProfiles` is a 409 QUICK_COST_PURCHASE_PROFILE_CONFLICT (its meta
 *      counts the targets with such a link and all targets, and says whether every such
 *      link has quantity 1);
 *   2. the targets' own profiles (row-locked in id order) and own links;
 *   3. each target's VAT rate (request ?? own profile ?? variant sale rate; 422 if none);
 *   4. delete the purchase links: archived ones always, the others when detaching
 *      (trg_log_cost_link_removal logs each);
 *   5. create the missing own profiles with their version 1;
 *   6. update the own profiles whose amount or VAT rate differs (one updateMany per
 *      VAT rate), each with one new version;
 *   7. link every target to its own profile (existing links are skipped);
 *   8. when a target changed (a purchase link deleted, a profile created, a version
 *      added or a link created), flip the Live Performance buffer and queue a profit
 *      recompute (COST_CHANGED) for the changed targets. Nothing changed returns zeros.
 */
export async function setQuickCost(args: SetQuickCostArgs): Promise<SetQuickCostResult> {
  const { orgId, actorId, detachPurchaseProfiles } = args;
  const { storeId, variantIds } = await resolveQuickCostTarget(
    orgId,
    args.accessibleStoreIds,
    args.target,
  );
  // A product without variants targets nothing, so nothing changes.
  if (variantIds.length === 0) return NOTHING_SET;

  const amountGross = new Prisma.Decimal(args.amountGross);
  const requestVatRate = args.vatRate === undefined ? undefined : new Prisma.Decimal(args.vatRate);

  return runStoreCostWrite(storeId, async (tx) => {
    // 1. Purchase links of the targets: their links to SHARED product cost (COGS) profiles.
    const purchaseLinks = await tx.productVariantCostProfile.findMany({
      where: {
        productVariantId: { in: variantIds },
        organizationId: orgId,
        profile: {
          organizationId: orgId,
          storeId,
          scope: CostProfileScope.SHARED,
          type: PURCHASE_COST_PROFILE_TYPE,
        },
      },
      select: {
        id: true,
        productVariantId: true,
        profileId: true,
        quantity: true,
        profile: { select: { archivedAt: true } },
      },
    });
    const activePurchaseLinks = purchaseLinks.filter((link) => link.profile.archivedAt === null);
    if (activePurchaseLinks.length > 0 && !detachPurchaseProfiles) {
      throw new QuickCostPurchaseProfileConflictError(
        activePurchaseLinks.map((link) => link.profileId),
        {
          conflictingVariantCount: new Set(activePurchaseLinks.map((link) => link.productVariantId))
            .size,
          targetVariantCount: variantIds.length,
          allLinksSingleQuantity: activePurchaseLinks.every((link) => link.quantity === 1),
        },
      );
    }

    // 2. Own profiles (row-locked) and the targets that already link theirs.
    const ownProfiles = await lockOwnProfiles(tx, orgId, storeId, variantIds);
    const ownLinks = await tx.productVariantCostProfile.findMany({
      where: ownLinkWhere(orgId, storeId, variantIds),
      select: { productVariantId: true },
    });
    const linkedVariantIds = new Set(ownLinks.map((link) => link.productVariantId));

    // 3. VAT rate per target (the own profiles it reads are the rows locked in step 2).
    const vatRates = await resolveTargetVatRates(tx, orgId, storeId, variantIds, requestVatRate);

    // Plan the profile writes from the reads.
    const creates: Array<{ id: string; variantId: string; vatRate: Prisma.Decimal }> = [];
    const updates: OwnProfileUpdate[] = [];
    for (const variantId of variantIds) {
      const vatRate = vatRates.get(variantId);
      if (vatRate === undefined) {
        throw new ValidationError([{ field: 'vatRate', code: 'QUICK_COST_VAT_RATE_REQUIRED' }]);
      }
      const profile = ownProfiles.get(variantId);
      if (profile === undefined) {
        creates.push({ id: randomUUID(), variantId, vatRate });
        continue;
      }
      const changedFields = changedFieldsOf(profile, amountGross, vatRate);
      if (changedFields.length > 0) {
        updates.push({ profile, vatRate, changedFields });
      }
    }

    // 4. Delete the purchase links the quick amount replaces.
    const removedPurchaseLinks = purchaseLinks.filter(
      (link) => link.profile.archivedAt !== null || detachPurchaseProfiles,
    );
    if (removedPurchaseLinks.length > 0) {
      await tx.productVariantCostProfile.deleteMany({
        where: { id: { in: removedPurchaseLinks.map((link) => link.id) }, organizationId: orgId },
      });
    }

    // 5. Create the missing own profiles and their version 1 (the version's
    // effectiveFrom is the transaction start, written by the database).
    if (creates.length > 0) {
      await tx.costProfile.createMany({
        data: creates.map((create) => ({
          id: create.id,
          organizationId: orgId,
          storeId,
          scope: CostProfileScope.LISTING_OWN,
          ownerVariantId: create.variantId,
          name: null,
          type: PURCHASE_COST_PROFILE_TYPE,
          amountGross,
          vatRate: create.vatRate,
          note: null,
          createdBy: actorId,
          updatedBy: actorId,
        })),
      });
      await tx.costProfileVersion.createMany({
        data: creates.map((create) => ({
          profileId: create.id,
          organizationId: orgId,
          version: 1,
          name: null,
          type: PURCHASE_COST_PROFILE_TYPE,
          chargeBasis: QUICK_COST_CHARGE_BASIS,
          amountGross,
          vatRate: create.vatRate,
          note: null,
          archivedAt: null,
          changedFields: [],
          changedBy: actorId,
        })),
      });
    }

    // 6. Update the own profiles whose amount or VAT rate differs, one updateMany per
    // VAT rate, and append one version to each.
    if (updates.length > 0) {
      for (const group of groupByVatRate(updates).values()) {
        const [first] = group;
        if (first === undefined) continue;
        await tx.costProfile.updateMany({
          where: {
            id: { in: group.map((update) => update.profile.id) },
            organizationId: orgId,
            storeId,
            scope: CostProfileScope.LISTING_OWN,
          },
          data: { amountGross, vatRate: first.vatRate, updatedBy: actorId },
        });
      }
      await tx.costProfileVersion.createMany({
        data: updates.map((update) => ({
          profileId: update.profile.id,
          organizationId: orgId,
          version: update.profile.latestVersion + 1,
          name: null,
          type: update.profile.type,
          chargeBasis: QUICK_COST_CHARGE_BASIS,
          amountGross,
          vatRate: update.vatRate,
          note: update.profile.note,
          archivedAt: update.profile.archivedAt,
          changedFields: update.changedFields,
          changedBy: actorId,
        })),
      });
    }

    // 7. Link every target to its own profile; a link that exists is skipped.
    const createdProfileIdByVariant = new Map<string, string>(
      creates.map((create) => [create.variantId, create.id]),
    );
    const links: Array<{ productVariantId: string; profileId: string }> = [];
    for (const variantId of variantIds) {
      const profileId = ownProfiles.get(variantId)?.id ?? createdProfileIdByVariant.get(variantId);
      if (profileId !== undefined) links.push({ productVariantId: variantId, profileId });
    }
    await tx.productVariantCostProfile.createMany({
      data: links.map((link) => ({ ...link, organizationId: orgId, attachedBy: actorId })),
      skipDuplicates: true,
    });

    // 8. Flip and enqueue for the changed targets only.
    const changed = new Set<string>([
      ...removedPurchaseLinks.map((link) => link.productVariantId),
      ...creates.map((create) => create.variantId),
      ...updates.map((update) => update.profile.variantId),
      ...variantIds.filter((variantId) => !linkedVariantIds.has(variantId)),
    ]);
    if (changed.size === 0) return NOTHING_SET;

    const changedVariantIds = [...changed].sort();
    // Lock order: the buffer before the recompute queue, as attach and replace do.
    const bufferEntriesPromoted = await flipBufferForVariants(tx, {
      organizationId: orgId,
      storeId,
      variantIds: changedVariantIds,
    });
    await enqueueProfitRecomputeForVariants(tx, {
      organizationId: orgId,
      variantIds: changedVariantIds,
      reason: ProfitRecomputeReason.COST_CHANGED,
    });
    return { changedVariantCount: changedVariantIds.length, bufferEntriesPromoted };
  });
}

/**
 * Removes the quick amount of every target: deletes the targets' links to their own
 * profiles under the store cost lock (trg_log_cost_link_removal logs each) and queues a
 * profit recompute (COST_CHANGED) for those variants. The own profiles and their
 * versions stay; a later set reuses them. No buffer flip: removing a cost never makes an
 * order calculable.
 */
export async function clearQuickCost(args: ClearQuickCostArgs): Promise<ClearQuickCostResult> {
  const { orgId } = args;
  const { storeId, variantIds } = await resolveQuickCostTarget(
    orgId,
    args.accessibleStoreIds,
    args.target,
  );
  if (variantIds.length === 0) return { clearedVariantCount: 0 };

  return runStoreCostWrite(storeId, async (tx) => {
    const ownLinks = await tx.productVariantCostProfile.findMany({
      where: ownLinkWhere(orgId, storeId, variantIds),
      select: { id: true, productVariantId: true },
    });
    if (ownLinks.length === 0) return { clearedVariantCount: 0 };

    const deleted = await tx.productVariantCostProfile.deleteMany({
      where: { id: { in: ownLinks.map((link) => link.id) }, organizationId: orgId },
    });
    await enqueueProfitRecomputeForVariants(tx, {
      organizationId: orgId,
      variantIds: ownLinks.map((link) => link.productVariantId),
      reason: ProfitRecomputeReason.COST_CHANGED,
    });
    return { clearedVariantCount: deleted.count };
  });
}

/**
 * Turns a variant's quick amount into a named SHARED product cost profile, in place:
 * the own profile row takes the name, becomes SHARED and loses its owner variant, so its
 * id, its versions and the variant's link to it (with its attach instant) all stay, and
 * no link is removed or created. Inside the store cost lock:
 *   1. the variant's own profile (row-locked) and its link to it; a variant without
 *      either (no quick amount, or a cleared one) is a 404 QUICK_COST_NOT_FOUND;
 *   2. one updateMany sets name, scope and owner together (the scope shape check needs
 *      all three in one statement);
 *   3. one new version records the name and the scope change at the same amount;
 *   4. a profit recompute (COST_CHANGED) is queued for the variant, so the open day
 *      re-pins to the new version. No buffer flip: the variant was costed before and is
 *      costed after.
 * A name already used in the store is a 409 COST_PROFILE_NAME_TAKEN. Only a violation
 * on the name column maps to it: the version insert has its own unique key, and a
 * collision there is not the seller's to fix.
 */
export async function convertQuickCostToProfile(args: ConvertQuickCostArgs): Promise<CostProfile> {
  const { orgId, actorId, name } = args;
  const { storeId, variantIds } = await resolveQuickCostTarget(orgId, args.accessibleStoreIds, {
    kind: 'VARIANTS',
    variantIds: [args.variantId],
  });
  // The database's form of the id, so the own-profile lookup by owner variant matches.
  const [variantId] = variantIds;
  if (variantId === undefined) throw new QuickCostNotFoundError(args.variantId);

  try {
    return await runStoreCostWrite(storeId, async (tx) => {
      // 1. The own profile (row-locked) and the variant's link to it.
      const own = (await lockOwnProfiles(tx, orgId, storeId, [variantId])).get(variantId);
      if (own === undefined) throw new QuickCostNotFoundError(variantId);
      const ownLink = await tx.productVariantCostProfile.findFirst({
        where: { ...ownLinkWhere(orgId, storeId, [variantId]), profileId: own.id },
        select: { id: true },
      });
      if (ownLink === null) throw new QuickCostNotFoundError(variantId);

      // 2. Name, scope and owner change in one statement.
      const updated = await tx.costProfile.updateMany({
        where: {
          id: own.id,
          organizationId: orgId,
          storeId,
          scope: CostProfileScope.LISTING_OWN,
        },
        data: {
          name,
          scope: CostProfileScope.SHARED,
          ownerVariantId: null,
          updatedBy: actorId,
        },
      });
      // Unreachable under the row lock; kept as the backstop.
      if (updated.count !== 1) throw new QuickCostNotFoundError(variantId);

      // 3. The version that records the conversion (effectiveFrom is written by the
      // database: the transaction start).
      await tx.costProfileVersion.create({
        data: {
          profileId: own.id,
          organizationId: orgId,
          version: own.latestVersion + 1,
          name,
          type: own.type,
          chargeBasis: QUICK_COST_CHARGE_BASIS,
          amountGross: own.amountGross,
          vatRate: own.vatRate,
          note: own.note,
          archivedAt: own.archivedAt,
          changedFields: ['name', 'scope'],
          changedBy: actorId,
        },
      });

      // 4. Re-pin the variant's open orders to the new version.
      await enqueueProfitRecomputeForVariants(tx, {
        organizationId: orgId,
        variantIds: [variantId],
        reason: ProfitRecomputeReason.COST_CHANGED,
      });

      return tx.costProfile.findFirstOrThrow({ where: { id: own.id, organizationId: orgId } });
    });
  } catch (err) {
    if (isUniqueViolationOn(err, 'name')) throw new CostProfileNameTakenError(name);
    throw err;
  }
}
