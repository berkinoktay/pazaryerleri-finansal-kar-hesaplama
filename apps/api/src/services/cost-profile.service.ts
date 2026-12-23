import { Decimal } from 'decimal.js';

import { LISTED_VARIANT_WHERE } from '@pazarsync/catalog-sync';
import { prisma } from '@pazarsync/db';
import type { CostProfile, CostProfileVersion, Prisma } from '@pazarsync/db';
import { CostProfileScope, ProfitRecomputeReason } from '@pazarsync/db/enums';
import { enqueueProfitRecomputeForVariants } from '@pazarsync/profit';
import { foldSearchText, SELLER_INPUT_TX_OPTIONS } from '@pazarsync/utils';

import {
  CostProfileNameTakenError,
  CostProfileNotArchivedError,
  CostProfileNotFoundError,
} from '../lib/errors';
import { foldedLikePattern, SEARCH_FOLD_FROM, SEARCH_FOLD_TO } from '../lib/search-like';
import { SHARED_COST_PROFILE_WHERE } from '../lib/shared-cost-profile';
import { runStoreCostWrite } from '../lib/store-cost-write';
import type {
  CreateCostProfileInput,
  UpdateCostProfileInput,
  VersionChangerKind,
} from '../validators/cost-profile.validator';
import { deleteLinks } from './cost-profile-attachment.service';
import { flipBufferForVariants } from './live-performance-buffer-flip.service';

// ─── DTO types ───────────────────────────────────────────────────────────────

export type { CostProfile, CostProfileVersion };

/**
 * What a restore does with the links an archived profile still has. The request
 * validator builds its enum from this tuple.
 */
export const RESTORE_LINKS_MODES = ['KEEP', 'REMOVE'] as const;

export type RestoreLinksMode = (typeof RESTORE_LINKS_MODES)[number];

/** A restored profile and the number of variants whose links the restore touched. */
export interface RestoreCostProfileResult {
  profile: CostProfile;
  /**
   * KEEP: the variants whose links were restored (priced again from today on).
   * REMOVE: the distinct variants that lost a link. Counted inside the write's transaction.
   */
  changedVariantCount: number;
}

export interface AttachedVariantDTO {
  linkId: string;
  productVariantId: string;
  barcode: string;
  stockCode: string;
  productId: string;
  productTitle: string;
  productImageUrl: string | null;
  attachedAt: Date;
  attachedBy: string | null;
}

/** A profile of the list with the number of listed variants it is attached to. */
export interface CostProfileListItem extends CostProfile {
  attachedVariantCount: number;
}

export interface ListCostProfilesFilters {
  type?: CostProfile['type'];
  archived?: boolean;
  q?: string;
  cursor?: string;
  limit?: number;
}

export interface PaginationOpts {
  cursor?: string;
  limit?: number;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Encode / decode opaque cursors. The cursor is the profile's id
 * (UUID), base64-encoded so callers treat it as opaque.
 */
function encodeCursor(id: string): string {
  return Buffer.from(id).toString('base64url');
}

function decodeCursor(cursor: string): string {
  return Buffer.from(cursor, 'base64url').toString('utf-8');
}

/**
 * The ids of the store's SHARED profiles whose name contains the search term, both
 * sides folded the same way (Turkish letters, letter case), so `ip` finds `İp` and
 * `ışık` finds `IŞIK`. The term's `%`, `_` and `\` match only themselves.
 */
async function foldedNameMatches(
  orgId: string,
  storeId: string,
  q: string,
): Promise<{ exactIds: string[]; partialIds: string[] }> {
  // No ESCAPE clause: backslash is the default LIKE escape character, which
  // foldedLikePattern relies on. Written inside this template literal, `ESCAPE '\'`
  // would be cooked to `ESCAPE ''`, which turns escaping off and leaves `%` and `_`
  // in the term as wildcards.
  const rows = await prisma.$queryRaw<{ id: string; exact: boolean }[]>`
    SELECT id, folded_name = ${foldSearchText(q)} AS exact
    FROM cost_profiles
    CROSS JOIN LATERAL (
      SELECT lower(translate(normalize(name, NFC), ${SEARCH_FOLD_FROM}, ${SEARCH_FOLD_TO})) AS folded_name
    ) AS folded
    WHERE organization_id = ${orgId}::uuid
      AND store_id = ${storeId}::uuid
      AND scope = ${CostProfileScope.SHARED}::"CostProfileScope"
      AND name IS NOT NULL
      AND folded_name LIKE ${foldedLikePattern(q)}
  `;
  return {
    exactIds: rows.filter((row) => row.exact).map((row) => row.id),
    partialIds: rows.filter((row) => !row.exact).map((row) => row.id),
  };
}

/**
 * How many variants of the default listing scope (not delisted, not ARCHIVED) each
 * profile is attached to. The products list filtered by a profile applies the same
 * scope, so the count and that list agree. A profile without such a variant has no entry.
 */
async function countListedVariants(
  orgId: string,
  profileIds: string[],
): Promise<Map<string, number>> {
  const groups = await prisma.productVariantCostProfile.groupBy({
    by: ['profileId'],
    where: {
      profileId: { in: profileIds },
      organizationId: orgId,
      productVariant: LISTED_VARIANT_WHERE,
    },
    _count: { _all: true },
  });
  return new Map(groups.map((group) => [group.profileId, group._count._all]));
}

/**
 * DB row → public wire shape. Explicit field allow-list so internal
 * Prisma relations never leak to the API layer.
 */
function toWireProfile(row: CostProfile): CostProfile {
  return {
    id: row.id,
    organizationId: row.organizationId,
    storeId: row.storeId,
    name: row.name,
    type: row.type,
    scope: row.scope,
    ownerVariantId: row.ownerVariantId,
    amountGross: row.amountGross,
    vatRate: row.vatRate,
    note: row.note,
    archivedAt: row.archivedAt,
    createdBy: row.createdBy,
    updatedBy: row.updatedBy,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * Intercept Prisma P2002 on the (store_id, name) unique constraint and
 * translate to the domain-specific error. Re-throws everything else.
 */
function handlePrismaError(err: unknown, context: { name?: string }): never {
  if (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code: unknown }).code === 'P2002'
  ) {
    throw new CostProfileNameTakenError(context.name ?? 'unknown');
  }
  throw err;
}

/**
 * Compute which top-level profile fields changed between two states.
 * Returns an array of camelCase field names for the changedFields column.
 */
function diffFields(before: CostProfile, after: Partial<CostProfile>): string[] {
  // No type: no writer can change a profile's role after creation.
  const TRACKED = ['name', 'amountGross', 'vatRate', 'note', 'archivedAt'] as const;

  const changed: string[] = [];
  for (const field of TRACKED) {
    const bv = before[field];
    const av = after[field];
    if (av === undefined) continue;
    // Decimal comparison via string to avoid floating-point drift
    if (bv instanceof Decimal || av instanceof Decimal) {
      const bs = bv instanceof Decimal ? bv.toString() : String(bv ?? '');
      const as_ = av instanceof Decimal ? av.toString() : String(av ?? '');
      if (bs !== as_) changed.push(field);
    } else {
      // Date / string / number / null comparison
      const bStr = bv instanceof Date ? bv.toISOString() : String(bv ?? '');
      const aStr = av instanceof Date ? av.toISOString() : String(av ?? '');
      if (bStr !== aStr) changed.push(field);
    }
  }
  return changed;
}

/**
 * The store of a profile in the organization, read before the write's transaction so
 * the write can take that store's cost lock first. `store_id` never changes, so the
 * read cannot go stale; the write still re-reads the row `FOR UPDATE` under the lock.
 *
 * Throws `CostProfileNotFoundError` when the profile is not a SHARED profile of the
 * organization: an own (quick amount) profile id is refused before any store lock.
 */
async function resolveProfileStoreId(orgId: string, profileId: string): Promise<string> {
  const row = await prisma.costProfile.findFirst({
    where: { id: profileId, organizationId: orgId, ...SHARED_COST_PROFILE_WHERE },
    select: { storeId: true },
  });
  if (row === null) {
    throw new CostProfileNotFoundError(profileId);
  }
  return row.storeId;
}

/** The ids of the variants this profile is attached to, within the organization. */
async function loadProfileVariantIds(
  tx: Prisma.TransactionClient,
  orgId: string,
  profileId: string,
): Promise<string[]> {
  const links = await tx.productVariantCostProfile.findMany({
    where: { profileId, organizationId: orgId },
    select: { productVariantId: true },
  });
  return links.map((link) => link.productVariantId);
}

/**
 * Enqueue a profit recompute (COST_CHANGED) for every non-final order (seller inputs
 * not yet made final by the day-close pass) carrying one of these variants. Runs
 * inside the mutation's own transaction. An empty id list enqueues nothing (it
 * short-circuits without a query).
 */
async function enqueueVariantsRecompute(
  tx: Prisma.TransactionClient,
  orgId: string,
  variantIds: string[],
): Promise<void> {
  await enqueueProfitRecomputeForVariants(tx, {
    organizationId: orgId,
    variantIds,
    reason: ProfitRecomputeReason.COST_CHANGED,
  });
}

/**
 * Enqueue a profit recompute for every non-final order carrying a variant this
 * profile is attached to. Every change (any PATCH that changes a field, a name-only
 * one included, since each appends a version; archive; restore) re-pins those orders'
 * cost list at their day end, so they must be recomputed. Runs inside the mutation's
 * own transaction. A profile with no attached variants enqueues nothing.
 */
async function enqueueProfileVariants(
  tx: Prisma.TransactionClient,
  orgId: string,
  profileId: string,
): Promise<void> {
  const variantIds = await loadProfileVariantIds(tx, orgId, profileId);
  await enqueueVariantsRecompute(tx, orgId, variantIds);
}

/**
 * The link half of a restore, inside its transaction and under its store cost lock.
 * Returns the number of variants whose links it touched.
 *
 * KEEP: the surviving links stay, so the profile's cost is in force again for them.
 * The buffer is flipped BEFORE the recompute is enqueued, the same order the attach
 * and replace services use, so a restore takes the buffer rows and then the recompute
 * queue rows in the same order as a concurrent attach or replace.
 *
 * REMOVE: every link of the profile is deleted (filtered by profile and organization;
 * the caller's lock proved the profile is in the organization and the store). From
 * the archive until this transaction the profile is in force at no day end, and the
 * day ends before the archive keep its cost because trg_log_cost_link_removal writes
 * one cost_link_removals row per deleted link and the day-end read rebuilds the links
 * from those rows. So deleting the links changes no order's profit on any day, and
 * nothing is flipped; the removal log is what makes that true, so this delete must
 * never bypass the trigger. The removed variants are still queued, as a detach queues
 * its variants: the recompute only re-pins their orders and cannot change profit.
 */
async function applyRestoreLinks(
  tx: Prisma.TransactionClient,
  orgId: string,
  profileId: string,
  storeId: string,
  links: RestoreLinksMode,
): Promise<number> {
  switch (links) {
    case 'KEEP': {
      const variantIds = await loadProfileVariantIds(tx, orgId, profileId);
      await flipBufferForVariants(tx, { organizationId: orgId, storeId, variantIds });
      await enqueueVariantsRecompute(tx, orgId, variantIds);
      return variantIds.length;
    }
    case 'REMOVE': {
      const removed = await deleteLinks(tx, orgId, { profileId });
      await enqueueVariantsRecompute(tx, orgId, removed.variantIds);
      return removed.variantIds.length;
    }
    default: {
      const _exhaustive: never = links;
      throw new Error(`Unhandled restore links mode: ${String(_exhaustive)}`);
    }
  }
}

// ─── Service functions ───────────────────────────────────────────────────────

/**
 * List cost profiles for an organization with optional filters and cursor
 * pagination. Returns active (non-archived) profiles by default when the
 * `archived` filter is omitted. Lists SHARED profiles only: an own (quick amount)
 * profile never appears, whatever the filters.
 *
 * With a search, profiles whose whole name is the term open the first page: a name
 * contained in many newer names could otherwise not be reached by typing it in full.
 *
 * Every item carries `attachedVariantCount`, counted for the returned page only.
 */
export async function listCostProfiles(
  orgId: string,
  storeId: string,
  filters: ListCostProfilesFilters,
): Promise<{ items: CostProfileListItem[]; nextCursor: string | null }> {
  const limit = filters.limit ?? 25;

  // Decode cursor: the id of the last item on the previous page
  const cursorId = filters.cursor !== undefined ? decodeCursor(filters.cursor) : undefined;

  const matches =
    filters.q !== undefined ? await foldedNameMatches(orgId, storeId, filters.q) : undefined;
  if (matches?.exactIds.length === 0 && matches.partialIds.length === 0) {
    return { items: [], nextCursor: null };
  }

  const where: Prisma.CostProfileWhereInput = {
    organizationId: orgId,
    // Cost profiles are store-scoped: list only the active store's profiles.
    storeId,
    ...SHARED_COST_PROFILE_WHERE,
    ...(filters.type !== undefined ? { type: filters.type } : {}),
    // archived filter: undefined → only active (archivedAt IS NULL)
    ...(filters.archived === true
      ? { archivedAt: { not: null } }
      : filters.archived === false
        ? { archivedAt: null }
        : { archivedAt: null }),
  };
  const orderBy: Prisma.CostProfileOrderByWithRelationInput[] = [
    { createdAt: 'desc' },
    { id: 'asc' },
  ];

  const exactRows =
    cursorId === undefined && matches !== undefined && matches.exactIds.length > 0
      ? await prisma.costProfile.findMany({
          where: { ...where, id: { in: matches.exactIds } },
          orderBy,
        })
      : [];
  // At least one row of the ordered list, so the cursor always has a row to stand on.
  const orderedLimit = Math.max(1, limit - exactRows.length);

  const rows = await prisma.costProfile.findMany({
    where: { ...where, ...(matches !== undefined ? { id: { in: matches.partialIds } } : {}) },
    orderBy,
    take: orderedLimit + 1, // fetch one extra to determine if there's a next page
    ...(cursorId !== undefined
      ? {
          cursor: { id: cursorId },
          skip: 1,
        }
      : {}),
  });

  const hasMore = rows.length > orderedLimit;
  const items = hasMore ? rows.slice(0, orderedLimit) : rows;
  const lastItem = items[items.length - 1];
  const nextCursor = hasMore && lastItem !== undefined ? encodeCursor(lastItem.id) : null;

  const pageRows = [...exactRows, ...items];
  const variantCounts = await countListedVariants(
    orgId,
    pageRows.map((row) => row.id),
  );

  return {
    items: pageRows.map((row) => ({
      ...toWireProfile(row),
      attachedVariantCount: variantCounts.get(row.id) ?? 0,
    })),
    nextCursor,
  };
}

/**
 * Get a single cost profile by id. Returns the profile if it is a SHARED profile of
 * the given organization; throws `CostProfileNotFoundError` otherwise (non-disclosure:
 * an own profile id is answered like a missing one).
 */
export async function getCostProfile(orgId: string, profileId: string): Promise<CostProfile> {
  const row = await prisma.costProfile.findFirst({
    where: { id: profileId, organizationId: orgId, ...SHARED_COST_PROFILE_WHERE },
  });
  if (row === null) {
    throw new CostProfileNotFoundError(profileId);
  }
  return toWireProfile(row);
}

/**
 * Create a new cost profile and seed its first version (version=1,
 * changedFields=[]) in a single transaction.
 */
export async function createCostProfile(
  orgId: string,
  input: CreateCostProfileInput,
  actorId: string,
): Promise<CostProfile> {
  try {
    // Every transaction in this file stamps seller-input history (a cost version), so
    // each runs with SELLER_INPUT_TX_OPTIONS: its short timeout keeps a write stamped
    // before a business-day end from committing after that day is settled (D6).
    const profile = await prisma.$transaction(async (tx) => {
      const amountGross = new Decimal(input.amountGross);
      const vatRate = input.vatRate ?? 0;

      const row = await tx.costProfile.create({
        data: {
          organizationId: orgId,
          storeId: input.storeId,
          name: input.name,
          type: input.type,
          amountGross,
          vatRate,
          note: input.note ?? null,
          createdBy: actorId,
          updatedBy: actorId,
        },
      });

      await tx.costProfileVersion.create({
        data: {
          profileId: row.id,
          organizationId: orgId,
          version: 1,
          name: row.name,
          type: row.type,
          amountGross: row.amountGross,
          vatRate: row.vatRate,
          note: row.note,
          archivedAt: null,
          changedFields: [],
          changedBy: actorId,
        },
      });

      return row;
    }, SELLER_INPUT_TX_OPTIONS);

    return toWireProfile(profile);
  } catch (err) {
    handlePrismaError(err, { name: input.name });
  }
}

/**
 * Update an existing cost profile. Runs under the store cost lock of the profile's
 * store (runStoreCostWrite), and uses SELECT ... FOR UPDATE inside the
 * transaction to prevent (profileId, version) collisions under concurrent
 * PATCH requests (spec §8.4). Computes changedFields diff between the
 * current row and the patch, then appends a new version row. A patch that
 * changes no field returns the profile unchanged.
 */
export async function updateCostProfile(
  orgId: string,
  profileId: string,
  patch: UpdateCostProfileInput,
  actorId: string,
): Promise<CostProfile> {
  const storeId = await resolveProfileStoreId(orgId, profileId);
  try {
    const updated = await runStoreCostWrite(storeId, async (tx) => {
      // Take a row-level lock for concurrency: $queryRaw with FOR UPDATE
      // acquires the lock; the subsequent Prisma findFirst inside the same
      // tx reads the locked row with proper camelCase mapping + Decimal
      // boxing. Reading directly via $queryRaw<CostProfile[]> is wrong —
      // it returns raw snake_case columns (`vat_rate`, ...), and the camelCase
      // property accesses in diffFields silently resolve to `undefined`, which
      // then flags every mapped field as changed. SHARED only: an own (quick amount)
      // profile is never edited through this route.
      const lockRows = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM cost_profiles
        WHERE id = ${profileId}::uuid
          AND organization_id = ${orgId}::uuid
          AND scope = ${CostProfileScope.SHARED}::"CostProfileScope"
        FOR UPDATE
      `;

      if (lockRows.length === 0) {
        throw new CostProfileNotFoundError(profileId);
      }

      const locked = await tx.costProfile.findFirst({
        where: { id: profileId, organizationId: orgId, ...SHARED_COST_PROFILE_WHERE },
      });
      if (locked === null) {
        throw new CostProfileNotFoundError(profileId);
      }

      // A null note is compared as no note, so it is unchanged against a stored null
      // (and against an empty one). The patch carries no type: a role is fixed at creation.
      const changedFields = diffFields(locked, {
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.amountGross !== undefined ? { amountGross: new Decimal(patch.amountGross) } : {}),
        ...(patch.vatRate !== undefined ? { vatRate: new Decimal(patch.vatRate) } : {}),
        ...(patch.note !== undefined ? { note: patch.note } : {}),
      });

      // A patch that changes nothing (the web sends every field) is not an edit: no row update, no
      // version, no recompute; the profile answers as it is. Judged on the locked row.
      if (changedFields.length === 0) return locked;

      // Compute next version number atomically inside the tx
      const agg = await tx.costProfileVersion.aggregate({
        where: { profileId },
        _max: { version: true },
      });
      const nextVersion = (agg._max.version ?? 0) + 1;

      // Build update data from non-undefined patch fields. A null note clears the stored one.
      const updateData: Parameters<typeof tx.costProfile.update>[0]['data'] = {
        updatedBy: actorId,
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.amountGross !== undefined ? { amountGross: new Decimal(patch.amountGross) } : {}),
        ...(patch.vatRate !== undefined ? { vatRate: patch.vatRate } : {}),
        ...(patch.note !== undefined ? { note: patch.note } : {}),
      };

      const row = await tx.costProfile.update({
        where: { id: profileId },
        data: updateData,
      });

      await tx.costProfileVersion.create({
        data: {
          profileId,
          organizationId: orgId,
          version: nextVersion,
          name: row.name,
          type: row.type,
          amountGross: row.amountGross,
          vatRate: row.vatRate,
          note: row.note,
          archivedAt: row.archivedAt,
          changedFields,
          changedBy: actorId,
        },
      });

      await enqueueProfileVariants(tx, orgId, profileId);

      return row;
    });

    return toWireProfile(updated);
  } catch (err) {
    if (err instanceof CostProfileNotFoundError) throw err;
    handlePrismaError(err, {});
  }
}

/**
 * Archive a cost profile: sets archivedAt to now, appends a version with
 * changedFields: ['archivedAt']. Runs under the store cost lock of the profile's
 * store, so an attach or replace waiting on that lock sees the archive.
 */
export async function archiveCostProfile(
  orgId: string,
  profileId: string,
  actorId: string,
): Promise<CostProfile> {
  const storeId = await resolveProfileStoreId(orgId, profileId);
  const archived = await runStoreCostWrite(storeId, async (tx) => {
    const [locked] = await tx.$queryRaw<CostProfile[]>`
      SELECT * FROM cost_profiles
      WHERE id = ${profileId}::uuid
        AND organization_id = ${orgId}::uuid
        AND scope = ${CostProfileScope.SHARED}::"CostProfileScope"
      FOR UPDATE
    `;

    if (locked === undefined) {
      throw new CostProfileNotFoundError(profileId);
    }

    const agg = await tx.costProfileVersion.aggregate({
      where: { profileId },
      _max: { version: true },
    });
    const nextVersion = (agg._max.version ?? 0) + 1;

    const now = new Date();
    const row = await tx.costProfile.update({
      where: { id: profileId },
      data: { archivedAt: now, updatedBy: actorId },
    });

    await tx.costProfileVersion.create({
      data: {
        profileId,
        organizationId: orgId,
        version: nextVersion,
        name: row.name,
        type: row.type,
        amountGross: row.amountGross,
        vatRate: row.vatRate,
        note: row.note,
        archivedAt: now,
        changedFields: ['archivedAt'],
        changedBy: actorId,
      },
    });

    await enqueueProfileVariants(tx, orgId, profileId);

    return row;
  });

  return toWireProfile(archived);
}

/**
 * Restore an archived cost profile: clears archivedAt, appends a version with
 * changedFields: ['archivedAt'], then handles the profile's links by `links`
 * (applyRestoreLinks):
 *
 * - KEEP: the surviving links stay. The restore puts the profile's cost back in force,
 *   so it re-checks the Live Performance buffer of the profile's store in the same
 *   transaction: a waiting order of today whose every line is now calculable is flipped
 *   to PROMOTING (flipBufferForVariants). Archive, detach and version edits need no such
 *   call: they can never make an order calculable, and the promote worker re-runs the
 *   gate under the row lock before it writes an entry to `orders`. Only today's orders
 *   are priced again; a day that already ended without the cost stays as it ended.
 * - REMOVE: every link of the profile is deleted in the same transaction. From the
 *   archive on the profile is in force at no day end, and earlier day ends keep its
 *   cost through cost_link_removals, so no order's profit changes on any day, and
 *   nothing is flipped; the removed variants are queued like a detach's, and that
 *   recompute only re-pins.
 *
 * A profile that is not archived (a second restore from a stale tab) is refused with
 * CostProfileNotArchivedError under the lock, before any write, in both modes: a REMOVE
 * on a profile another tab already restored and re-linked would delete links in force.
 *
 * Runs under the store cost lock of the profile's store (runStoreCostWrite).
 */
export async function restoreCostProfile(
  orgId: string,
  profileId: string,
  actorId: string,
  links: RestoreLinksMode,
): Promise<RestoreCostProfileResult> {
  const storeId = await resolveProfileStoreId(orgId, profileId);
  const restored = await runStoreCostWrite(storeId, async (tx) => {
    // The columns are listed: $queryRaw returns raw snake_case columns, so a
    // `SELECT *` typed as CostProfile would read `archivedAt` as undefined.
    const [locked] = await tx.$queryRaw<{ id: string; archived_at: Date | null }[]>`
      SELECT id, archived_at FROM cost_profiles
      WHERE id = ${profileId}::uuid
        AND organization_id = ${orgId}::uuid
        AND scope = ${CostProfileScope.SHARED}::"CostProfileScope"
      FOR UPDATE
    `;

    if (locked === undefined) {
      throw new CostProfileNotFoundError(profileId);
    }
    if (locked.archived_at === null) {
      throw new CostProfileNotArchivedError(profileId);
    }

    const agg = await tx.costProfileVersion.aggregate({
      where: { profileId },
      _max: { version: true },
    });
    const nextVersion = (agg._max.version ?? 0) + 1;

    const row = await tx.costProfile.update({
      where: { id: profileId },
      data: { archivedAt: null, updatedBy: actorId },
    });

    await tx.costProfileVersion.create({
      data: {
        profileId,
        organizationId: orgId,
        version: nextVersion,
        name: row.name,
        type: row.type,
        amountGross: row.amountGross,
        vatRate: row.vatRate,
        note: row.note,
        archivedAt: null,
        changedFields: ['archivedAt'],
        changedBy: actorId,
      },
    });

    const changedVariantCount = await applyRestoreLinks(tx, orgId, profileId, row.storeId, links);

    return { row, changedVariantCount };
  });

  return {
    profile: toWireProfile(restored.row),
    changedVariantCount: restored.changedVariantCount,
  };
}

/** Who reads a version history: decides what the reader may learn about the changers. */
export interface VersionHistoryReader {
  userId: string;
  /** True for a role that holds members:read, the roster permission. */
  canReadMembers: boolean;
}

interface VersionChanger {
  changedByKind: VersionChangerKind;
  changedByName: string | null;
}

/** A version row with who wrote it, as far as the reader may know. */
export type CostProfileVersionWithChanger = CostProfileVersion & VersionChanger;

/**
 * Describes the writer of each version for `reader`. The roster (names, emails, who is a
 * member) is management information behind members:read, so a reader without it learns
 * only which changes are their own. With it, a current member of `organizationId` is
 * named by full name, or by email when they have no (non-blank) full name; a user who is
 * not a member of this organization is never named. One query per page of versions.
 */
async function describeChangers(
  organizationId: string,
  reader: VersionHistoryReader,
  versions: readonly CostProfileVersion[],
): Promise<(changedBy: string | null) => VersionChanger> {
  const otherIds = new Set(
    versions.flatMap(({ changedBy }) =>
      changedBy !== null && changedBy !== reader.userId ? [changedBy] : [],
    ),
  );
  const members =
    reader.canReadMembers && otherIds.size > 0
      ? await prisma.userProfile.findMany({
          where: { id: { in: [...otherIds] }, memberships: { some: { organizationId } } },
          select: { id: true, fullName: true, email: true },
        })
      : [];
  const nameById = new Map(members.map((m) => [m.id, m.fullName?.trim() || m.email]));

  return (changedBy) => {
    if (changedBy === null) return { changedByKind: 'SYSTEM', changedByName: null };
    if (changedBy === reader.userId) return { changedByKind: 'SELF', changedByName: null };
    if (!reader.canReadMembers) return { changedByKind: 'UNDISCLOSED', changedByName: null };
    const name = nameById.get(changedBy);
    return name !== undefined
      ? { changedByKind: 'MEMBER', changedByName: name }
      : { changedByKind: 'FORMER_MEMBER', changedByName: null };
  };
}

/**
 * Paginate through version history for a cost profile. Ordered by version
 * descending (newest first). Cursor is the version row id. Each row says who wrote
 * it, as far as `reader` may know (see describeChangers).
 */
export async function getCostProfileVersions(
  orgId: string,
  profileId: string,
  reader: VersionHistoryReader,
  opts: PaginationOpts,
): Promise<{ items: CostProfileVersionWithChanger[]; nextCursor: string | null }> {
  // Verify org ownership first (non-disclosure; an own profile id is a 404 too)
  const profileExists = await prisma.costProfile.findFirst({
    where: { id: profileId, organizationId: orgId, ...SHARED_COST_PROFILE_WHERE },
    select: { id: true },
  });
  if (profileExists === null) {
    throw new CostProfileNotFoundError(profileId);
  }

  const limit = opts.limit ?? 25;
  const cursorId = opts.cursor !== undefined ? decodeCursor(opts.cursor) : undefined;

  const rows = await prisma.costProfileVersion.findMany({
    where: { profileId, organizationId: orgId },
    orderBy: [{ version: 'desc' }],
    take: limit + 1,
    ...(cursorId !== undefined ? { cursor: { id: cursorId }, skip: 1 } : {}),
  });

  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const lastItem = items[items.length - 1];
  const nextCursor = hasMore && lastItem !== undefined ? encodeCursor(lastItem.id) : null;

  const describeChanger = await describeChangers(orgId, reader, items);
  return {
    items: items.map((v) => ({ ...v, ...describeChanger(v.changedBy) })),
    nextCursor,
  };
}

/**
 * Paginate through product variants attached to a cost profile.
 * Ordered by attachedAt descending. Cursor is the link row id.
 */
export async function getAttachedVariants(
  orgId: string,
  profileId: string,
  opts: PaginationOpts,
): Promise<{ items: AttachedVariantDTO[]; nextCursor: string | null }> {
  // Verify org ownership first (non-disclosure). Store-access narrowing for a
  // MEMBER/VIEWER is enforced one layer up by requireCostProfileStoreAccess in
  // the route, against the profile's own store. An own profile id is a 404 too.
  const profileExists = await prisma.costProfile.findFirst({
    where: { id: profileId, organizationId: orgId, ...SHARED_COST_PROFILE_WHERE },
    select: { id: true },
  });
  if (profileExists === null) {
    throw new CostProfileNotFoundError(profileId);
  }

  const limit = opts.limit ?? 25;
  const cursorId = opts.cursor !== undefined ? decodeCursor(opts.cursor) : undefined;

  const rows = await prisma.productVariantCostProfile.findMany({
    where: { profileId, organizationId: orgId },
    include: {
      productVariant: {
        include: {
          product: {
            select: {
              id: true,
              title: true,
              // imageUrls[0] is the primary image (Trendyol order).
              imageUrls: true,
            },
          },
        },
      },
    },
    orderBy: [{ attachedAt: 'desc' }],
    take: limit + 1,
    ...(cursorId !== undefined ? { cursor: { id: cursorId }, skip: 1 } : {}),
  });

  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const lastItem = items[items.length - 1];
  const nextCursor = hasMore && lastItem !== undefined ? encodeCursor(lastItem.id) : null;

  const dtos: AttachedVariantDTO[] = items.map((link) => ({
    linkId: link.id,
    productVariantId: link.productVariantId,
    barcode: link.productVariant.barcode,
    stockCode: link.productVariant.stockCode,
    productId: link.productVariant.product.id,
    productTitle: link.productVariant.product.title,
    productImageUrl: link.productVariant.product.imageUrls[0] ?? null,
    attachedAt: link.attachedAt,
    attachedBy: link.attachedBy,
  }));

  return { items: dtos, nextCursor };
}
