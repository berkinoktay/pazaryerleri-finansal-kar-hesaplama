import { renderHook, waitFor } from '@testing-library/react';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import { type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  useSetQuickCost,
  type UseSetQuickCostVariables,
} from '@/features/costs/hooks/use-set-quick-cost';
import { QueryProvider } from '@/providers/query-provider';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { HttpResponse, http, server } from '../../../helpers/msw';

// The quick-cost set runs under the real global error pipeline: its 409 purchase
// profile conflict is answered by the entry's own dialog, so the pipeline stays
// silent; any other refusal (here the busy lock) keeps the global toast.

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }));

const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const VARIANT_ID = '00000000-0000-0000-0000-0000000000b1';
const PROFILE_ID = '00000000-0000-0000-0000-0000000000c1';
const QUICK_COSTS_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/quick-costs`;
const CONFLICT_STATUS = 409;
const BUSY_STATUS = 503;

const VARIABLES: UseSetQuickCostVariables = {
  orgId: ORG_ID,
  target: { kind: 'VARIANTS', variantIds: [VARIANT_ID] },
  amountGross: '150.00',
  detachPurchaseProfiles: false,
  cacheVariantIds: [VARIANT_ID],
};

function wrapper({ children }: { children: ReactNode }) {
  return (
    <NextIntlClientProvider messages={trMessages} locale="tr">
      <QueryProvider>{children}</QueryProvider>
    </NextIntlClientProvider>
  );
}

function answerPut(status: number, code: string, meta?: Readonly<Record<string, unknown>>): void {
  const problem = problemApiError(status, code, meta).problem;
  server.use(http.put(QUICK_COSTS_URL, () => HttpResponse.json(problem, { status })));
}

beforeEach(() => {
  toastError.mockReset();
});

describe('quick-cost set errors under the global toast pipeline', () => {
  it('a 409 purchase profile conflict raises no toast', async () => {
    answerPut(CONFLICT_STATUS, 'QUICK_COST_PURCHASE_PROFILE_CONFLICT', {
      profileIds: [PROFILE_ID],
    });
    const { result } = renderHook(() => useSetQuickCost(), { wrapper });

    result.current.mutate(VARIABLES);
    await waitFor(() => expect(result.current.isError).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(toastError).not.toHaveBeenCalled();
  });

  it('a 503 COST_WRITE_BUSY toasts its message once', async () => {
    answerPut(BUSY_STATUS, 'COST_WRITE_BUSY');
    const { result } = renderHook(() => useSetQuickCost(), { wrapper });

    result.current.mutate(VARIABLES);
    await waitFor(() => expect(result.current.isError).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith(tCommon('errors.COST_WRITE_BUSY'));
  });
});
