import { HTTPException } from 'hono/http-exception';
import { describe, expect, it } from 'vitest';

import { EncryptionKeyError } from '@pazarsync/sync-core';

import { AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS } from '@/config/auth-limits';
import { COST_WRITE_BUSY_RETRY_AFTER_SECONDS } from '@/config/cost-write-limits';
import {
  AdminAccessError,
  AuthUnavailableError,
  ConflictError,
  CostProfileNotArchivedError,
  CostWriteBusyError,
  ForbiddenError,
  ImportBusyError,
  InvalidReferenceError,
  MarketplaceAccessError,
  MarketplaceAuthError,
  MarketplaceUnreachable,
  MarketplaceWriteFailedError,
  NotFoundError,
  PayloadTooLargeError,
  QuickCostNotFoundError,
  QuickCostPurchaseProfileConflictError,
  RateLimitedError,
  SyncInProgressError,
  UnauthorizedError,
  UnsupportedMediaTypeError,
  ValidationError,
  WORKBOOK_CONFLICT_DETAILS,
  WORKBOOK_CONFLICT_REASONS,
  WorkbookConflictError,
} from '@/lib/errors';
import { problemDetailsForError } from '@/lib/problem-details';

describe('problemDetailsForError', () => {
  it('maps UnauthorizedError to 401 UNAUTHENTICATED', () => {
    const { body, status } = problemDetailsForError(new UnauthorizedError('bad token'));
    expect(status).toBe(401);
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/unauthenticated',
      title: 'Authentication required',
      status: 401,
      code: 'UNAUTHENTICATED',
      detail: 'bad token',
    });
  });

  it('maps ForbiddenError to 403 FORBIDDEN', () => {
    const { body, status } = problemDetailsForError(new ForbiddenError('not a member'));
    expect(status).toBe(403);
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/forbidden',
      title: 'Access denied',
      status: 403,
      code: 'FORBIDDEN',
      detail: 'not a member',
    });
  });

  it('collapses an unknown error to 500 INTERNAL_ERROR without leaking the message', () => {
    const { body, status } = problemDetailsForError(new Error('db connection refused'));
    expect(status).toBe(500);
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/internal',
      title: 'Internal server error',
      status: 500,
      code: 'INTERNAL_ERROR',
      detail: 'An unexpected error occurred',
    });
  });
});

describe('problemDetailsForError — extended error classes', () => {
  it('maps NotFoundError to 404', () => {
    const { body, status } = problemDetailsForError(new NotFoundError('Order', 'abc'));
    expect(status).toBe(404);
    expect(body.code).toBe('NOT_FOUND');
  });

  it('maps ConflictError to 409', () => {
    const { body, status } = problemDetailsForError(new ConflictError('slug taken'));
    expect(status).toBe(409);
    expect(body.code).toBe('CONFLICT');
  });

  it('maps CostProfileNotArchivedError to 409 COST_PROFILE_NOT_ARCHIVED', () => {
    const err = new CostProfileNotArchivedError('profile-456');
    const { body, status, headers } = problemDetailsForError(err);
    expect(status).toBe(409);
    expect(headers).toBeUndefined();
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/cost-profile-not-archived',
      title: 'Cost profile is not archived',
      status: 409,
      code: 'COST_PROFILE_NOT_ARCHIVED',
      detail: err.message,
    });
    expect(body.detail).toContain('profile-456');
  });

  it('maps QuickCostPurchaseProfileConflictError to 409 QUICK_COST_PURCHASE_PROFILE_CONFLICT with distinct, sorted profile ids, the two counts and the single-quantity flag', () => {
    const err = new QuickCostPurchaseProfileConflictError(
      ['profile-c', 'profile-a', 'profile-c', 'profile-b'],
      { conflictingVariantCount: 2, targetVariantCount: 3, allLinksSingleQuantity: true },
    );
    const { body, status, headers } = problemDetailsForError(err);
    expect(status).toBe(409);
    expect(headers).toBeUndefined();
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/quick-cost-purchase-profile-conflict',
      title: 'Purchase cost comes from a cost profile',
      status: 409,
      code: 'QUICK_COST_PURCHASE_PROFILE_CONFLICT',
      detail: err.message,
      meta: {
        profileIds: ['profile-a', 'profile-b', 'profile-c'],
        conflictingVariantCount: 2,
        targetVariantCount: 3,
        allLinksSingleQuantity: true,
      },
    });
  });

  it('maps QuickCostNotFoundError to 404 QUICK_COST_NOT_FOUND', () => {
    const err = new QuickCostNotFoundError('variant-789');
    const { body, status, headers } = problemDetailsForError(err);
    expect(status).toBe(404);
    expect(headers).toBeUndefined();
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/quick-cost-not-found',
      title: 'Quick amount not found',
      status: 404,
      code: 'QUICK_COST_NOT_FOUND',
      detail: err.message,
    });
    expect(body.detail).toContain('variant-789');
  });

  it('merges the request id into the meta of a QuickCostPurchaseProfileConflictError', () => {
    const { body } = problemDetailsForError(
      new QuickCostPurchaseProfileConflictError(['p-1'], {
        conflictingVariantCount: 1,
        targetVariantCount: 1,
        allLinksSingleQuantity: false,
      }),
      { requestId: 'req-quick-cost' },
    );
    expect(body.meta).toEqual({
      profileIds: ['p-1'],
      conflictingVariantCount: 1,
      targetVariantCount: 1,
      allLinksSingleQuantity: false,
      requestId: 'req-quick-cost',
    });
  });

  it('maps WorkbookConflictError to 409 with its reason as the code and the fixed detail of its reason', () => {
    const { body, status } = problemDetailsForError(new WorkbookConflictError('ROW_MISMATCH'));
    expect(status).toBe(409);
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/conflict',
      title: 'Conflict',
      status: 409,
      code: 'ROW_MISMATCH',
      detail: 'The rows of the stored file no longer match the items of the list',
    });
  });

  it.each(WORKBOOK_CONFLICT_REASONS)('answers %s as its own 409 code', (reason) => {
    const { body, status } = problemDetailsForError(new WorkbookConflictError(reason));
    expect(status).toBe(409);
    expect(body.status).toBe(409);
    expect(body.code).toBe(reason);
    expect(body.detail).toBe(WORKBOOK_CONFLICT_DETAILS[reason]);
    expect('meta' in body).toBe(false);
  });

  it('carries the meta of a WorkbookConflictError that has one', () => {
    const meta = { limit: 'lists', maxLists: 50 };
    const { body, status } = problemDetailsForError(
      new WorkbookConflictError('UPLOAD_QUOTA_EXCEEDED', meta),
    );
    expect(status).toBe(409);
    expect(body.code).toBe('UPLOAD_QUOTA_EXCEEDED');
    expect(body.meta).toEqual({ limit: 'lists', maxLists: 50 });
  });

  it('merges the request id into the meta of a WorkbookConflictError', () => {
    const { body } = problemDetailsForError(
      new WorkbookConflictError('UPLOAD_QUOTA_EXCEEDED', { limit: 'lists', maxLists: 50 }),
      { requestId: 'req-quota' },
    );
    expect(body.meta).toEqual({ limit: 'lists', maxLists: 50, requestId: 'req-quota' });
  });

  it('sends no meta key for a WorkbookConflictError without meta', () => {
    const { body } = problemDetailsForError(new WorkbookConflictError('IMPORT_IN_PROGRESS'));
    expect('meta' in body).toBe(false);
  });

  it('maps SyncInProgressError to 409 SYNC_IN_PROGRESS with syncType + storeId meta', () => {
    const { body, status } = problemDetailsForError(
      new SyncInProgressError({ syncType: 'PRODUCTS', storeId: 'store-123' }),
    );
    expect(status).toBe(409);
    expect(body.code).toBe('SYNC_IN_PROGRESS');
    expect(body.meta).toMatchObject({ syncType: 'PRODUCTS', storeId: 'store-123' });
  });

  it('maps ValidationError to 422 with field-level errors[]', () => {
    const err = new ValidationError([
      { field: 'name', code: 'INVALID_NAME_TOO_SHORT' },
      { field: 'email', code: 'INVALID_EMAIL' },
    ]);
    const { body, status } = problemDetailsForError(err);
    expect(status).toBe(422);
    expect(body.code).toBe('VALIDATION_ERROR');
    expect(body.errors).toHaveLength(2);
    expect(body.errors?.[0]).toEqual({ field: 'name', code: 'INVALID_NAME_TOO_SHORT' });
  });

  it('maps InvalidReferenceError to 422 with single-entry errors[]', () => {
    const err = new InvalidReferenceError('storeId', 'missing-uuid');
    const { body, status } = problemDetailsForError(err);
    expect(status).toBe(422);
    expect(body.code).toBe('INVALID_REFERENCE');
    expect(body.errors?.[0]?.field).toBe('storeId');
  });

  it('maps RateLimitedError to 429 with Retry-After header', () => {
    const { body, status, headers } = problemDetailsForError(new RateLimitedError(45));
    expect(status).toBe(429);
    expect(body.code).toBe('RATE_LIMITED');
    expect(headers).toEqual({ 'Retry-After': '45' });
  });

  it('maps PayloadTooLargeError to 413 with meta.maxBytes', () => {
    const maxBytes = 10 * 1024 * 1024;
    const { body, status, headers } = problemDetailsForError(new PayloadTooLargeError(maxBytes));
    expect(status).toBe(413);
    expect(headers).toBeUndefined();
    expect(body).toMatchObject({
      type: 'https://api.pazarsync.com/errors/payload-too-large',
      title: 'Payload too large',
      status: 413,
      code: 'PAYLOAD_TOO_LARGE',
      meta: { maxBytes },
    });
    expect(body.detail.length).toBeGreaterThan(0);
  });

  it('maps UnsupportedMediaTypeError to 415', () => {
    const { body, status } = problemDetailsForError(new UnsupportedMediaTypeError());
    expect(status).toBe(415);
    expect(body).toMatchObject({
      type: 'https://api.pazarsync.com/errors/unsupported-media-type',
      status: 415,
      code: 'UNSUPPORTED_MEDIA_TYPE',
    });
    expect(body.detail.length).toBeGreaterThan(0);
  });

  it('maps ImportBusyError to 503 with Retry-After', () => {
    const { body, status, headers } = problemDetailsForError(new ImportBusyError(5));
    expect(status).toBe(503);
    expect(headers).toEqual({ 'Retry-After': '5' });
    expect(body).toMatchObject({
      type: 'https://api.pazarsync.com/errors/import-busy',
      status: 503,
      code: 'IMPORT_BUSY',
    });
    expect(body.detail.length).toBeGreaterThan(0);
  });

  it('maps CostWriteBusyError to 503 COST_WRITE_BUSY with Retry-After', () => {
    const { body, status, headers } = problemDetailsForError(
      new CostWriteBusyError(COST_WRITE_BUSY_RETRY_AFTER_SECONDS),
    );
    expect(status).toBe(503);
    expect(headers).toEqual({ 'Retry-After': '2' });
    expect(body).toMatchObject({
      type: 'https://api.pazarsync.com/errors/cost-write-busy',
      status: 503,
      code: 'COST_WRITE_BUSY',
    });
    expect(body.detail.length).toBeGreaterThan(0);
  });

  it('maps AuthUnavailableError to 503 AUTH_UNAVAILABLE with Retry-After', () => {
    const { body, status, headers } = problemDetailsForError(
      new AuthUnavailableError(AUTH_UNAVAILABLE_RETRY_AFTER_SECONDS),
    );
    expect(status).toBe(503);
    expect(headers).toEqual({ 'Retry-After': '5' });
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/auth-unavailable',
      title: 'Authentication service unavailable',
      status: 503,
      code: 'AUTH_UNAVAILABLE',
      detail: 'The authentication service could not verify the session',
    });
  });

  it('maps EncryptionKeyError to 500 SERVER_CONFIG_ERROR without leaking the message', () => {
    const { body, status } = problemDetailsForError(
      new EncryptionKeyError('ENCRYPTION_KEY must be hex-encoded'),
    );
    expect(status).toBe(500);
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/server-config',
      title: 'Server configuration error',
      status: 500,
      code: 'SERVER_CONFIG_ERROR',
      detail: 'An unexpected error occurred',
    });
  });
});

describe('problemDetailsForError — marketplace errors', () => {
  it('maps MarketplaceAuthError to 422 MARKETPLACE_AUTH_FAILED with platform meta', () => {
    const { body, status } = problemDetailsForError(new MarketplaceAuthError('TRENDYOL'));
    expect(status).toBe(422);
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/marketplace-auth-failed',
      title: 'Marketplace authentication failed',
      status: 422,
      code: 'MARKETPLACE_AUTH_FAILED',
      detail: 'Marketplace rejected the provided credentials',
      meta: { platform: 'TRENDYOL' },
    });
  });

  it('maps MarketplaceAccessError to 422 with httpStatus in meta', () => {
    const { body, status } = problemDetailsForError(
      new MarketplaceAccessError('TRENDYOL', { httpStatus: 503 }),
    );
    expect(status).toBe(422);
    expect(body.code).toBe('MARKETPLACE_ACCESS_DENIED');
    expect(body.meta).toEqual({ platform: 'TRENDYOL', httpStatus: 503 });
  });

  it('maps MarketplaceUnreachable to 503', () => {
    const { body, status } = problemDetailsForError(
      new MarketplaceUnreachable('TRENDYOL', { httpStatus: 502 }),
    );
    expect(status).toBe(503);
    expect(body.code).toBe('MARKETPLACE_UNREACHABLE');
    expect(body.meta).toEqual({ platform: 'TRENDYOL', httpStatus: 502 });
  });

  it('maps MarketplaceWriteFailedError to 422 MARKETPLACE_WRITE_FAILED with platform + errorCode meta', () => {
    const { body, status } = problemDetailsForError(
      new MarketplaceWriteFailedError('TRENDYOL', 'PRICE_ALREADY_UPDATED_TODAY'),
    );
    expect(status).toBe(422);
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/marketplace-write-failed',
      title: 'Marketplace rejected the write',
      status: 422,
      code: 'MARKETPLACE_WRITE_FAILED',
      detail: 'Marketplace rejected the price update for TRENDYOL: PRICE_ALREADY_UPDATED_TODAY',
      meta: { platform: 'TRENDYOL', errorCode: 'PRICE_ALREADY_UPDATED_TODAY' },
    });
  });
});

describe('problemDetailsForError — admin access', () => {
  const PLATFORM_ADMIN_REQUIRED_DETAIL = 'This area is available to platform administrators only';
  const MFA_REQUIRED_DETAIL = 'This area requires a session verified with an authenticator code';

  it('maps AdminAccessError(PLATFORM_ADMIN_REQUIRED) to 403 with that code', () => {
    const { body, status } = problemDetailsForError(
      new AdminAccessError('PLATFORM_ADMIN_REQUIRED'),
    );
    expect(status).toBe(403);
    expect(body.status).toBe(403);
    expect(body.code).toBe('PLATFORM_ADMIN_REQUIRED');
    expect(body.type.endsWith('/platform-admin-required')).toBe(true);
  });

  it('maps AdminAccessError(MFA_REQUIRED) to 403 with that code', () => {
    const { body, status } = problemDetailsForError(new AdminAccessError('MFA_REQUIRED'));
    expect(status).toBe(403);
    expect(body.status).toBe(403);
    expect(body.code).toBe('MFA_REQUIRED');
    expect(body.type.endsWith('/mfa-required')).toBe(true);
  });

  it('a plain ForbiddenError still maps to FORBIDDEN', () => {
    const { body, status } = problemDetailsForError(new ForbiddenError('not a member'));
    expect(status).toBe(403);
    expect(body.code).toBe('FORBIDDEN');
    expect(body.type).toBe('https://api.pazarsync.com/errors/forbidden');
  });

  it('detail is the fixed sentence and carries no caller data', () => {
    const cases = [
      { reason: 'PLATFORM_ADMIN_REQUIRED', detail: PLATFORM_ADMIN_REQUIRED_DETAIL },
      { reason: 'MFA_REQUIRED', detail: MFA_REQUIRED_DETAIL },
    ] as const;
    for (const { reason, detail } of cases) {
      const err = new AdminAccessError(reason);
      // A message rewritten after construction must not reach the wire: the
      // detail comes from the fixed table, never from the error instance.
      err.message = 'owner@example.com is not an admin';
      const { body } = problemDetailsForError(err);
      expect(body.detail).toBe(detail);
      expect(Object.keys(body).sort()).toEqual(['code', 'detail', 'status', 'title', 'type']);
      expect(JSON.stringify(body)).not.toContain('example.com');
    }
  });
});

describe('problemDetailsForError — Hono HTTPException passthrough', () => {
  it('maps a 400 HTTPException (malformed body) to 400 MALFORMED_REQUEST with a fixed detail', () => {
    const { body, status } = problemDetailsForError(
      new HTTPException(400, { message: 'Malformed JSON in request body' }),
    );
    expect(status).toBe(400);
    // The library message is never echoed; the detail is a fixed string.
    expect(body).toEqual({
      type: 'https://api.pazarsync.com/errors/malformed-request',
      title: 'Malformed request',
      status: 400,
      code: 'MALFORMED_REQUEST',
      detail: 'The request body could not be parsed',
    });
  });

  it('maps a non-400 4xx HTTPException to its status with HTTP_ERROR and a fixed detail', () => {
    const { body, status } = problemDetailsForError(
      new HTTPException(413, { message: 'Payload Too Large' }),
    );
    expect(status).toBe(413);
    expect(body.code).toBe('HTTP_ERROR');
    // The library message is never echoed (never leaks internals).
    expect(body.detail).toBe('The request could not be processed');
  });
});

describe('problemDetailsForError — request id stamping', () => {
  it('attaches meta.requestId when provided', () => {
    const { body } = problemDetailsForError(new NotFoundError('Order', 'abc'), {
      requestId: '3d2c3b1a-5a7d-4f62-b1a0-1e5a9b6a1234',
    });
    expect(body.meta).toEqual({ requestId: '3d2c3b1a-5a7d-4f62-b1a0-1e5a9b6a1234' });
  });

  it('omits meta entirely when no requestId is provided', () => {
    const { body } = problemDetailsForError(new NotFoundError('Order'));
    expect(body.meta).toBeUndefined();
  });

  it('stamps meta on INTERNAL_ERROR too (unknown throws still get the correlation id)', () => {
    const { body } = problemDetailsForError(new Error('db gone'), { requestId: 'abc-123' });
    expect(body.code).toBe('INTERNAL_ERROR');
    expect(body.meta).toEqual({ requestId: 'abc-123' });
  });

  it('merges requestId with existing meta (e.g. marketplace error platform key stays)', () => {
    const { body } = problemDetailsForError(new MarketplaceAuthError('TRENDYOL'), {
      requestId: 'req-xyz',
    });
    expect(body.meta).toEqual({ platform: 'TRENDYOL', requestId: 'req-xyz' });
  });
});
