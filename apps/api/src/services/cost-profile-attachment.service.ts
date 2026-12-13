import { prisma } from '@pazarsync/db';
import type { CostProfile, Prisma } from '@pazarsync/db';
import { CostProfileScope, CostProfileType, ProfitRecomputeReason } from '@pazarsync/db/enums';
import { enqueueProfitRecomputeForVariants } from '@pazarsync/profit';

import {
  CostProfileArchivedCannotAttachError,
  CostProfileNotFoundError,
  CostProfileVariantOrgMismatchError,
} from '../lib/errors';
import { SHARED_COST_PROFILE_WHERE } from '../lib/shared-cost-profile';
import { runStoreCostWrite } from '../lib/store-cost-write';
import { toQuickAmount, type QuickAmount } from '../validators/product.validator';
import { fetchCostAggregates } from './cost-aggregate.service';
import { flipBufferForVariants } from './live-performance-buffer-flip.service';
import { readDefaultQuickVatRates } from './quick-cost.service';

// ─── Cross-org guard helpers ─────────────────────────────────────────────────

/**
 * What `guardProfiles` does with an archived profile: attach and replace REFUSE
 * it (409), detach ALLOWs it (an archived profile's links can still be removed).
 */
type ArchivedProfilePolicy = 'REFUSE' | 'ALLOW';

/**
 * Verify all profileIds belong to `orgId`, are in a store the caller may access,
 * and, under the REFUSE policy (attach and replace), are not archived. Detach
 * passes ALLOW: an archived profile can be detached.
 *
 * `accessibleStoreIds` is `null` for OWNER/ADMIN (every store, no narrowing) or
 * the caller's granted store-id list for MEMBER/VIEWER. When non-null, a profile
 * in an ungranted store is filtered out and treated as missing — the SAME 404 as
 * a nonexistent/cross-org profile. This keeps non-disclosure uniform with the
 * by-id routes: without it, attaching a real in-org/ungranted-store profile
 * returned 422 (via assertSameStore) while a nonexistent one returned 404, a
 * bounded existence oracle over profile UUIDs. An own (quick amount) profile is
 * filtered out the same way: attach, detach and replace address SHARED profiles only.
 *
 * Throws:
 *  - `CostProfileArchivedCannotAttachError` for the first archived profile found,
 *    under the REFUSE policy only (attach and replace). It is checked before the
 *    missing-profile check, so a set mixing an archived and a missing profile
 *    answers 409.
 *  - `CostProfileNotFoundError` for the first missing, cross-org, own or
 *    ungranted-store profile, under either policy. Rows are filtered by org,
 *    SHARED scope and accessible stores before the archive check, so an archived
 *    profile the caller cannot see stays a 404 even under ALLOW.
 *
 * The backend uses the postgres service role which bypasses RLS, so this
 * check is the service-layer enforcement (SECURITY.md §3).
 */
async function guardProfiles(
  orgId: string,
  profileIds: string[],
  accessibleStoreIds: string[] | null,
  archivedPolicy: ArchivedProfilePolicy,
): Promise<void> {
  const rows = await prisma.costProfile.findMany({
    where: {
      id: { in: profileIds },
      organizationId: orgId,
      ...SHARED_COST_PROFILE_WHERE,
      ...(accessibleStoreIds !== null ? { storeId: { in: accessibleStoreIds } } : {}),
    },
    select: { id: true, archivedAt: true },
  });

  // First check for archived profiles among those we found (attach and replace only)
  switch (archivedPolicy) {
    case 'REFUSE': {
      const archived = rows.find((r) => r.archivedAt !== null);
      if (archived !== undefined) {
        throw new CostProfileArchivedCannotAttachError(archived.id);
      }
      break;
    }
    case 'ALLOW':
      break;
    default: {
      const _exhaustive: never = archivedPolicy;
      throw new Error(`Unhandled archived profile policy: ${String(_exhaustive)}`);
    }
  }

  // Missing = nonexistent, cross-org, OR in an ungranted store (filtered above).
  if (rows.length !== profileIds.length) {
    const foundIds = new Set(rows.map((r) => r.id));
    const missingId = profileIds.find((id) => !foundIds.has(id));
    throw new CostProfileNotFoundError(missingId ?? profileIds[0]!);
  }
}

/**
 * Verify all variantIds belong to `orgId` AND — for a MEMBER/VIEWER caller — to
 * a store the caller has been granted access to.
 *
 * `accessibleStoreIds` is `null` for OWNER/ADMIN (see access every store, no
 * narrowing) or the caller's granted store-id list for MEMBER/VIEWER. When
 * non-null, a variant in an ungranted store fails the count and is rejected
 * exactly like a cross-org variant — non-disclosure: an ungranted store's
 * variant is indistinguishable from one that doesn't exist. This is the
 * store-access counterpart to the org guard; without it a MEMBER granted only
 * store A could attach/detach/replace cost profiles on store B's variants
 * (mutating store B's profit figures) just by knowing the variant UUIDs.
 *
 * Throws `CostProfileVariantOrgMismatchError` if any variant is missing, in a
 * different org, or in an ungranted store. HTTP 422 per spec §6.7.
 */
async function guardVariants(
  orgId: string,
  variantIds: string[],
  accessibleStoreIds: string[] | null,
): Promise<void> {
  const count = await prisma.productVariant.count({
    where: {
      id: { in: variantIds },
      organizationId: orgId,
      ...(accessibleStoreIds !== null ? { storeId: { in: accessibleStoreIds } } : {}),
    },
  });

  if (count !== variantIds.length) {
    throw new CostProfileVariantOrgMismatchError('(multiple)', '(multiple)');
  }
}

/**
 * Cost profiles are store-scoped: a profile may only attach to variants IN ITS
 * OWN store. Attach/replace produce the Cartesian product of profiles × variants,
 * so every profile AND every variant must resolve to a SINGLE common store. This
 * fetches the distinct storeIds of both sets and rejects (422, reusing the
 * variant-mismatch error — the frontend already localizes it) unless the union
 * collapses to one store. Guards against attaching store A's profile onto store
 * B's variant even within one org. (guardProfiles/guardVariants run first, so by
 * here every id is a real in-org profile/variant.)
 *
 * Returns the variants' single store id: the store whose cost lock the write takes,
 * and the store the Live Performance buffer flip runs on. Read from immutable
 * columns, so it is safe to resolve before the transaction. No variant resolving
 * cannot happen after guardVariants; it is refused like a variant mismatch.
 */
async function assertSameStore(
  orgId: string,
  profileIds: string[],
  variantIds: string[],
): Promise<string> {
  const [profiles, variants] = await Promise.all([
    prisma.costProfile.findMany({
      where: { id: { in: profileIds }, organizationId: orgId, ...SHARED_COST_PROFILE_WHERE },
      select: { storeId: true },
      distinct: ['storeId'],
    }),
    prisma.productVariant.findMany({
      where: { id: { in: variantIds }, organizationId: orgId },
      select: { storeId: true },
      distinct: ['storeId'],
    }),
  ]);
  const stores = new Set([...profiles.map((p) => p.storeId), ...variants.map((v) => v.storeId)]);
  if (stores.size > 1) {
    throw new CostProfileVariantOrgMismatchError('(cross-store)', '(cross-store)');
  }
  const storeId = variants[0]?.storeId;
  if (storeId === undefined) {
    throw new CostProfileVariantOrgMismatchError('(unknown)', '(unknown)');
  }
  return storeId;
}

/**
 * Re-checks, under the store cost lock, that none of `profileIds` was archived while
 * the write waited for the lock. guardProfiles answered before the transaction; an
 * archive takes the same lock, so after the acquire this plain read sees every
 * archive that committed meanwhile.
 *
 * Throws `CostProfileArchivedCannotAttachError` for the first archived profile.
 */
async function assertProfilesStillActive(
  tx: Prisma.TransactionClient,
  orgId: string,
  profileIds: string[],
): Promise<void> {
  if (profileIds.length === 0) return;
  const archived = await tx.costProfile.findFirst({
    where: { id: { in: profileIds }, organizationId: orgId, archivedAt: { not: null } },
    select: { id: true },
    orderBy: { id: 'asc' },
  });
  if (archived !== null) {
    throw new CostProfileArchivedCannotAttachError(archived.id);
  }
}

/**
 * Single purchase source (plan D10, spec 5.4): a variant's purchase cost comes either
 * from its quick amount or from COGS profiles, never both. When `profileIds` holds a
 * COGS profile, this deletes the quick amount links of `variantIds` (their links to a
 * LISTING_OWN profile), without confirmation. Runs under the store cost lock, before the
 * COGS links are created: the purchase-source trigger refuses a SHARED COGS link next
 * to an own link. trg_log_cost_link_removal writes one cost_link_removals row per
 * deleted link; the own profile and its versions stay, so a later quick set reuses them.
 * A set without a COGS profile never touches the quick amount.
 */
async function deleteQuickCostLinksForPurchaseSet(
  tx: Prisma.TransactionClient,
  orgId: string,
  profileIds: string[],
  variantIds: string[],
): Promise<void> {
  if (profileIds.length === 0) return;
  // A profile's role never crosses the COGS boundary (updateCostProfile refuses it),
  // so this read cannot go stale within the transaction.
  const purchaseProfile = await tx.costProfile.findFirst({
    where: { id: { in: profileIds }, organizationId: orgId, type: CostProfileType.COGS },
    select: { id: true },
  });
  if (purchaseProfile === null) return;
  await tx.productVariantCostProfile.deleteMany({
    where: {
      productVariantId: { in: variantIds },
      organizationId: orgId,
      profile: { organizationId: orgId, scope: CostProfileScope.LISTING_OWN },
    },
  });
}

// ─── Service functions ───────────────────────────────────────────────────────

/**
 * Attach cost profiles to product variants (Cartesian product, idempotent).
 *
 * Cross-org guard: verifies all profileIds and variantIds belong to `orgId`
 * before inserting. Archived profiles are rejected (409). Cross-org IDs are
 * rejected (422).
 *
 * Single purchase source: when the set holds a COGS profile, the variants' quick
 * amount links are deleted first (deleteQuickCostLinksForPurchaseSet).
 *
 * Returns `{ attached }` — the number of new link rows created (skipDuplicates
 * means re-attaching the same pair counts as 0).
 */
export async function attachCostProfiles(
  orgId: string,
  profileIds: string[],
  variantIds: string[],
  actorId: string,
  accessibleStoreIds: string[] | null,
): Promise<{ attached: number; bufferEntriesPromoted: number }> {
  await guardProfiles(orgId, profileIds, accessibleStoreIds, 'REFUSE');
  await guardVariants(orgId, variantIds, accessibleStoreIds);
  const storeId = await assertSameStore(orgId, profileIds, variantIds);

  // Build Cartesian product of (profileId, variantId) pairs
  const data = profileIds.flatMap((profileId) =>
    variantIds.map((productVariantId) => ({
      productVariantId,
      profileId,
      organizationId: orgId,
      attachedBy: actorId,
    })),
  );

  // One transaction under the store cost lock: re-check the profiles, drop the quick
  // amount links a COGS set replaces, create the links, flip any now-calculable buffer
  // entries, then queue a profit recompute for the affected variants' orders
  // (COST_CHANGED). Every link transaction in this file stamps seller-input history
  // (link attach or removal), so each runs through runStoreCostWrite: the store lock
  // first, under SELLER_INPUT_TX_OPTIONS.
  return await runStoreCostWrite(storeId, async (tx) => {
    await assertProfilesStillActive(tx, orgId, profileIds);
    await deleteQuickCostLinksForPurchaseSet(tx, orgId, profileIds, variantIds);
    const result = await tx.productVariantCostProfile.createMany({
      data,
      skipDuplicates: true,
    });
    const bufferEntriesPromoted = await flipBufferForVariants(tx, {
      organizationId: orgId,
      storeId,
      variantIds,
    });
    await enqueueProfitRecomputeForVariants(tx, {
      organizationId: orgId,
      variantIds,
      reason: ProfitRecomputeReason.COST_CHANGED,
    });
    return { attached: result.count, bufferEntriesPromoted };
  });
}

/**
 * Detach cost profiles from product variants.
 *
 * Cross-org guard: verifies all profileIds and variantIds belong to `orgId`
 * before deleting. The deleteMany includes `organizationId` in the WHERE so
 * cross-org rows are never touched even if the guard somehow missed one. Like
 * attach, every profile and variant must share one store (422 otherwise): that
 * store's cost lock is the one the detach takes.
 *
 * Archived profiles may be detached. An archived profile prices no order, so the
 * removal changes no profit. The removal history row and the recompute are
 * written as for any detach.
 *
 * Returns `{ detached }` — the number of link rows removed.
 */
export async function detachCostProfiles(
  orgId: string,
  profileIds: string[],
  variantIds: string[],
  accessibleStoreIds: string[] | null,
): Promise<{ detached: number }> {
  await guardProfiles(orgId, profileIds, accessibleStoreIds, 'ALLOW');
  await guardVariants(orgId, variantIds, accessibleStoreIds);
  const storeId = await assertSameStore(orgId, profileIds, variantIds);

  // One transaction under the store cost lock: remove the links + queue a profit
  // recompute for the detached variants' orders (COST_CHANGED), so a crash cannot
  // drop one without the other.
  const result = await runStoreCostWrite(storeId, async (tx) => {
    const deleted = await tx.productVariantCostProfile.deleteMany({
      where: {
        profileId: { in: profileIds },
        productVariantId: { in: variantIds },
        organizationId: orgId,
      },
    });
    await enqueueProfitRecomputeForVariants(tx, {
      organizationId: orgId,
      variantIds,
      reason: ProfitRecomputeReason.COST_CHANGED,
    });
    return deleted;
  });

  return { detached: result.count };
}

/**
 * Replace cost profiles for a set of variants atomically.
 *
 * For each variant in `variantIds`:
 *   1. Delete its links within `orgId` to a SHARED profile not in `profileIds`.
 *   2. When `profileIds` holds a COGS profile, delete its quick amount link
 *      (single purchase source, deleteQuickCostLinksForPurchaseSet).
 *   3. Insert the links for each profileId in `profileIds` it does not have yet.
 * A link that stays keeps its `attachedAt`, so the cost rule keeps judging it from
 * the instant it was first attached.
 *
 * `profileIds` may be empty — this clears all SHARED profiles for the listed
 * variants. A set without a COGS profile (empty included) never touches the quick
 * amount link.
 *
 * Cross-org guard: verifies all profileIds (if any) and variantIds belong to
 * `orgId` before the transaction begins.
 *
 * Returns `{ variantsAffected, finalProfilesPerVariant }`.
 */
export async function replaceCostProfilesForVariants(
  orgId: string,
  variantIds: string[],
  profileIds: string[],
  actorId: string,
  accessibleStoreIds: string[] | null,
): Promise<{
  variantsAffected: number;
  finalProfilesPerVariant: number;
  bufferEntriesPromoted: number;
}> {
  if (profileIds.length > 0) {
    await guardProfiles(orgId, profileIds, accessibleStoreIds, 'REFUSE');
  }
  await guardVariants(orgId, variantIds, accessibleStoreIds);
  const storeId = await assertSameStore(orgId, profileIds, variantIds);

  const bufferEntriesPromoted = await runStoreCostWrite(storeId, async (tx) => {
    // Under the store cost lock: refuse a profile archived while the replace waited.
    await assertProfilesStillActive(tx, orgId, profileIds);

    // Delete only the SHARED links whose profile leaves the set, within the org. A link
    // that stays keeps its row and its attachedAt (the cost rule judges a link by
    // it); an empty set clears every SHARED link of these variants. The quick amount
    // link (to the variant's own profile) is never in this delete.
    await tx.productVariantCostProfile.deleteMany({
      where: {
        productVariantId: { in: variantIds },
        organizationId: orgId,
        profile: SHARED_COST_PROFILE_WHERE,
        ...(profileIds.length > 0 ? { profileId: { notIn: profileIds } } : {}),
      },
    });

    // Single purchase source: a COGS set replaces the quick amount, before its links
    // are created.
    await deleteQuickCostLinksForPurchaseSet(tx, orgId, profileIds, variantIds);

    // Insert the pairs not linked yet (skipDuplicates leaves the kept links as they
    // are; skipped when clearing all profiles).
    if (profileIds.length > 0) {
      const data = variantIds.flatMap((productVariantId) =>
        profileIds.map((profileId) => ({
          productVariantId,
          profileId,
          organizationId: orgId,
          attachedBy: actorId,
        })),
      );
      await tx.productVariantCostProfile.createMany({ data, skipDuplicates: true });
    }

    // Re-evaluate buffer calculability after the final link state is set. A
    // clear (empty profileIds) only removes links, so it makes no order calculable
    // → flip is a no-op.
    const promoted = await flipBufferForVariants(tx, {
      organizationId: orgId,
      storeId,
      variantIds,
    });
    await enqueueProfitRecomputeForVariants(tx, {
      organizationId: orgId,
      variantIds,
      reason: ProfitRecomputeReason.COST_CHANGED,
    });
    return promoted;
  });

  return {
    variantsAffected: variantIds.length,
    finalProfilesPerVariant: profileIds.length,
    bufferEntriesPromoted,
  };
}

/**
 * List cost profiles attached to a product variant.
 *
 * Verifies the variant belongs to `orgId` AND — for a MEMBER/VIEWER — to a
 * store the caller was granted (non-disclosure: returns
 * `CostProfileVariantOrgMismatchError` if the variant doesn't exist for the org
 * or lives in an ungranted store). `accessibleStoreIds` is `null` for
 * OWNER/ADMIN (every store, no narrowing). Returns non-archived SHARED profiles
 * ordered by `attachedAt` DESC as `profiles`; the variant's own (quick amount)
 * profile is never among them. `quickAmount` is that own profile's amount and VAT,
 * read through the variant's own LINK (a clear deletes the link and keeps the
 * profile), or null when the variant has no own link.
 *
 * `currentCostTry` is the variant's cost aggregate (`fetchCostAggregates`), the same
 * value and format as the products list field of that name; null when the variant
 * has no active link. `defaultQuickVatRate` is the rate a quick-cost set without
 * `vatRate` would apply (`readDefaultQuickVatRates`, the resolver the set itself uses).
 * Both read the variant's own store, from the store-scoped variant read above them.
 */
export async function listCostProfilesForVariant(
  orgId: string,
  variantId: string,
  accessibleStoreIds: string[] | null,
): Promise<{
  profiles: CostProfile[];
  quickAmount: QuickAmount | null;
  currentCostTry: string | null;
  defaultQuickVatRate: number | null;
}> {
  const variant = await prisma.productVariant.findFirst({
    where: {
      id: variantId,
      organizationId: orgId,
      ...(accessibleStoreIds !== null ? { storeId: { in: accessibleStoreIds } } : {}),
    },
    select: { id: true, storeId: true },
  });

  if (variant === null) {
    throw new CostProfileVariantOrgMismatchError('(unknown)', variantId);
  }

  const [links, ownLink, aggregates, defaultVatRates] = await Promise.all([
    prisma.productVariantCostProfile.findMany({
      where: {
        productVariantId: variantId,
        organizationId: orgId,
        profile: { archivedAt: null, ...SHARED_COST_PROFILE_WHERE },
      },
      include: { profile: true },
      orderBy: { attachedAt: 'desc' },
    }),
    prisma.productVariantCostProfile.findFirst({
      where: {
        productVariantId: variantId,
        organizationId: orgId,
        profile: {
          organizationId: orgId,
          archivedAt: null,
          scope: CostProfileScope.LISTING_OWN,
        },
      },
      select: { profile: { select: { amountGross: true, vatRate: true } } },
    }),
    fetchCostAggregates({
      organizationId: orgId,
      storeId: variant.storeId,
      variantIds: [variant.id],
    }),
    readDefaultQuickVatRates(prisma, orgId, variant.storeId, [variant.id]),
  ]);

  return {
    profiles: links.map((link) => link.profile),
    quickAmount:
      ownLink === null
        ? null
        : toQuickAmount(ownLink.profile.amountGross.toString(), ownLink.profile.vatRate.toString()),
    // Keyed by the database's id (`variant.id`), never the path parameter's spelling.
    currentCostTry: aggregates.get(variant.id)?.currentCostTry ?? null,
    defaultQuickVatRate: defaultVatRates.get(variant.id) ?? null,
  };
}
