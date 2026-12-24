import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type JsonBodyType } from 'msw';
import { act, renderHook, waitFor } from '@testing-library/react';
import { type ReactNode } from 'react';
import { describe, expect, it, vi, type Mock } from 'vitest';

import { costsKeys } from '@/features/costs/hooks/costs-keys';
import {
  useQuickCostEntry,
  type QuickCostEntry,
  type QuickCostEntryArgs,
  type QuickCostEntryMode,
  type QuickCostSubmitResult,
} from '@/features/costs/hooks/use-quick-cost-entry';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

import { problemApiError, validationApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { HttpResponse, http, server } from '../../../helpers/msw';

// The entry controller turns every quick-cost answer into a result the caller
// branches on (it never rejects), keeps the 409 conflict with the exact target
// that raised it, and resolves it by a detach retry or an amount-only profile
// update. The clear always asks first.

const ORG_ID = '00000000-0000-0000-0000-000000000099';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const VARIANT_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const SECOND_VARIANT_ID = 'cccccccc-cccc-cccc-cccc-cccccccccccc';
const OTHER_VARIANT_ID = 'dddddddd-dddd-dddd-dddd-dddddddddddd';
const PROFILE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SECOND_PROFILE_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const API = `http://localhost:3001/v1/organizations/${ORG_ID}`;
const QUICK_COSTS_URL = `${API}/quick-costs`;
const CLEAR_URL = `${API}/quick-costs/clear`;
const PROFILE_URL = `${API}/cost-profiles/${PROFILE_ID}`;
const IMPACT_URL = `${API}/stores/${STORE_ID}/live-performance/today-order-impact`;

const AMOUNT = '150.00';
const VAT_RATE = 10;
const CHANGED_COUNT = 2;
const CONFLICT_STATUS = 409;
const VALIDATION_STATUS = 422;
const BUSY_STATUS = 503;

const ZERO_IMPACT: TodayOrderImpact = {
  businessDate: '2026-01-01',
  changedOrderCount: 0,
  uncalculableOrderCount: 0,
  recalculatedOrderCount: 0,
  linkedProductCount: 0,
  linkedVariantCount: 0,
  linkedNotOnSaleVariantCount: 0,
  otherProductCount: 0,
  sharedAcrossProducts: false,
  otherProducts: [],
};

const VAT_REQUIRED_PROBLEM = validationApiError([
  { field: 'vatRate', code: 'QUICK_COST_VAT_RATE_REQUIRED' },
]).problem;

function conflictProblem(meta: Readonly<Record<string, unknown>>): JsonBodyType {
  return problemApiError(CONFLICT_STATUS, 'QUICK_COST_PURCHASE_PROFILE_CONFLICT', meta).problem;
}

function makeClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: 60_000, staleTime: 0 },
      mutations: { retry: false },
    },
  });
}

function renderEntry(
  overrides: Partial<QuickCostEntryArgs> = {},
  client: QueryClient = makeClient(),
): {
  result: { current: QuickCostEntry };
  rerender: (props: QuickCostEntryArgs) => void;
  onChanged: Mock<() => void>;
} {
  const onChanged = vi.fn<() => void>();
  const initialProps: QuickCostEntryArgs = {
    orgId: ORG_ID,
    storeId: STORE_ID,
    mode: 'SINGLE',
    variantIds: [VARIANT_ID],
    onChanged,
    ...overrides,
  };
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  }
  const { result, rerender } = renderHook((props: QuickCostEntryArgs) => useQuickCostEntry(props), {
    wrapper: Wrapper,
    initialProps,
  });
  return { result, rerender, onChanged };
}

// Answers every PUT the same way and records the bodies.
function answerPut(status: number, body: JsonBodyType): unknown[] {
  const bodies: unknown[] = [];
  server.use(
    http.put(QUICK_COSTS_URL, async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json(body, { status });
    }),
  );
  return bodies;
}

// The first PUT (no detach) answers the conflict; a detach retry answers `retry`.
function answerConflictThen(
  meta: Readonly<Record<string, unknown>>,
  retry: { status: number; body: JsonBodyType },
): unknown[] {
  const bodies: unknown[] = [];
  server.use(
    http.put(QUICK_COSTS_URL, async ({ request }) => {
      const body: unknown = await request.json();
      bodies.push(body);
      const detach =
        typeof body === 'object' &&
        body !== null &&
        'detachPurchaseProfiles' in body &&
        body.detachPurchaseProfiles === true;
      if (!detach) return HttpResponse.json(conflictProblem(meta), { status: CONFLICT_STATUS });
      return HttpResponse.json(retry.body, { status: retry.status });
    }),
  );
  return bodies;
}

const SAVED_RESPONSE = { changedVariantCount: CHANGED_COUNT, bufferEntriesPromoted: 0 };

async function submit(
  entry: { current: QuickCostEntry },
  input: { amountGross: string; vatRate?: number } = { amountGross: AMOUNT },
  options?: { detachedProfileIds?: readonly string[] },
): Promise<QuickCostSubmitResult> {
  let result: QuickCostSubmitResult = { status: 'FAILED' };
  await act(async () => {
    result = await entry.current.submit(input, options);
  });
  return result;
}

async function resolveOnlyThese(entry: {
  current: QuickCostEntry;
}): Promise<QuickCostSubmitResult> {
  let result: QuickCostSubmitResult = { status: 'FAILED' };
  await act(async () => {
    result = await entry.current.resolveWithOnlyTheseProducts();
  });
  return result;
}

describe('useQuickCostEntry submit', () => {
  it('a 200 returns SAVED with the changed count and calls onChanged once', async () => {
    const bodies = answerPut(200, SAVED_RESPONSE);
    const { result, onChanged } = renderEntry();

    const outcome = await submit(result);

    expect(outcome).toEqual({ status: 'SAVED', changedVariantCount: CHANGED_COUNT });
    expect(onChanged).toHaveBeenCalledTimes(1);
    expect(bodies).toEqual([
      {
        target: { kind: 'VARIANTS', variantIds: [VARIANT_ID] },
        amountGross: AMOUNT,
        detachPurchaseProfiles: false,
      },
    ]);
    expect(result.current.conflictState).toBeNull();
  });

  it('onSet receives the server changedVariantCount and onChanged still fires', async () => {
    answerPut(200, SAVED_RESPONSE);
    const calls: string[] = [];
    const onSet = vi.fn((count: number) => {
      calls.push(`onSet:${String(count)}`);
    });
    const onChanged = vi.fn(() => {
      calls.push('onChanged');
    });
    const { result } = renderEntry({ onSet, onChanged });

    await submit(result);

    expect(onSet).toHaveBeenCalledTimes(1);
    expect(onSet).toHaveBeenCalledWith(CHANGED_COUNT);
    expect(onChanged).toHaveBeenCalledTimes(1);
    // onSet runs first, so a caller that closes on onChanged has already announced the count.
    expect(calls).toEqual([`onSet:${String(CHANGED_COUNT)}`, 'onChanged']);
  });

  it('in PRODUCT mode the request target is still a VARIANTS target with the given ids', async () => {
    const bodies = answerPut(200, SAVED_RESPONSE);
    const { result } = renderEntry({
      mode: 'PRODUCT',
      variantIds: [VARIANT_ID, SECOND_VARIANT_ID],
    });

    await submit(result);

    expect(bodies).toEqual([
      {
        target: { kind: 'VARIANTS', variantIds: [VARIANT_ID, SECOND_VARIANT_ID] },
        amountGross: AMOUNT,
        detachPurchaseProfiles: false,
      },
    ]);
  });

  it('submit with detachedProfileIds sends detachPurchaseProfiles true', async () => {
    const bodies = answerPut(200, SAVED_RESPONSE);
    const { result } = renderEntry();

    await submit(
      result,
      { amountGross: AMOUNT, vatRate: VAT_RATE },
      { detachedProfileIds: [PROFILE_ID] },
    );

    expect(bodies).toEqual([
      {
        target: { kind: 'VARIANTS', variantIds: [VARIANT_ID] },
        amountGross: AMOUNT,
        vatRate: VAT_RATE,
        detachPurchaseProfiles: true,
      },
    ]);
  });

  it('a 422 VAT refusal returns VAT_REQUIRED with detachedProfileIds null', async () => {
    answerPut(VALIDATION_STATUS, VAT_REQUIRED_PROBLEM);
    const { result, onChanged } = renderEntry();

    const outcome = await submit(result);

    expect(outcome).toEqual({ status: 'VAT_REQUIRED', detachedProfileIds: null });
    expect(onChanged).not.toHaveBeenCalled();
    expect(result.current.conflictState).toBeNull();
  });

  it('a 422 amount refusal returns INVALID with its code', async () => {
    answerPut(
      VALIDATION_STATUS,
      validationApiError([{ field: 'amountGross', code: 'AMOUNT_INVALID_FORMAT' }]).problem,
    );
    const { result } = renderEntry();

    const outcome = await submit(result);

    expect(outcome).toEqual({ status: 'INVALID', code: 'AMOUNT_INVALID_FORMAT' });
  });

  it('a 503 returns FAILED and does not reject', async () => {
    answerPut(BUSY_STATUS, problemApiError(BUSY_STATUS, 'COST_WRITE_BUSY').problem);
    const { result, onChanged } = renderEntry();

    const outcome = await submit(result);

    expect(outcome).toEqual({ status: 'FAILED' });
    expect(onChanged).not.toHaveBeenCalled();
    expect(result.current.conflictState).toBeNull();
  });

  it('a second submit while the first is in flight returns FAILED without a request', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let requests = 0;
    server.use(
      http.put(QUICK_COSTS_URL, async () => {
        requests += 1;
        await gate;
        return HttpResponse.json(SAVED_RESPONSE);
      }),
    );
    const { result } = renderEntry();

    let first: Promise<QuickCostSubmitResult> = Promise.resolve({ status: 'FAILED' });
    act(() => {
      first = result.current.submit({ amountGross: AMOUNT });
    });
    await waitFor(() => expect(result.current.isBusy).toBe(true));

    const second = await submit(result);
    expect(second).toEqual({ status: 'FAILED' });

    release();
    await act(async () => {
      await first;
    });
    expect(requests).toBe(1);
  });
});

describe('useQuickCostEntry conflict', () => {
  const CASES: {
    name: string;
    mode: QuickCostEntryMode;
    meta: Record<string, unknown>;
    canUpdateProfile: boolean;
  }[] = [
    {
      name: 'SINGLE with one profile id',
      mode: 'SINGLE',
      meta: { profileIds: [PROFILE_ID], allLinksSingleQuantity: true },
      canUpdateProfile: true,
    },
    {
      name: 'SINGLE with a quantity above 1',
      mode: 'SINGLE',
      meta: { profileIds: [PROFILE_ID], allLinksSingleQuantity: false },
      canUpdateProfile: false,
    },
    {
      name: 'SINGLE without the quantity flag',
      mode: 'SINGLE',
      meta: { profileIds: [PROFILE_ID] },
      canUpdateProfile: false,
    },
    {
      name: 'SINGLE with two profile ids',
      mode: 'SINGLE',
      meta: { profileIds: [PROFILE_ID, SECOND_PROFILE_ID], allLinksSingleQuantity: true },
      canUpdateProfile: false,
    },
    {
      name: 'BULK with one profile id',
      mode: 'BULK',
      meta: {
        profileIds: [PROFILE_ID],
        conflictingVariantCount: 1,
        targetVariantCount: 1,
        allLinksSingleQuantity: true,
      },
      canUpdateProfile: false,
    },
    {
      name: 'PRODUCT without counts',
      mode: 'PRODUCT',
      meta: { profileIds: [PROFILE_ID], allLinksSingleQuantity: true },
      canUpdateProfile: false,
    },
    {
      name: 'PRODUCT with differing counts',
      mode: 'PRODUCT',
      meta: {
        profileIds: [PROFILE_ID],
        conflictingVariantCount: 1,
        targetVariantCount: 2,
        allLinksSingleQuantity: true,
      },
      canUpdateProfile: false,
    },
    {
      name: 'PRODUCT with equal counts',
      mode: 'PRODUCT',
      meta: {
        profileIds: [PROFILE_ID],
        conflictingVariantCount: 2,
        targetVariantCount: 2,
        allLinksSingleQuantity: true,
      },
      canUpdateProfile: true,
    },
    {
      name: 'PRODUCT with a quantity above 1',
      mode: 'PRODUCT',
      meta: {
        profileIds: [PROFILE_ID],
        conflictingVariantCount: 2,
        targetVariantCount: 2,
        allLinksSingleQuantity: false,
      },
      canUpdateProfile: false,
    },
    {
      name: 'PRODUCT without the quantity flag',
      mode: 'PRODUCT',
      meta: { profileIds: [PROFILE_ID], conflictingVariantCount: 2, targetVariantCount: 2 },
      canUpdateProfile: false,
    },
  ];

  it.each(CASES)('$name: CONFLICT, canUpdateProfile $canUpdateProfile', async (testCase) => {
    answerPut(CONFLICT_STATUS, conflictProblem(testCase.meta));
    const { result, onChanged } = renderEntry({
      mode: testCase.mode,
      variantIds: [VARIANT_ID, SECOND_VARIANT_ID],
    });

    const outcome = await submit(result, { amountGross: AMOUNT, vatRate: VAT_RATE });

    expect(outcome).toEqual({ status: 'CONFLICT' });
    expect(onChanged).not.toHaveBeenCalled();
    expect(result.current.conflictState).toMatchObject({
      input: { amountGross: AMOUNT, vatRate: VAT_RATE },
      target: { kind: 'VARIANTS', variantIds: [VARIANT_ID, SECOND_VARIANT_ID] },
      cacheVariantIds: [VARIANT_ID, SECOND_VARIANT_ID],
      canUpdateProfile: testCase.canUpdateProfile,
    });
  });

  it('the retry writes the target that raised the conflict, even after a rerender with other ids', async () => {
    const bodies = answerConflictThen(
      { profileIds: [PROFILE_ID] },
      { status: 200, body: SAVED_RESPONSE },
    );
    const { result, rerender, onChanged } = renderEntry();
    await submit(result, { amountGross: AMOUNT, vatRate: VAT_RATE });

    rerender({
      orgId: ORG_ID,
      storeId: STORE_ID,
      mode: 'SINGLE',
      variantIds: [OTHER_VARIANT_ID],
      onChanged,
    });
    const outcome = await resolveOnlyThese(result);

    expect(outcome).toEqual({ status: 'SAVED', changedVariantCount: CHANGED_COUNT });
    expect(bodies[1]).toEqual({
      target: { kind: 'VARIANTS', variantIds: [VARIANT_ID] },
      amountGross: AMOUNT,
      vatRate: VAT_RATE,
      detachPurchaseProfiles: true,
    });
    expect(result.current.conflictState).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('write to all reports its changed count through onSet', async () => {
    answerConflictThen(
      { profileIds: [PROFILE_ID], conflictingVariantCount: 1, targetVariantCount: 2 },
      { status: 200, body: SAVED_RESPONSE },
    );
    const onSet = vi.fn<(count: number) => void>();
    const { result } = renderEntry({
      mode: 'BULK',
      variantIds: [VARIANT_ID, SECOND_VARIANT_ID],
      onSet,
    });

    await submit(result, { amountGross: AMOUNT, vatRate: VAT_RATE });
    // The 409 is not a write: nothing is reported yet.
    expect(onSet).not.toHaveBeenCalled();

    const outcome = await resolveOnlyThese(result);

    expect(outcome).toEqual({ status: 'SAVED', changedVariantCount: CHANGED_COUNT });
    expect(onSet).toHaveBeenCalledTimes(1);
    expect(onSet).toHaveBeenCalledWith(CHANGED_COUNT);
  });

  it('the detach retry refreshes the profile lists', async () => {
    answerConflictThen({ profileIds: [PROFILE_ID] }, { status: 200, body: SAVED_RESPONSE });
    const client = makeClient();
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const { result } = renderEntry({}, client);
    await submit(result);

    await resolveOnlyThese(result);

    expect(invalidate).toHaveBeenCalledWith({ queryKey: costsKeys.profiles(ORG_ID) });
  });

  it.each<QuickCostEntryMode>(['SINGLE', 'PRODUCT', 'BULK'])(
    '%s: a VAT refusal of the retry returns VAT_REQUIRED with the conflict ids and clears the conflict',
    async (mode) => {
      const conflictIds = [PROFILE_ID, SECOND_PROFILE_ID];
      answerConflictThen(
        { profileIds: conflictIds },
        { status: VALIDATION_STATUS, body: VAT_REQUIRED_PROBLEM },
      );
      const { result } = renderEntry({ mode });
      await submit(result);
      expect(result.current.conflictState).not.toBeNull();

      const outcome = await resolveOnlyThese(result);

      expect(outcome).toEqual({ status: 'VAT_REQUIRED', detachedProfileIds: conflictIds });
      expect(result.current.conflictState).toBeNull();
    },
  );

  it('a failed retry keeps the conflict', async () => {
    answerConflictThen(
      { profileIds: [PROFILE_ID] },
      { status: BUSY_STATUS, body: problemApiError(BUSY_STATUS, 'COST_WRITE_BUSY').problem },
    );
    const { result } = renderEntry();
    await submit(result);

    const outcome = await resolveOnlyThese(result);

    expect(outcome).toEqual({ status: 'FAILED' });
    expect(result.current.conflictState).not.toBeNull();
  });

  it('resolveWithProfileUpdate PATCHes the profile with the amount only', async () => {
    answerPut(
      CONFLICT_STATUS,
      conflictProblem({ profileIds: [PROFILE_ID], allLinksSingleQuantity: true }),
    );
    const patchBodies: unknown[] = [];
    server.use(
      http.patch(PROFILE_URL, async ({ request }) => {
        patchBodies.push(await request.json());
        return HttpResponse.json(makeCostProfile({ id: PROFILE_ID, organizationId: ORG_ID }));
      }),
    );
    const { result, onChanged } = renderEntry();
    await submit(result, { amountGross: AMOUNT, vatRate: VAT_RATE });

    let updated: boolean | undefined;
    await act(async () => {
      updated = await result.current.resolveWithProfileUpdate();
    });

    expect(updated).toBe(true);
    expect(patchBodies).toEqual([{ amountGross: AMOUNT }]);
    expect(result.current.conflictState).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('resolveWithProfileUpdate sends nothing when a link has a quantity above 1', async () => {
    answerPut(
      CONFLICT_STATUS,
      conflictProblem({ profileIds: [PROFILE_ID], allLinksSingleQuantity: false }),
    );
    const patchBodies: unknown[] = [];
    server.use(
      http.patch(PROFILE_URL, async ({ request }) => {
        patchBodies.push(await request.json());
        return HttpResponse.json(makeCostProfile({ id: PROFILE_ID, organizationId: ORG_ID }));
      }),
    );
    const { result, onChanged } = renderEntry();
    await submit(result);

    let updated: boolean | undefined;
    await act(async () => {
      updated = await result.current.resolveWithProfileUpdate();
    });

    expect(updated).toBe(false);
    expect(patchBodies).toHaveLength(0);
    expect(result.current.conflictState).not.toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('a failed profile update keeps the conflict', async () => {
    answerPut(
      CONFLICT_STATUS,
      conflictProblem({ profileIds: [PROFILE_ID], allLinksSingleQuantity: true }),
    );
    let patches = 0;
    server.use(
      http.patch(PROFILE_URL, () => {
        patches += 1;
        return HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 });
      }),
    );
    const { result, onChanged } = renderEntry();
    await submit(result);

    let updated: boolean | undefined;
    await act(async () => {
      updated = await result.current.resolveWithProfileUpdate();
    });

    // The request went out and failed: a false without a request would prove nothing here.
    expect(patches).toBe(1);
    expect(updated).toBe(false);
    expect(result.current.conflictState).not.toBeNull();
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('resolveWithProfileUpdate returns false and sends nothing without a conflict', async () => {
    const patchBodies: unknown[] = [];
    server.use(
      http.patch(PROFILE_URL, async ({ request }) => {
        patchBodies.push(await request.json());
        return HttpResponse.json(makeCostProfile({ id: PROFILE_ID, organizationId: ORG_ID }));
      }),
    );
    const { result, onChanged } = renderEntry();

    let updated: boolean | undefined;
    await act(async () => {
      updated = await result.current.resolveWithProfileUpdate();
    });

    expect(updated).toBe(false);
    expect(patchBodies).toHaveLength(0);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('dismissConflict drops the conflict without a request', async () => {
    const bodies = answerPut(CONFLICT_STATUS, conflictProblem({ profileIds: [PROFILE_ID] }));
    const { result } = renderEntry();
    await submit(result);

    act(() => {
      result.current.dismissConflict();
    });

    expect(result.current.conflictState).toBeNull();
    expect(bodies).toHaveLength(1);
  });
});

describe('useQuickCostEntry clear', () => {
  it('always opens the confirm, also with zero impact, and clears only on confirm', async () => {
    const previewBodies: unknown[] = [];
    const clearBodies: unknown[] = [];
    server.use(
      http.post(IMPACT_URL, async ({ request }) => {
        previewBodies.push(await request.json());
        return HttpResponse.json(ZERO_IMPACT);
      }),
      http.post(CLEAR_URL, async ({ request }) => {
        clearBodies.push(await request.json());
        return HttpResponse.json({ clearedVariantCount: 1 });
      }),
    );
    const { result, onChanged } = renderEntry();

    await act(async () => {
      await result.current.clear();
    });

    expect(result.current.clearGate.pending).toEqual({
      change: { kind: 'QUICK_COST_CLEAR', variantIds: [VARIANT_ID] },
      preview: { status: 'ready', impact: ZERO_IMPACT },
    });
    expect(previewBodies).toEqual([{ kind: 'QUICK_COST_CLEAR', variantIds: [VARIANT_ID] }]);
    expect(clearBodies).toHaveLength(0);
    expect(result.current.isBusy).toBe(true);

    await act(async () => {
      await result.current.clearGate.confirm();
    });

    expect(clearBodies).toEqual([{ target: { kind: 'VARIANTS', variantIds: [VARIANT_ID] } }]);
    expect(result.current.clearGate.pending).toBeNull();
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it('the confirm is open while the preview still loads', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(IMPACT_URL, async () => {
        await gate;
        return HttpResponse.json(ZERO_IMPACT);
      }),
    );
    const { result } = renderEntry();

    let clearing: Promise<void> = Promise.resolve();
    act(() => {
      clearing = result.current.clear();
    });

    expect(result.current.clearGate.pending?.preview).toEqual({ status: 'loading' });
    expect(result.current.clearGate.isChecking).toBe(false);

    release();
    await act(async () => {
      await clearing;
    });
    expect(result.current.clearGate.pending?.preview.status).toBe('ready');
  });
});
