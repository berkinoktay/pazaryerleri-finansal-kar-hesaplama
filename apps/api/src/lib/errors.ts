/**
 * Domain errors that the `app.onError` handler translates to RFC 7807
 * ProblemDetails responses. The `code` field is SCREAMING_SNAKE_CASE and
 * stable across minor releases — the frontend maps it to i18n strings.
 *
 * The classes whose use is shared with the sync worker process live in
 * `@pazarsync/sync-core` (so the worker can import them without reaching
 * back into `apps/api/src/`). They are re-exported here so existing call
 * sites in `apps/api/` continue to import from `../lib/errors` unchanged.
 *
 * Cost-profile-specific error classes live here (not in sync-core) because
 * they are API-only — the sync worker does not handle cost profiles.
 */

import { ConflictError } from '@pazarsync/sync-core';

export {
  ConflictError,
  InvalidReferenceError,
  MarketplaceAccessError,
  MarketplaceAuthError,
  MarketplaceUnreachable,
  NotFoundError,
  RateLimitedError,
  SyncInProgressError,
  ValidationError,
  type ValidationIssue,
} from '@pazarsync/sync-core';

// ─── Cost-profile domain errors ────────────────────────────────────────────
// Per spec §6.7. Subclasses of the shared base classes so existing
// `instanceof ConflictError` / `instanceof NotFoundError` guards in
// problem-details.ts still match. problem-details.ts checks more-specific
// subclasses FIRST so the domain code is preserved on the wire.

export class CostProfileNameTakenError extends Error {
  readonly status = 409 as const;
  readonly code = 'COST_PROFILE_NAME_TAKEN' as const;

  constructor(name: string) {
    super(`A cost profile named "${name}" already exists in this organization`);
    this.name = 'CostProfileNameTakenError';
  }
}

export class CostProfileNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = 'COST_PROFILE_NOT_FOUND' as const;

  constructor(profileId: string) {
    super(`Cost profile ${profileId} not found`);
    this.name = 'CostProfileNotFoundError';
  }
}

/**
 * Used in PR 3 (variant attachment): thrown when the caller tries to attach
 * an archived cost profile to a product variant.
 */
export class CostProfileArchivedCannotAttachError extends Error {
  readonly status = 409 as const;
  readonly code = 'COST_PROFILE_ARCHIVED_CANNOT_ATTACH' as const;

  constructor(profileId: string) {
    super(`Cost profile ${profileId} is archived and cannot be attached to a variant`);
    this.name = 'CostProfileArchivedCannotAttachError';
  }
}

/** Thrown by a restore when the profile is not archived (a second restore from a stale tab). */
export class CostProfileNotArchivedError extends Error {
  readonly status = 409 as const;
  readonly code = 'COST_PROFILE_NOT_ARCHIVED' as const;

  constructor(profileId: string) {
    super(`Cost profile ${profileId} is not archived`);
    this.name = 'CostProfileNotArchivedError';
  }
}

/**
 * Used in PR 3 (variant attachment): thrown when the variant being attached
 * belongs to a different organization than the cost profile.
 */
export class CostProfileVariantOrgMismatchError extends Error {
  readonly status = 422 as const;
  readonly code = 'COST_PROFILE_VARIANT_ORG_MISMATCH' as const;

  constructor(profileId: string, variantId: string) {
    super(
      `Variant ${variantId} does not belong to the same organization as cost profile ${profileId}`,
    );
    this.name = 'CostProfileVariantOrgMismatchError';
  }
}

/**
 * Thrown by a quick-cost set when a target variant takes its purchase cost from a
 * non-archived SHARED COGS profile and the request did not ask to detach it. A variant's
 * purchase cost comes either from its quick amount or from COGS profiles, never both, so
 * the seller chooses: detach the variant from those profiles, or update the profile
 * instead. `meta.profileIds` names the conflicting profiles, distinct and sorted, so the
 * client can offer that choice. `meta.conflictingVariantCount` is the number of distinct
 * targets with at least one such link and `meta.targetVariantCount` the number of
 * resolved targets: one profile id and equal counts prove every target is on that single
 * profile, so "update the profile" covers the whole write.
 * `meta.allLinksSingleQuantity` is true when every such link has quantity 1. When it is
 * false the typed amount is not the profile's amount: written to the profile, it would be
 * multiplied by the link's quantity.
 */
export class QuickCostPurchaseProfileConflictError extends Error {
  readonly status = 409 as const;
  readonly code = 'QUICK_COST_PURCHASE_PROFILE_CONFLICT' as const;
  readonly meta: {
    readonly profileIds: readonly string[];
    readonly conflictingVariantCount: number;
    readonly targetVariantCount: number;
    readonly allLinksSingleQuantity: boolean;
  };

  constructor(
    profileIds: readonly string[],
    links: {
      conflictingVariantCount: number;
      targetVariantCount: number;
      allLinksSingleQuantity: boolean;
    },
  ) {
    super('A target variant takes its purchase cost from a cost profile');
    this.name = 'QuickCostPurchaseProfileConflictError';
    this.meta = {
      profileIds: [...new Set(profileIds)].sort(),
      conflictingVariantCount: links.conflictingVariantCount,
      targetVariantCount: links.targetVariantCount,
      allLinksSingleQuantity: links.allLinksSingleQuantity,
    };
  }
}

/**
 * Thrown when a write addresses a variant's quick amount and the variant has none: no
 * own (LISTING_OWN) profile, or no link to it (the quick amount was cleared). The own
 * profile id is never on the wire, so the variant id names the missing quick amount.
 */
export class QuickCostNotFoundError extends Error {
  readonly status = 404 as const;
  readonly code = 'QUICK_COST_NOT_FOUND' as const;

  constructor(variantId: string) {
    super(`Variant ${variantId} has no quick amount`);
    this.name = 'QuickCostNotFoundError';
  }
}

// ─── Shipping-config domain errors ────────────────────────────────────────
// Per spec docs/superpowers/specs/2026-05-17-shipping-cost-estimation-design.md
// §6.4. The cross-platform carrier guard needs its own stable wire code so the
// frontend can render a distinct message ("Trendyol mağazasına Hepsiburada
// taşıyıcısı atanamaz" vs the generic INVALID_REFERENCE). The base
// `InvalidReferenceError` collapses both to `INVALID_REFERENCE` because its
// `errors[].code` is hardcoded in problem-details.ts; we deliberately use a
// dedicated class instead so the code is preserved end-to-end.

export class ShippingCarrierPlatformMismatchError extends Error {
  readonly status = 422 as const;
  readonly code = 'SHIPPING_CARRIER_PLATFORM_MISMATCH' as const;
  readonly meta: { expected: string; got: string };

  constructor(meta: { expected: string; got: string }) {
    super(
      `Shipping carrier platform mismatch: store expects '${meta.expected}', carrier is '${meta.got}'`,
    );
    this.name = 'ShippingCarrierPlatformMismatchError';
    this.meta = meta;
  }
}

/**
 * Used by the Trendyol price-write endpoint: thrown when the marketplace
 * accepts the price-update request but the per-item batch outcome resolves to
 * FAILED (e.g. invalid barcode, rrp < buyingPrice, barcode already updated
 * today — Trendyol's once-per-day throttle). The submit succeeded, so this is
 * not an auth/unreachable error; the *item* was rejected. 422 because the
 * caller's input (the price, for that barcode, today) is what Trendyol refused.
 * `errorCode` echoes the vendor failure reason for support correlation; it is
 * a vendor string, not localized — the frontend renders a generic message.
 */
export class MarketplaceWriteFailedError extends Error {
  readonly status = 422 as const;
  readonly code = 'MARKETPLACE_WRITE_FAILED' as const;
  readonly meta: { platform: string; errorCode: string };

  constructor(platform: string, errorCode: string) {
    super(`Marketplace rejected the price update for ${platform}: ${errorCode}`);
    this.name = 'MarketplaceWriteFailedError';
    this.meta = { platform, errorCode };
  }
}

export class UnauthorizedError extends Error {
  readonly status = 401 as const;
  readonly code = 'UNAUTHENTICATED' as const;

  constructor(message = 'Authentication required') {
    super(message);
    this.name = 'UnauthorizedError';
  }
}

export class ForbiddenError extends Error {
  readonly status = 403 as const;
  readonly code = 'FORBIDDEN' as const;

  constructor(message = 'Access denied') {
    super(message);
    this.name = 'ForbiddenError';
  }
}

// --- Platform admin gate -----------------------------------------------------
// The two 403 conditions of the `/v1/admin` gate. Same pattern as
// WorkbookConflictError: the class declares no `code` of its own, so `err.code`
// stays `FORBIDDEN` for every `instanceof ForbiddenError` reader; the wire code
// is the reason, taken from the literal table in problem-details.ts.

export type AdminAccessReason = 'PLATFORM_ADMIN_REQUIRED' | 'MFA_REQUIRED';

/**
 * The fixed English `detail` of each reason. Never built from the caller's
 * email, the admin list or the reason a token failed.
 */
export const ADMIN_ACCESS_DETAILS: Readonly<Record<AdminAccessReason, string>> = {
  PLATFORM_ADMIN_REQUIRED: 'This area is available to platform administrators only',
  MFA_REQUIRED: 'This area requires a session verified with an authenticator code',
};

/**
 * A request to the platform admin surface that the gate refuses: the caller
 * has no platform admin row, or the session is not verified with a TOTP
 * factor (AAL2). Extends `ForbiddenError`; problem-details.ts checks it first
 * and answers its `reason` as the wire code.
 */
export class AdminAccessError extends ForbiddenError {
  readonly reason: AdminAccessReason;

  constructor(reason: AdminAccessReason) {
    super(ADMIN_ACCESS_DETAILS[reason]);
    this.name = 'AdminAccessError';
    this.reason = reason;
  }
}

// --- Upload / import transport errors ---------------------------------------
// Raised by the workbook upload guard and the import services. They describe
// the request transport (body size, content type) or server capacity, not the
// file contents, so each has its own stable wire code instead of folding into
// VALIDATION_ERROR.

/**
 * Thrown when a request body exceeds the upload size limit. `meta.maxBytes`
 * carries the user-facing limit (the file limit, not the multipart envelope)
 * so the frontend can render it.
 */
export class PayloadTooLargeError extends Error {
  readonly status = 413 as const;
  readonly code = 'PAYLOAD_TOO_LARGE' as const;
  readonly meta: { maxBytes: number };

  constructor(maxBytes: number) {
    super(`Request body exceeds the ${maxBytes.toString()}-byte limit`);
    this.name = 'PayloadTooLargeError';
    this.meta = { maxBytes };
  }
}

/**
 * Thrown when a request arrives with a content type the route does not accept
 * (e.g. a JSON body on a multipart file-upload route).
 */
export class UnsupportedMediaTypeError extends Error {
  readonly status = 415 as const;
  readonly code = 'UNSUPPORTED_MEDIA_TYPE' as const;

  constructor(message = 'Unsupported request content type') {
    super(message);
    this.name = 'UnsupportedMediaTypeError';
  }
}

/**
 * Thrown when an import transaction cannot get a database slot in time
 * (transaction start/timeout or connection-pool wait). Transient: paired with
 * a `Retry-After` header so the client can retry after `retryAfterSeconds`.
 */
export class ImportBusyError extends Error {
  readonly status = 503 as const;
  readonly code = 'IMPORT_BUSY' as const;
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('The server is busy and could not process the import');
    this.name = 'ImportBusyError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Thrown when a seller cost write cannot run now: the store cost lock stayed held past
 * its bound, Postgres broke a deadlock, the transaction or pool timed out, or the
 * transaction straddled a business-day end twice. Transient: paired with a
 * `Retry-After` header so the client can retry after `retryAfterSeconds`.
 */
export class CostWriteBusyError extends Error {
  readonly status = 503 as const;
  readonly code = 'COST_WRITE_BUSY' as const;
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('Costs are being updated by another request');
    this.name = 'CostWriteBusyError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Thrown when Supabase Auth (GoTrue) could not answer a session check: a network
 * failure, a gateway error, a 5xx, a 429 or a non-JSON error body. Not a rejection,
 * so it must not read as 401 (which signs the user out); the request is still
 * refused. Transient: paired with a `Retry-After` header so the client can retry
 * after `retryAfterSeconds`. The message is fixed on purpose, so the SDK's text can
 * never reach the response `detail`.
 */
export class AuthUnavailableError extends Error {
  readonly status = 503 as const;
  readonly code = 'AUTH_UNAVAILABLE' as const;
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('The authentication service could not verify the session');
    this.name = 'AuthUnavailableError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

// --- Workbook import / export conflicts --------------------------------------
// The 409 conditions of the workbook pipeline. Each leaves with its reason as its own
// wire code, taken from the literal table in problem-details.ts. The class still
// declares no `code` of its own on purpose, so `err.code` stays `CONFLICT` for every
// `instanceof ConflictError` reader; only the wire code comes from the table.

export const WORKBOOK_CONFLICT_REASONS = [
  'IMPORT_IN_PROGRESS',
  'UPLOAD_QUOTA_EXCEEDED',
  'STORED_FILE_MISSING',
  'STORED_FILE_UNREADABLE',
  'STORED_FILE_UNRECOGNIZED',
  'NO_WRITEBACK_COLUMN',
  'ROW_MISMATCH',
  'ROW_ANCHOR_MISMATCH',
  'ROW_NOT_FOUND',
  'EXPORT_FILENAME_COLLISION',
  'SELECTION_PRICE_UNKNOWN',
  'SELECTION_COMMISSION_UNKNOWN',
] as const;

export type WorkbookConflictReason = (typeof WORKBOOK_CONFLICT_REASONS)[number];

/** The fixed English `detail` of each reason; never built from file or engine content. */
export const WORKBOOK_CONFLICT_DETAILS: Readonly<Record<WorkbookConflictReason, string>> = {
  IMPORT_IN_PROGRESS: 'Another import of this page is running for the store',
  UPLOAD_QUOTA_EXCEEDED: 'The store has reached its workbook upload quota',
  STORED_FILE_MISSING: 'The list has no stored source file',
  STORED_FILE_UNREADABLE: 'The stored source file can no longer be read',
  STORED_FILE_UNRECOGNIZED: 'The stored source file does not match a known workbook format',
  NO_WRITEBACK_COLUMN: 'The stored source file has no column the export can write',
  ROW_MISMATCH: 'The rows of the stored file no longer match the items of the list',
  ROW_ANCHOR_MISMATCH: 'A row of the stored file no longer holds the expected product',
  ROW_NOT_FOUND: 'A row of the stored file that the export must write is missing',
  EXPORT_FILENAME_COLLISION: 'Two files of the export would get the same name',
  SELECTION_PRICE_UNKNOWN: 'A selected product has no known price to export',
  SELECTION_COMMISSION_UNKNOWN: 'A selected product has no known commission to export',
};

/**
 * A workbook import or export that conflicts with the stored server state. Extends
 * `ConflictError`, so every `instanceof ConflictError` guard still matches it and
 * `err.code` stays `CONFLICT`; problem-details.ts checks it first and answers its
 * `reason` as the wire code, from its literal table.
 *
 * `meta` holds fixed, server-chosen values only (a limit name, a maximum), never file
 * or engine content. The problem body carries it when it has at least one key.
 */
export class WorkbookConflictError extends ConflictError {
  readonly reason: WorkbookConflictReason;
  readonly meta: Readonly<Record<string, string | number>>;

  constructor(
    reason: WorkbookConflictReason,
    meta: Readonly<Record<string, string | number>> = {},
  ) {
    super(WORKBOOK_CONFLICT_DETAILS[reason]);
    this.name = 'WorkbookConflictError';
    this.reason = reason;
    this.meta = meta;
  }
}
