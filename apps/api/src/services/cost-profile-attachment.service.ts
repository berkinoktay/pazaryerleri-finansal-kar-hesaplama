import { prisma } from '@pazarsync/db';
import type { CostProfile, Prisma } from '@pazarsync/db';
import { CostProfileScope, ProfitRecomputeReason } from '@pazarsync/db/enums';
import { enqueueProfitRecomputeForVariants } from '@pazarsync/profit';
import { PURCHASE_COST_PROFILE_TYPE } from '@pazarsync/utils';

import {
  CostProfileArchivedCannotAttachError,
  CostProfileNotFoundError,
  CostProfileVariantOrgMismatchError,
  NotFoundError,
  ValidationError,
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
 * Refuses a link quantity when `profileIds` holds a profile that is not a purchase cost
 * (COGS) one: only a purchase cost link takes a quantity. Runs after guardProfiles, so it
 * speaks only of profiles the caller may see. A profile's role never changes, so the
 * answer holds for the whole write.
 */
async function assertQuantityAllowed(orgId: string, profileIds: string[]): Promise<void> {
  const extraExpense = await prisma.costProfile.findFirst({
    where: {
      id: { in: profileIds },
      organizationId: orgId,
      type: { not: PURCHASE_COST_PROFILE_TYPE },
    },
    select: { id: true },
  });
  if (extraExpense !== null) {
    throw new ValidationError([{ field: 'quantity', code: 'QUANTITY_ONLY_FOR_PURCHASE_COST' }]);
  }
}

// ─── Link write helpers ──────────────────────────────────────────────────────

/** The link rows a helper deleted, created or updated, and the distinct variants they belong to. */
interface LinkWriteResult {
  count: number;
  variantIds: string[];
}

/** The quantity of a new link whose request names none: the profile's amount, once. */
const DEFAULT_LINK_QUANTITY = 1;

/** One (profile, variant) link an attach or a replace asks for. */
interface LinkPair {
  readonly profileId: string;
  readonly productVariantId: string;
}

// Postgres returns uuids in lowercase while a request may spell them in uppercase, so
// links are compared and variants reported in the database's spelling.
function linkKey(profileId: string, productVariantId: string): string {
  return `${profileId.toLowerCase()}:${productVariantId.toLowerCase()}`;
}

/**
 * Deletes the cost links matching `where` within `orgId` and returns the number of rows
 * deleted and the distinct variants that lost a link. Prisma has no delete that returns
 * rows, so the links are read first and then deleted by id; both run in the caller's
 * transaction, under its store cost lock. trg_log_cost_link_removal still writes one
 * cost_link_removals row per deleted link.
 */
export async function deleteLinks(
  tx: Prisma.TransactionClient,
  orgId: string,
  where: Prisma.ProductVariantCostProfileWhereInput,
): Promise<LinkWriteResult> {
  const links = await tx.productVariantCostProfile.findMany({
    where: { ...where, organizationId: orgId },
    select: { id: true, productVariantId: true },
  });
  if (links.length === 0) return { count: 0, variantIds: [] };

  const deleted = await tx.productVariantCostProfile.deleteMany({
    where: { id: { in: links.map((link) => link.id) }, organizationId: orgId },
  });
  return {
    count: deleted.count,
    variantIds: [...new Set(links.map((link) => link.productVariantId))],
  };
}

/**
 * Creates the links among `pairs` that do not exist yet, within `orgId`, each with
 * `quantity`, and returns the number of rows created and the distinct variants that got a
 * new link. The existing links are read first, in the caller's transaction under its store
 * cost lock, so a pair that is already linked is neither written nor counted, and its row
 * keeps its `attachedAt` and its own quantity. `skipDuplicates` stays as a backstop.
 */
async function insertMissingLinks(
  tx: Prisma.TransactionClient,
  orgId: string,
  pairs: readonly LinkPair[],
  actorId: string,
  quantity: number,
): Promise<LinkWriteResult> {
  const existing = await tx.productVariantCostProfile.findMany({
    where: {
      organizationId: orgId,
      profileId: { in: [...new Set(pairs.map((pair) => pair.profileId))] },
      productVariantId: { in: [...new Set(pairs.map((pair) => pair.productVariantId))] },
    },
    select: { profileId: true, productVariantId: true },
  });
  const linked = new Set(existing.map((link) => linkKey(link.profileId, link.productVariantId)));
  const missing = pairs.filter(
    (pair) => !linked.has(linkKey(pair.profileId, pair.productVariantId)),
  );
  if (missing.length === 0) return { count: 0, variantIds: [] };

  const created = await tx.productVariantCostProfile.createMany({
    data: missing.map((pair) => ({
      productVariantId: pair.productVariantId,
      profileId: pair.profileId,
      organizationId: orgId,
      attachedBy: actorId,
      quantity,
    })),
    skipDuplicates: true,
  });
  return {
    count: created.count,
    variantIds: [...new Set(missing.map((pair) => pair.productVariantId.toLowerCase()))],
  };
}

/**
 * Sets `quantity` on the existing links of `profileIds` x `variantIds` within `orgId` whose
 * quantity differs, and returns the number of rows changed and the distinct variants they
 * belong to. Like deleteLinks, it reads the links first and then writes them by id, in the
 * caller's transaction under its store cost lock. trg_log_cost_link_quantity_change closes
 * the old quantity's period into cost_link_removals and moves `attachedAt`.
 */
async function updateLinkQuantities(
  tx: Prisma.TransactionClient,
  orgId: string,
  profileIds: string[],
  variantIds: string[],
  quantity: number,
): Promise<LinkWriteResult> {
  const links = await tx.productVariantCostProfile.findMany({
    where: {
      organizationId: orgId,
      profileId: { in: profileIds },
      productVariantId: { in: variantIds },
      quantity: { not: quantity },
    },
    select: { id: true, productVariantId: true },
  });
  if (links.length === 0) return { count: 0, variantIds: [] };

  const updated = await tx.productVariantCostProfile.updateMany({
    where: { id: { in: links.map((link) => link.id) }, organizationId: orgId },
    data: { quantity },
  });
  return {
    count: updated.count,
    variantIds: [...new Set(links.map((link) => link.productVariantId))],
  };
}

/**
 * Single purchase source (plan D10, spec 5.4): a variant's purchase cost comes either
 * from its quick amount or from purchase cost (COGS) profiles, never both. When
 * `profileIds` holds a purchase cost (COGS) profile, this deletes the quick amount links
 * of `variantIds` (their links to a LISTING_OWN profile), without confirmation. Runs
 * under the store cost lock, before the purchase cost (COGS) links are created: the
 * purchase-source trigger refuses a SHARED COGS link next to an own link.
 * trg_log_cost_link_removal writes one cost_link_removals row per deleted link; the own
 * profile and its versions stay, so a later quick set reuses them. A set without a
 * purchase cost (COGS) profile never touches the quick amount.
 *
 * Returns the distinct variants whose quick amount link was deleted; empty when the set
 * holds no purchase cost (COGS) profile or no listed variant had a quick amount.
 */
async function deleteQuickCostLinksForPurchaseSet(
  tx: Prisma.TransactionClient,
  orgId: string,
  profileIds: string[],
  variantIds: string[],
): Promise<string[]> {
  if (profileIds.length === 0) return [];
  // The update request has no type field, so a role never changes and this read cannot
  // go stale within the transaction.
  const purchaseProfile = await tx.costProfile.findFirst({
    where: { id: { in: profileIds }, organizationId: orgId, type: PURCHASE_COST_PROFILE_TYPE },
    select: { id: true },
  });
  if (purchaseProfile === null) return [];
  const removed = await deleteLinks(tx, orgId, {
    productVariantId: { in: variantIds },
    profile: { organizationId: orgId, scope: CostProfileScope.LISTING_OWN },
  });
  return removed.variantIds;
}

// ─── Service functions ───────────────────────────────────────────────────────

/**
 * Attach cost profiles to product variants (Cartesian product, idempotent), optionally
 * with a link quantity.
 *
 * Cross-org guard: verifies all profileIds and variantIds belong to `orgId`
 * before inserting. Archived profiles are rejected (409). Cross-org IDs are
 * rejected (422).
 *
 * Single purchase source: when the set holds a purchase cost (COGS) profile, the
 * variants' quick amount links are deleted first (deleteQuickCostLinksForPurchaseSet).
 *
 * `quantity` is how many of the profile's unit each listed variant contains. Omitted, a
 * new link gets 1 and a linked pair keeps its quantity; sent (1 included), a new link gets
 * it and a linked pair is changed to it. A quantity on a set that holds an extra expense
 * profile is refused (422 QUANTITY_ONLY_FOR_PURCHASE_COST) before anything is written.
 *
 * Returns `{ attached, updated, changedVariantCount, bufferEntriesPromoted }`. `attached`
 * is the number of new link rows created (re-attaching a linked pair counts as 0) and
 * `updated` the number of existing links whose quantity changed. `changedVariantCount` is
 * the number of listed variants whose cost links changed: a new link, a changed quantity,
 * or a quick amount link deleted by a purchase cost (COGS) set; 0 when nothing changed.
 * All three are counted inside the write's transaction. The buffer flip and the recompute
 * still run for every listed variant.
 */
export async function attachCostProfiles(
  orgId: string,
  profileIds: string[],
  variantIds: string[],
  actorId: string,
  accessibleStoreIds: string[] | null,
  quantity?: number,
): Promise<{
  attached: number;
  updated: number;
  changedVariantCount: number;
  bufferEntriesPromoted: number;
}> {
  await guardProfiles(orgId, profileIds, accessibleStoreIds, 'REFUSE');
  await guardVariants(orgId, variantIds, accessibleStoreIds);
  const storeId = await assertSameStore(orgId, profileIds, variantIds);
  if (quantity !== undefined) await assertQuantityAllowed(orgId, profileIds);

  // Build Cartesian product of (profileId, variantId) pairs
  const pairs: LinkPair[] = profileIds.flatMap((profileId) =>
    variantIds.map((productVariantId) => ({ profileId, productVariantId })),
  );

  // One transaction under the store cost lock: re-check the profiles, drop the quick
  // amount links a purchase cost (COGS) set replaces, create the missing links, set the
  // quantity on the links that were already there (only when one was sent), flip any
  // now-calculable buffer entries, then queue a profit recompute for the affected
  // variants' orders (COST_CHANGED). Every link transaction in this file stamps
  // seller-input history (link attach, removal or quantity change), so each runs through
  // runStoreCostWrite: the store lock first, under SELLER_INPUT_TX_OPTIONS. The callback
  // may run twice, so every count is built inside it.
  return await runStoreCostWrite(storeId, async (tx) => {
    await assertProfilesStillActive(tx, orgId, profileIds);
    // The quick amount links go before the purchase cost (COGS) links are created: the
    // purchase-source trigger refuses a SHARED COGS link next to an own link.
    const quickRemoved = await deleteQuickCostLinksForPurchaseSet(
      tx,
      orgId,
      profileIds,
      variantIds,
    );
    const inserted = await insertMissingLinks(
      tx,
      orgId,
      pairs,
      actorId,
      quantity ?? DEFAULT_LINK_QUANTITY,
    );
    // The links created above already hold the quantity, so only older links match.
    const updated: LinkWriteResult =
      quantity === undefined
        ? { count: 0, variantIds: [] }
        : await updateLinkQuantities(tx, orgId, profileIds, variantIds, quantity);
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
    const changed = new Set([...quickRemoved, ...inserted.variantIds, ...updated.variantIds]);
    return {
      attached: inserted.count,
      updated: updated.count,
      changedVariantCount: changed.size,
      bufferEntriesPromoted,
    };
  });
}

/**
 * Set the quantity of one existing link between a product variant and a purchase cost
 * (COGS) profile: how many of the profile's unit the variant contains.
 *
 * Update only, unlike an attach: it never creates a link and never deletes a quick amount,
 * so an edit sent from a stale window cannot bring back a link that was removed meanwhile.
 * It throws one and the same `NotFoundError` (404) for a variant or a profile that does not
 * exist, belongs to another org or sits in an ungranted store, for a pair that is not
 * linked, and for a link to an archived, an extra expense or an own (quick amount) profile.
 * `accessibleStoreIds` is `null` for OWNER/ADMIN or the caller's granted store-id list.
 *
 * Returns `{ quantity, changed }`. `changed` is false when the link already has `quantity`:
 * nothing is written and nothing is queued. Otherwise trg_log_cost_link_quantity_change
 * closes the old quantity's period, and the variant's open orders are queued for a profit
 * recompute. A quantity never decides whether a variant is costed, so no buffer entry can
 * become calculable here.
 */
export async function setCostLinkQuantity(
  orgId: string,
  variantId: string,
  profileId: string,
  quantity: number,
  accessibleStoreIds: string[] | null,
): Promise<{ quantity: number; changed: boolean }> {
  // The store id is immutable, so it is safe to resolve before the transaction.
  const variant = await prisma.productVariant.findFirst({
    where: {
      id: variantId,
      organizationId: orgId,
      ...(accessibleStoreIds !== null ? { storeId: { in: accessibleStoreIds } } : {}),
    },
    select: { id: true, storeId: true },
  });
  if (variant === null) throw costLinkNotFound();

  return runStoreCostWrite(variant.storeId, async (tx) => {
    const link = await tx.productVariantCostProfile.findFirst({
      where: {
        organizationId: orgId,
        productVariantId: variant.id,
        profileId,
        profile: {
          organizationId: orgId,
          archivedAt: null,
          type: PURCHASE_COST_PROFILE_TYPE,
          ...SHARED_COST_PROFILE_WHERE,
        },
      },
      select: { id: true, quantity: true },
    });
    if (link === null) throw costLinkNotFound();
    if (link.quantity === quantity) return { quantity, changed: false };

    const updated = await tx.productVariantCostProfile.updateMany({
      where: { id: link.id, organizationId: orgId, quantity: { not: quantity } },
      data: { quantity },
    });
    // Every link writer holds the store cost lock, so only a cascaded delete (the variant
    // is gone) can take the row away between the read and the update.
    if (updated.count === 0) throw costLinkNotFound();

    await enqueueProfitRecomputeForVariants(tx, {
      organizationId: orgId,
      variantIds: [variant.id],
      reason: ProfitRecomputeReason.COST_CHANGED,
    });
    return { quantity, changed: true };
  });
}

/** The one refusal of setCostLinkQuantity: it names no id and does not say what is missing. */
function costLinkNotFound(): NotFoundError {
  return new NotFoundError('Cost profile link');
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
 * Returns `{ detached, changedVariantCount }`: the number of link rows removed and the
 * number of listed variants that lost at least one link (0 when none of the links
 * existed), both counted inside the write's transaction. The recompute still runs for
 * every listed variant.
 */
export async function detachCostProfiles(
  orgId: string,
  profileIds: string[],
  variantIds: string[],
  accessibleStoreIds: string[] | null,
): Promise<{ detached: number; changedVariantCount: number }> {
  await guardProfiles(orgId, profileIds, accessibleStoreIds, 'ALLOW');
  await guardVariants(orgId, variantIds, accessibleStoreIds);
  const storeId = await assertSameStore(orgId, profileIds, variantIds);

  // One transaction under the store cost lock: remove the links + queue a profit
  // recompute for the detached variants' orders (COST_CHANGED), so a crash cannot
  // drop one without the other.
  const removed = await runStoreCostWrite(storeId, async (tx) => {
    const deleted = await deleteLinks(tx, orgId, {
      profileId: { in: profileIds },
      productVariantId: { in: variantIds },
    });
    await enqueueProfitRecomputeForVariants(tx, {
      organizationId: orgId,
      variantIds,
      reason: ProfitRecomputeReason.COST_CHANGED,
    });
    return deleted;
  });

  return { detached: removed.count, changedVariantCount: removed.variantIds.length };
}

/**
 * Replace cost profiles for a set of variants atomically.
 *
 * For each variant in `variantIds`:
 *   1. Delete its links within `orgId` to a SHARED profile not in `profileIds`.
 *   2. When `profileIds` holds a purchase cost (COGS) profile, delete its quick amount link
 *      (single purchase source, deleteQuickCostLinksForPurchaseSet).
 *   3. Insert the links for each profileId in `profileIds` it does not have yet.
 * A link that stays keeps its `attachedAt` and its quantity, so the cost rule keeps judging
 * it from the instant it was first attached or last changed. A new link gets quantity 1.
 *
 * `profileIds` may be empty — this clears all SHARED profiles for the listed
 * variants. A set without a purchase cost (COGS) profile (empty included) never touches
 * the quick amount link.
 *
 * Cross-org guard: verifies all profileIds (if any) and variantIds belong to
 * `orgId` before the transaction begins.
 *
 * Returns `{ variantsAffected, changedVariantCount, finalProfilesPerVariant,
 * bufferEntriesPromoted }`. `changedVariantCount` is the number of listed variants whose
 * cost links differ after the call (a shared link deleted or created, a quick amount link
 * deleted), counted inside the write's transaction; a replace with the set a variant
 * already has does not count it. Dropping a link to an archived profile counts as a
 * change. `variantsAffected` equals `changedVariantCount`. The buffer flip and the
 * recompute still run for every listed variant.
 */
export async function replaceCostProfilesForVariants(
  orgId: string,
  variantIds: string[],
  profileIds: string[],
  actorId: string,
  accessibleStoreIds: string[] | null,
): Promise<{
  variantsAffected: number;
  changedVariantCount: number;
  finalProfilesPerVariant: number;
  bufferEntriesPromoted: number;
}> {
  if (profileIds.length > 0) {
    await guardProfiles(orgId, profileIds, accessibleStoreIds, 'REFUSE');
  }
  await guardVariants(orgId, variantIds, accessibleStoreIds);
  const storeId = await assertSameStore(orgId, profileIds, variantIds);

  const pairs: LinkPair[] = variantIds.flatMap((productVariantId) =>
    profileIds.map((profileId) => ({ profileId, productVariantId })),
  );

  // The callback may run twice (runStoreCostWrite), so every count is built inside it.
  const { promoted, changedVariantCount } = await runStoreCostWrite(storeId, async (tx) => {
    // Under the store cost lock: refuse a profile archived while the replace waited.
    await assertProfilesStillActive(tx, orgId, profileIds);

    // Delete only the SHARED links whose profile leaves the set, within the org. A link
    // that stays keeps its row, its quantity and its attachedAt (the cost rule judges a
    // link by it); an empty set clears every SHARED link of these variants. The quick amount
    // link (to the variant's own profile) is never in this delete.
    const sharedRemoved = await deleteLinks(tx, orgId, {
      productVariantId: { in: variantIds },
      profile: SHARED_COST_PROFILE_WHERE,
      ...(profileIds.length > 0 ? { profileId: { notIn: profileIds } } : {}),
    });

    // Single purchase source: a purchase cost (COGS) set replaces the quick amount, before
    // its links are created.
    const quickRemoved = await deleteQuickCostLinksForPurchaseSet(
      tx,
      orgId,
      profileIds,
      variantIds,
    );

    // Insert the pairs not linked yet (a kept link stays as it is; skipped when
    // clearing all profiles).
    const insertedVariantIds =
      profileIds.length > 0
        ? (await insertMissingLinks(tx, orgId, pairs, actorId, DEFAULT_LINK_QUANTITY)).variantIds
        : [];

    // Re-evaluate buffer calculability after the final link state is set. A
    // clear (empty profileIds) only removes links, so it makes no order calculable
    // → flip is a no-op.
    const promotedEntries = await flipBufferForVariants(tx, {
      organizationId: orgId,
      storeId,
      variantIds,
    });
    await enqueueProfitRecomputeForVariants(tx, {
      organizationId: orgId,
      variantIds,
      reason: ProfitRecomputeReason.COST_CHANGED,
    });
    const changed = new Set([...sharedRemoved.variantIds, ...quickRemoved, ...insertedVariantIds]);
    return { promoted: promotedEntries, changedVariantCount: changed.size };
  });

  return {
    variantsAffected: changedVariantCount,
    changedVariantCount,
    finalProfilesPerVariant: profileIds.length,
    bufferEntriesPromoted: promoted,
  };
}

/**
 * List cost profiles attached to a product variant.
 *
 * Verifies the variant belongs to `orgId` AND — for a MEMBER/VIEWER — to a
 * store the caller was granted (non-disclosure: returns
 * `CostProfileVariantOrgMismatchError` if the variant doesn't exist for the org
 * or lives in an ungranted store). `accessibleStoreIds` is `null` for
 * OWNER/ADMIN (every store, no narrowing). Returns non-archived SHARED profiles as
 * `profiles`, each with its link's quantity, ordered by name, then id: a quantity edit
 * moves the link's `attachedAt`, so an order by it would move the row being edited. The
 * variant's own (quick amount) profile is never among them. `quickAmount` is that own
 * profile's amount and VAT, read through the variant's own LINK (a clear deletes the
 * link and keeps the profile), or null when the variant has no own link.
 *
 * `currentCostTry` (per unit sold) and `perOrderCostTry` (the expenses charged once per
 * order) are the variant's cost aggregate (`fetchCostAggregates`), the same values and
 * format as the products list fields of those names; each is null when the variant has no
 * active link of its basis. `defaultQuickVatRate` is the rate a quick-cost set without
 * `vatRate` would apply (`readDefaultQuickVatRates`, the resolver the set itself uses).
 * All three read the variant's own store, from the store-scoped variant read above them.
 */
export async function listCostProfilesForVariant(
  orgId: string,
  variantId: string,
  accessibleStoreIds: string[] | null,
): Promise<{
  profiles: (CostProfile & { linkQuantity: number })[];
  quickAmount: QuickAmount | null;
  currentCostTry: string | null;
  perOrderCostTry: string | null;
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
      orderBy: [{ profile: { name: 'asc' } }, { profileId: 'asc' }],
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

  // Keyed by the database's id (`variant.id`), never the path parameter's spelling.
  const aggregate = aggregates.get(variant.id);

  return {
    profiles: links.map((link) => ({ ...link.profile, linkQuantity: link.quantity })),
    quickAmount:
      ownLink === null
        ? null
        : toQuickAmount(ownLink.profile.amountGross.toString(), ownLink.profile.vatRate.toString()),
    currentCostTry: aggregate?.currentCostTry ?? null,
    perOrderCostTry: aggregate?.perOrderCostTry ?? null,
    defaultQuickVatRate: defaultVatRates.get(variant.id) ?? null,
  };
}
