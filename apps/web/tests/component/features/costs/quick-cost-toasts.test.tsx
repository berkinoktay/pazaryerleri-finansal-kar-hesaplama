import { render, renderHook, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NextIntlClientProvider, createTranslator } from 'next-intl';
import { type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { QuickCostConflictDialog } from '@/features/costs/components/quick-cost-conflict-dialog';
import { useQuickCostEntry } from '@/features/costs/hooks/use-quick-cost-entry';
import {
  useSetQuickCost,
  type UseSetQuickCostVariables,
} from '@/features/costs/hooks/use-set-quick-cost';
import { QueryProvider } from '@/providers/query-provider';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { HttpResponse, http, server } from '../../../helpers/msw';

// The quick-cost set runs under the real global error pipeline: its 409 purchase
// profile conflict is answered by the entry's own dialog, so the pipeline stays
// silent; any other refusal (here the busy lock) keeps the global toast.

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: toastError, success: vi.fn() } }));

const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const VARIANT_ID = '00000000-0000-0000-0000-0000000000b1';
const PROFILE_ID = '00000000-0000-0000-0000-0000000000c1';
const QUICK_COSTS_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/quick-costs`;
const PROFILE_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`;
const CONFLICT_STATUS = 409;
const BUSY_STATUS = 503;
const SUBMIT_LABEL = 'submit-quick-cost';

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

// Submits through the entry and mounts the conflict dialog only while a conflict
// is held, as every quick-cost owner does.
function EntryHarness() {
  const entry = useQuickCostEntry({
    orgId: ORG_ID,
    storeId: STORE_ID,
    mode: 'SINGLE',
    variantIds: [VARIANT_ID],
  });
  return (
    <>
      <button type="button" onClick={() => void entry.submit({ amountGross: '150.00' })}>
        {SUBMIT_LABEL}
      </button>
      {entry.conflictState !== null ? (
        <QuickCostConflictDialog
          orgId={ORG_ID}
          storeId={STORE_ID}
          entry={entry}
          mode="SINGLE"
          originVariantId={VARIANT_ID}
          onVatRequired={() => {}}
        />
      ) : null}
    </>
  );
}

describe('quick-cost entry under the global toast pipeline', () => {
  it('a 409 purchase profile conflict opens the dialog and raises no toast', async () => {
    answerPut(CONFLICT_STATUS, 'QUICK_COST_PURCHASE_PROFILE_CONFLICT', {
      profileIds: [PROFILE_ID],
      allLinksSingleQuantity: true,
    });
    // The dialog loads the one profile it offers to update; a failing read would
    // toast for an unrelated reason.
    server.use(
      http.get(PROFILE_URL, () =>
        HttpResponse.json(makeCostProfile({ id: PROFILE_ID, organizationId: ORG_ID })),
      ),
    );
    const user = userEvent.setup();
    render(<EntryHarness />, { wrapper });

    await user.click(screen.getByRole('button', { name: SUBMIT_LABEL }));

    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(toastError).not.toHaveBeenCalled();
  });

  it('a 503 COST_WRITE_BUSY toasts once and opens no dialog', async () => {
    answerPut(BUSY_STATUS, 'COST_WRITE_BUSY');
    const user = userEvent.setup();
    render(<EntryHarness />, { wrapper });

    await user.click(screen.getByRole('button', { name: SUBMIT_LABEL }));

    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1));
    expect(toastError).toHaveBeenCalledWith(tCommon('errors.COST_WRITE_BUSY'));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
