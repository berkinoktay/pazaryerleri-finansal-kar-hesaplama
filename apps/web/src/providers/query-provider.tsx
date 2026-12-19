'use client';

import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useState } from 'react';
import { toast } from 'sonner';

import { ApiError, AUTH_UNAVAILABLE, NETWORK_ERROR, PAYLOAD_TOO_LARGE } from '@/lib/api-error';

const DEFAULT_STALE_TIME_MS = 30_000;

/**
 * Fixed sonner id for AUTH_UNAVAILABLE: sonner replaces a toast with the same
 * id, so several queries failing at once during an auth outage show one toast.
 */
const AUTH_UNAVAILABLE_TOAST_ID = 'auth-unavailable';

/**
 * Fixed sonner id for NETWORK_ERROR, for the same reason: every query that
 * fails while the API is unreachable shows one toast.
 */
const NETWORK_ERROR_TOAST_ID = 'network-error';

/**
 * Codes handled elsewhere — must NOT trigger the global toast:
 *   - UNAUTHENTICATED → SessionExpiredHandler (sign-out + redirect)
 *   - VALIDATION_ERROR → forms render field-level errors inline
 *   - PAYLOAD_TOO_LARGE → the file upload dialog shows the size error inline
 *   - UPLOAD_QUOTA_EXCEEDED → the upload dialog shows the limit inline (lists or bytes)
 *   - QUICK_COST_PURCHASE_PROFILE_CONFLICT: the quick cost entry opens its conflict
 *     dialog (only this product, or update the profile)
 */
const SILENT_CODES: ReadonlySet<string> = new Set([
  'UNAUTHENTICATED',
  'VALIDATION_ERROR',
  PAYLOAD_TOO_LARGE,
  'UPLOAD_QUOTA_EXCEEDED',
  'QUICK_COST_PURCHASE_PROFILE_CONFLICT',
]);

/**
 * Codes with a matching i18n entry under common.errors.<CODE>.
 * Kept in sync manually with messages/tr.json → common.errors.
 * Unknown codes fall back to 'generic'.
 */
type KnownErrorKey =
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'INVALID_REFERENCE'
  | 'RATE_LIMITED'
  | 'MALFORMED_REQUEST'
  | 'INTERNAL_ERROR'
  | 'SERVER_CONFIG_ERROR'
  | 'NETWORK_ERROR'
  | 'UNKNOWN_ERROR'
  | 'MARKETPLACE_AUTH_FAILED'
  | 'MARKETPLACE_ACCESS_DENIED'
  | 'MARKETPLACE_UNREACHABLE'
  | 'MARKETPLACE_WRITE_FAILED'
  | 'SYNC_IN_PROGRESS'
  | 'COST_PROFILE_NAME_TAKEN'
  | 'COST_PROFILE_NOT_FOUND'
  | 'COST_PROFILE_ARCHIVED_CANNOT_ATTACH'
  | 'COST_PROFILE_NOT_ARCHIVED'
  | 'COST_PROFILE_VARIANT_ORG_MISMATCH'
  | 'COST_WRITE_BUSY'
  | 'COST_PROFILE_ROLE_IMMUTABLE'
  | 'SHIPPING_CARRIER_REQUIRED_FOR_TRENDYOL_CONTRACT'
  | 'SHIPPING_CARRIER_PLATFORM_MISMATCH'
  | 'SHIPPING_CARRIER_NOT_FOUND'
  | 'UNSUPPORTED_MEDIA_TYPE'
  | 'IMPORT_BUSY'
  | 'IMPORT_IN_PROGRESS'
  | 'STORED_FILE_MISSING'
  | 'STORED_FILE_UNREADABLE'
  | 'STORED_FILE_UNRECOGNIZED'
  | 'NO_WRITEBACK_COLUMN'
  | 'ROW_MISMATCH'
  | 'ROW_ANCHOR_MISMATCH'
  | 'ROW_NOT_FOUND'
  | 'EXPORT_FILENAME_COLLISION'
  | 'SELECTION_PRICE_UNKNOWN'
  | 'SELECTION_COMMISSION_UNKNOWN'
  | 'PLATFORM_ADMIN_REQUIRED'
  | 'MFA_REQUIRED'
  | 'AUTH_UNAVAILABLE'
  | 'generic';

const KNOWN_CODES: ReadonlySet<string> = new Set<KnownErrorKey>([
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'INVALID_REFERENCE',
  'RATE_LIMITED',
  'MALFORMED_REQUEST',
  'INTERNAL_ERROR',
  'SERVER_CONFIG_ERROR',
  'NETWORK_ERROR',
  'UNKNOWN_ERROR',
  'MARKETPLACE_AUTH_FAILED',
  'MARKETPLACE_ACCESS_DENIED',
  'MARKETPLACE_UNREACHABLE',
  'MARKETPLACE_WRITE_FAILED',
  'SYNC_IN_PROGRESS',
  'COST_PROFILE_NAME_TAKEN',
  'COST_PROFILE_NOT_FOUND',
  'COST_PROFILE_ARCHIVED_CANNOT_ATTACH',
  'COST_PROFILE_NOT_ARCHIVED',
  'COST_PROFILE_VARIANT_ORG_MISMATCH',
  'COST_WRITE_BUSY',
  'COST_PROFILE_ROLE_IMMUTABLE',
  'SHIPPING_CARRIER_REQUIRED_FOR_TRENDYOL_CONTRACT',
  'SHIPPING_CARRIER_PLATFORM_MISMATCH',
  'SHIPPING_CARRIER_NOT_FOUND',
  'UNSUPPORTED_MEDIA_TYPE',
  'IMPORT_BUSY',
  'IMPORT_IN_PROGRESS',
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
  'PLATFORM_ADMIN_REQUIRED',
  'MFA_REQUIRED',
  'AUTH_UNAVAILABLE',
]);

/**
 * Retry policy: bail immediately on 4xx (the client can't fix it by
 * retrying). Keep the single retry for 5xx / network-level failures.
 */
function retryPolicy(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 1;
}

export function QueryProvider({ children }: { children: React.ReactNode }): React.ReactElement {
  const t = useTranslations('common.errors');

  const [client] = useState(() => {
    function surfaceError(error: unknown, silent: boolean): void {
      if (silent) return;
      if (!(error instanceof ApiError)) {
        toast.error(t('generic'));
        return;
      }
      if (SILENT_CODES.has(error.code)) return;
      // Auth outage: one toast however many queries fail (fixed id). It is
      // not UNAUTHENTICATED, so the user stays signed in.
      if (error.code === AUTH_UNAVAILABLE) {
        toast.error(t('AUTH_UNAVAILABLE'), { id: AUTH_UNAVAILABLE_TOAST_ID });
        return;
      }
      // When the browser is offline, NetworkStatusBanner already shows
      // a persistent top banner. Suppress the toast so we don't stack
      // two signals for the same condition.
      if (
        error.code === NETWORK_ERROR &&
        typeof navigator !== 'undefined' &&
        navigator.onLine === false
      ) {
        return;
      }
      // API unreachable while online: one toast however many queries fail.
      if (error.code === NETWORK_ERROR) {
        toast.error(t(NETWORK_ERROR), { id: NETWORK_ERROR_TOAST_ID });
        return;
      }
      const key: KnownErrorKey = KNOWN_CODES.has(error.code)
        ? (error.code as KnownErrorKey)
        : 'generic';
      toast.error(t(key));
    }

    return new QueryClient({
      defaultOptions: {
        queries: {
          staleTime: DEFAULT_STALE_TIME_MS,
          retry: retryPolicy,
          refetchOnWindowFocus: false,
        },
        mutations: {
          retry: 0,
        },
      },
      queryCache: new QueryCache({
        onError: (error, query) => {
          surfaceError(error, query.meta?.['silent'] === true);
        },
      }),
      mutationCache: new MutationCache({
        onError: (error, _vars, _ctx, mutation) => {
          surfaceError(error, mutation.meta?.['silent'] === true);
        },
      }),
    });
  });

  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}
