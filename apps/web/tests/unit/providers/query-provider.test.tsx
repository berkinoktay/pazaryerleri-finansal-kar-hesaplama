import { useMutation, useQuery } from '@tanstack/react-query';
import { NextIntlClientProvider } from 'next-intl';
import { renderHook, waitFor } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach } from 'vitest';

import { UPLOAD_QUOTA_LIMITS } from '@pazarsync/utils';

import { QueryProvider } from '@/providers/query-provider';
import { ApiError } from '@/lib/api-error';

import trMessages from '../../../messages/tr.json';
import { problemApiError } from '../../helpers/api-error';

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));

/**
 * The workbook conflicts the API answers as a 409, each under its own code, that the global
 * toast owns. `UPLOAD_QUOTA_EXCEEDED` is not here: the upload dialog shows it inline.
 */
const WORKBOOK_CONFLICT_CODES = [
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
] as const;

const CONFLICT_STATUS = 409;
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }));

function wrapper({ children }: { children: React.ReactNode }) {
  return (
    <NextIntlClientProvider messages={trMessages} locale="tr">
      <QueryProvider>{children}</QueryProvider>
    </NextIntlClientProvider>
  );
}

function makeError(code: string, status = 500): ApiError {
  return new ApiError(status, code, `${code} detail`, {
    type: 'https://api.pazarsync.com/errors/test',
    title: code,
    status,
    code,
    detail: `${code} detail`,
  });
}

beforeEach(() => {
  toastError.mockReset();
});

describe('QueryProvider', () => {
  it('toasts the Turkish message for the ApiError code on unhandled query errors', async () => {
    renderHook(
      () =>
        useQuery({
          queryKey: ['test', 'fail'],
          queryFn: () => {
            throw makeError('NOT_FOUND', 404);
          },
          retry: false,
        }),
      { wrapper },
    );

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError).toHaveBeenCalledWith('Aradığın kaynağı bulamadık.');
  });

  it('does NOT toast when meta.silent is set', async () => {
    renderHook(
      () =>
        useQuery({
          queryKey: ['test', 'silent'],
          queryFn: () => {
            throw makeError('INTERNAL_ERROR');
          },
          retry: false,
          meta: { silent: true },
        }),
      { wrapper },
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('does NOT toast VALIDATION_ERROR (forms handle inline)', async () => {
    renderHook(
      () =>
        useQuery({
          queryKey: ['test', 'validation'],
          queryFn: () => {
            throw makeError('VALIDATION_ERROR', 422);
          },
          retry: false,
        }),
      { wrapper },
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('does NOT toast UPLOAD_QUOTA_EXCEEDED (the upload dialog shows it inline)', async () => {
    const { result } = renderHook(
      () =>
        useMutation({
          mutationFn: () =>
            Promise.reject(
              problemApiError(CONFLICT_STATUS, 'UPLOAD_QUOTA_EXCEEDED', {
                limit: UPLOAD_QUOTA_LIMITS.LISTS,
                maxLists: 50,
              }),
            ),
        }),
      { wrapper },
    );
    result.current.mutate();

    await waitFor(() => expect(result.current.isError).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('does NOT toast QUICK_COST_PURCHASE_PROFILE_CONFLICT (the quick cost entry opens its conflict dialog)', async () => {
    const { result } = renderHook(
      () =>
        useMutation({
          mutationFn: () =>
            Promise.reject(
              problemApiError(CONFLICT_STATUS, 'QUICK_COST_PURCHASE_PROFILE_CONFLICT', {
                profileIds: ['00000000-0000-0000-0000-0000000000c1'],
              }),
            ),
        }),
      { wrapper },
    );
    result.current.mutate();

    await waitFor(() => expect(result.current.isError).toBe(true));
    await new Promise((r) => setTimeout(r, 20));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('does NOT toast UNAUTHENTICATED (SessionExpiredHandler owns this)', async () => {
    renderHook(
      () =>
        useQuery({
          queryKey: ['test', 'auth'],
          queryFn: () => {
            throw makeError('UNAUTHENTICATED', 401);
          },
          retry: false,
        }),
      { wrapper },
    );

    await new Promise((r) => setTimeout(r, 20));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('does NOT toast NETWORK_ERROR while the browser is offline (NetworkStatusBanner owns this)', async () => {
    Object.defineProperty(globalThis.navigator, 'onLine', {
      configurable: true,
      get: () => false,
    });

    try {
      renderHook(
        () =>
          useQuery({
            queryKey: ['test', 'offline-network-error'],
            queryFn: () => {
              throw makeError('NETWORK_ERROR', 0);
            },
            retry: false,
          }),
        { wrapper },
      );

      await new Promise((r) => setTimeout(r, 20));
      expect(toastError).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(globalThis.navigator, 'onLine', {
        configurable: true,
        get: () => true,
      });
    }
  });

  it('DOES toast NETWORK_ERROR while the browser is online (genuine transport failure)', async () => {
    renderHook(
      () =>
        useQuery({
          queryKey: ['test', 'online-network-error'],
          queryFn: () => {
            throw makeError('NETWORK_ERROR', 0);
          },
          retry: false,
        }),
      { wrapper },
    );

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError).toHaveBeenCalledWith(trMessages.common.errors.NETWORK_ERROR, {
      id: 'network-error',
    });
  });

  it('toasts NETWORK_ERROR with the fixed toast id for every failing query while online', async () => {
    renderHook(
      () => {
        useQuery({
          queryKey: ['test', 'network-error', 'first'],
          queryFn: () => {
            throw makeError('NETWORK_ERROR', 0);
          },
          retry: false,
        });
        useQuery({
          queryKey: ['test', 'network-error', 'second'],
          queryFn: () => {
            throw makeError('NETWORK_ERROR', 0);
          },
          retry: false,
        });
      },
      { wrapper },
    );

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(2));
    expect(toastError).toHaveBeenNthCalledWith(1, trMessages.common.errors.NETWORK_ERROR, {
      id: 'network-error',
    });
    expect(toastError).toHaveBeenNthCalledWith(2, trMessages.common.errors.NETWORK_ERROR, {
      id: 'network-error',
    });
  });

  it.each(WORKBOOK_CONFLICT_CODES)(
    'toasts the message of the workbook conflict %s once for a rejected mutation',
    async (code) => {
      const { result } = renderHook(
        () =>
          useMutation({
            mutationFn: () => Promise.reject(problemApiError(CONFLICT_STATUS, code)),
          }),
        { wrapper },
      );
      result.current.mutate();

      await waitFor(() => expect(toastError).toHaveBeenCalled());
      expect(toastError).toHaveBeenCalledTimes(1);
      expect(toastError).toHaveBeenCalledWith(trMessages.common.errors[code]);
    },
  );

  it('toasts AUTH_UNAVAILABLE with the fixed toast id for every failing query', async () => {
    renderHook(
      () => {
        useQuery({
          queryKey: ['test', 'auth-unavailable', 'first'],
          queryFn: () => {
            throw makeError('AUTH_UNAVAILABLE', 503);
          },
          retry: false,
        });
        useQuery({
          queryKey: ['test', 'auth-unavailable', 'second'],
          queryFn: () => {
            throw makeError('AUTH_UNAVAILABLE', 503);
          },
          retry: false,
        });
      },
      { wrapper },
    );

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(2));
    expect(toastError).toHaveBeenNthCalledWith(1, trMessages.common.errors.AUTH_UNAVAILABLE, {
      id: 'auth-unavailable',
    });
    expect(toastError).toHaveBeenNthCalledWith(2, trMessages.common.errors.AUTH_UNAVAILABLE, {
      id: 'auth-unavailable',
    });
  });

  it('retries an AUTH_UNAVAILABLE query once, then toasts with the fixed id', async () => {
    const queryFn = vi.fn(() => Promise.reject(makeError('AUTH_UNAVAILABLE', 503)));
    const { result } = renderHook(
      () =>
        useQuery({
          queryKey: ['test', 'auth-unavailable', 'retry'],
          queryFn,
          retryDelay: 1,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(trMessages.common.errors.AUTH_UNAVAILABLE, {
      id: 'auth-unavailable',
    });
  });

  it('shows no toast when the single retry succeeds', async () => {
    const queryFn = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(makeError('AUTH_UNAVAILABLE', 503))
      .mockResolvedValue('ok');
    const { result } = renderHook(
      () =>
        useQuery({
          queryKey: ['test', 'auth-unavailable', 'recovered'],
          queryFn,
          retryDelay: 1,
        }),
      { wrapper },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('toasts the generic message for a 409 code it does not know', async () => {
    const { result } = renderHook(
      () =>
        useMutation({
          mutationFn: () =>
            Promise.reject(problemApiError(CONFLICT_STATUS, 'SOME_FUTURE_CONFLICT')),
        }),
      { wrapper },
    );
    result.current.mutate();

    await waitFor(() => expect(toastError).toHaveBeenCalled());
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(trMessages.common.errors.generic);
  });
});
