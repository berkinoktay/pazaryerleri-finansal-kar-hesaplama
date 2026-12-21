import { QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ApiError } from '@/lib/api-error';
import {
  previewTodayOrderImpact,
  type TodayOrderImpact,
  type TodayOrderImpactChange,
} from '@/lib/today-order-impact/today-order-impact.api';
import { useTodayOrderImpact } from '@/lib/today-order-impact/use-today-order-impact';
import {
  shouldAskBeforeAction,
  type TodayImpactPolicy,
  type TodayImpactPreview,
  type TodayImpactRunResult,
  useTodayImpactGate,
} from '@/lib/today-order-impact/use-today-impact-gate';

import { HttpResponse, http, server } from '../../helpers/msw';
import { createTestQueryClient } from '../../helpers/render';

const ORG = '00000000-0000-0000-0000-000000000011';
const STORE = '00000000-0000-0000-0000-000000000022';
const PROFILE_ID = '00000000-0000-0000-0000-000000000033';
const VARIANT_ID = '00000000-0000-0000-0000-000000000044';
const OTHER_PRODUCT_ID = '00000000-0000-0000-0000-000000000055';
const SCOPE = { orgId: ORG, storeId: STORE };
const PATH = `http://localhost:3001/v1/organizations/${ORG}/stores/${STORE}/live-performance/today-order-impact`;
const ANY_SCOPE_PATH =
  'http://localhost:3001/v1/organizations/:orgId/stores/:storeId/live-performance/today-order-impact';

const EDIT_CHANGE: TodayOrderImpactChange = {
  kind: 'COST_PROFILE_EDIT',
  profileId: PROFILE_ID,
  originVariantId: VARIANT_ID,
};
const ARCHIVE_CHANGE: TodayOrderImpactChange = {
  kind: 'COST_PROFILE_ARCHIVE',
  profileId: PROFILE_ID,
};
const DETACH_CHANGE: TodayOrderImpactChange = {
  kind: 'COST_DETACH',
  profileIds: [PROFILE_ID],
  variantIds: [VARIANT_ID],
};

const INTERNAL_PROBLEM = {
  type: 'about:blank',
  title: 'Internal Server Error',
  status: 500,
  code: 'INTERNAL_ERROR',
  detail: 'Unexpected failure',
};

function impact(overrides: Partial<TodayOrderImpact> = {}): TodayOrderImpact {
  return {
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
    ...overrides,
  };
}

const SHARED_IMPACT = impact({
  changedOrderCount: 3,
  recalculatedOrderCount: 3,
  linkedProductCount: 2,
  linkedVariantCount: 2,
  otherProductCount: 1,
  sharedAcrossProducts: true,
  otherProducts: [{ productId: OTHER_PRODUCT_ID, title: 'Other product', imageUrl: null }],
});
const BARE_IMPACT = impact({ changedOrderCount: 2, uncalculableOrderCount: 2 });
const ZERO_IMPACT = impact();

function makeWrapper(): (props: { children: React.ReactNode }) => React.ReactElement {
  const client = createTestQueryClient();
  return function Wrapper({ children }: { children: React.ReactNode }): React.ReactElement {
    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function serveImpact(served: TodayOrderImpact): void {
  server.use(http.post(PATH, () => HttpResponse.json(served)));
}

describe('previewTodayOrderImpact and useTodayOrderImpact', () => {
  it('posts the change and returns the impact', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.post(PATH, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(SHARED_IMPACT);
      }),
    );

    const { result } = renderHook(
      () => useTodayOrderImpact({ orgId: ORG, storeId: STORE, change: EDIT_CHANGE }),
      { wrapper: makeWrapper() },
    );

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(bodies).toEqual([EDIT_CHANGE]);
    expect(result.current.data).toEqual(SHARED_IMPACT);
    expect(result.current.data?.recalculatedOrderCount).toBe(3);
  });

  it('throws an ApiError carrying the backend code', async () => {
    server.use(
      http.post(PATH, () =>
        HttpResponse.json(
          {
            type: 'about:blank',
            title: 'Not Found',
            status: 404,
            code: 'COST_PROFILE_NOT_FOUND',
            detail: 'Cost profile not found',
          },
          { status: 404 },
        ),
      ),
    );

    const failure = previewTodayOrderImpact({ orgId: ORG, storeId: STORE, change: EDIT_CHANGE });

    await expect(failure).rejects.toBeInstanceOf(ApiError);
    await expect(failure).rejects.toMatchObject({ code: 'COST_PROFILE_NOT_FOUND' });
  });

  it('the query is disabled for null args', async () => {
    let requests = 0;
    server.use(
      http.post(ANY_SCOPE_PATH, () => {
        requests += 1;
        return HttpResponse.json(ZERO_IMPACT);
      }),
    );

    const { result } = renderHook(() => useTodayOrderImpact(null), { wrapper: makeWrapper() });
    // Let any scheduled fetch start before asserting that none did.
    await act(async () => {
      await Promise.resolve();
    });

    expect(result.current.fetchStatus).toBe('idle');
    expect(requests).toBe(0);
  });
});

describe('shouldAskBeforeAction', () => {
  const PREVIEWS = {
    readyShared: { status: 'ready', impact: SHARED_IMPACT },
    readyBare: { status: 'ready', impact: BARE_IMPACT },
    readyZero: { status: 'ready', impact: ZERO_IMPACT },
    failed: { status: 'failed' },
  } satisfies Record<string, TodayImpactPreview>;

  const DECISIONS: ReadonlyArray<readonly [TodayImpactPolicy, keyof typeof PREVIEWS, boolean]> = [
    ['ALWAYS', 'readyShared', true],
    ['ALWAYS', 'readyBare', true],
    ['ALWAYS', 'readyZero', true],
    ['ALWAYS', 'failed', true],
    ['WHEN_SHARED', 'readyShared', true],
    ['WHEN_SHARED', 'readyBare', false],
    ['WHEN_SHARED', 'readyZero', false],
    ['WHEN_SHARED', 'failed', true],
    ['WHEN_UNCALCULABLE', 'readyShared', false],
    ['WHEN_UNCALCULABLE', 'readyBare', true],
    ['WHEN_UNCALCULABLE', 'readyZero', false],
    ['WHEN_UNCALCULABLE', 'failed', true],
  ];

  it.each(DECISIONS)('%s with a %s preview asks first: %s', (policy, previewName, expected) => {
    expect(shouldAskBeforeAction(policy, PREVIEWS[previewName])).toBe(expected);
  });
});

describe('useTodayImpactGate', () => {
  it('WHEN_UNCALCULABLE runs the action at once when nothing becomes not calculable', async () => {
    serveImpact(impact({ changedOrderCount: 2, recalculatedOrderCount: 2 }));
    const action = vi.fn<() => void>();
    const { result } = renderHook(() => useTodayImpactGate(SCOPE), { wrapper: makeWrapper() });

    let outcome: TodayImpactRunResult | null = null;
    await act(async () => {
      outcome = await result.current.run({
        change: DETACH_CHANGE,
        policy: 'WHEN_UNCALCULABLE',
        action,
      });
    });

    expect(outcome).toBe('RAN');
    expect(action).toHaveBeenCalledOnce();
    expect(result.current.pending).toBeNull();
    expect(result.current.isChecking).toBe(false);
  });

  it('WHEN_UNCALCULABLE opens the dialog and waits', async () => {
    serveImpact(BARE_IMPACT);
    const action = vi.fn<() => void>();
    const { result } = renderHook(() => useTodayImpactGate(SCOPE), { wrapper: makeWrapper() });

    let outcome: TodayImpactRunResult | null = null;
    await act(async () => {
      outcome = await result.current.run({
        change: DETACH_CHANGE,
        policy: 'WHEN_UNCALCULABLE',
        action,
      });
    });

    expect(outcome).toBe('ASKED');
    expect(action).not.toHaveBeenCalled();
    expect(result.current.pending).toEqual({
      change: DETACH_CHANGE,
      preview: { status: 'ready', impact: BARE_IMPACT },
    });

    await act(async () => {
      await result.current.confirm();
    });

    expect(action).toHaveBeenCalledOnce();
    expect(result.current.pending).toBeNull();
  });

  it('cancel drops the action', async () => {
    serveImpact(BARE_IMPACT);
    const action = vi.fn<() => void>();
    const { result } = renderHook(() => useTodayImpactGate(SCOPE), { wrapper: makeWrapper() });

    await act(async () => {
      await result.current.run({ change: DETACH_CHANGE, policy: 'WHEN_UNCALCULABLE', action });
    });
    expect(result.current.pending).not.toBeNull();

    act(() => {
      result.current.cancel();
    });
    await act(async () => {
      await result.current.confirm();
    });

    expect(result.current.pending).toBeNull();
    expect(action).not.toHaveBeenCalled();
  });

  it('a failed preview opens the dialog with a failed preview', async () => {
    server.use(http.post(PATH, () => HttpResponse.json(INTERNAL_PROBLEM, { status: 500 })));
    const action = vi.fn<() => void>();
    const { result } = renderHook(() => useTodayImpactGate(SCOPE), { wrapper: makeWrapper() });

    let outcome: TodayImpactRunResult | null = null;
    await act(async () => {
      outcome = await result.current.run({
        change: DETACH_CHANGE,
        policy: 'WHEN_UNCALCULABLE',
        action,
      });
    });

    expect(outcome).toBe('ASKED');
    expect(result.current.pending?.preview.status).toBe('failed');
    expect(action).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.confirm();
    });

    expect(action).toHaveBeenCalledOnce();
  });

  it('ALWAYS shows the loading state before the preview lands', async () => {
    const release = deferred();
    server.use(
      http.post(PATH, async () => {
        await release.promise;
        return HttpResponse.json(BARE_IMPACT);
      }),
    );
    const action = vi.fn<() => void>();
    const { result } = renderHook(() => useTodayImpactGate(SCOPE), { wrapper: makeWrapper() });

    let running: Promise<TodayImpactRunResult | null> = Promise.resolve(null);
    act(() => {
      running = result.current.run({ change: ARCHIVE_CHANGE, policy: 'ALWAYS', action });
    });

    await waitFor(() => expect(result.current.pending?.preview.status).toBe('loading'));
    expect(result.current.isChecking).toBe(false);

    release.resolve();
    await act(async () => {
      await running;
    });

    await expect(running).resolves.toBe('ASKED');
    expect(result.current.pending?.preview).toEqual({ status: 'ready', impact: BARE_IMPACT });
    expect(action).not.toHaveBeenCalled();
  });

  it('isChecking is true while the preview is in flight', async () => {
    const release = deferred();
    server.use(
      http.post(PATH, async () => {
        await release.promise;
        return HttpResponse.json(ZERO_IMPACT);
      }),
    );
    const action = vi.fn<() => void>();
    const { result } = renderHook(() => useTodayImpactGate(SCOPE), { wrapper: makeWrapper() });

    let running: Promise<TodayImpactRunResult | null> = Promise.resolve(null);
    act(() => {
      running = result.current.run({ change: DETACH_CHANGE, policy: 'WHEN_UNCALCULABLE', action });
    });

    await waitFor(() => expect(result.current.isChecking).toBe(true));
    expect(result.current.pending).toBeNull();
    expect(action).not.toHaveBeenCalled();

    release.resolve();
    await act(async () => {
      await running;
    });

    await expect(running).resolves.toBe('RAN');
    expect(result.current.isChecking).toBe(false);
    expect(action).toHaveBeenCalledOnce();
  });

  it('cancel while the preview is in flight drops the action', async () => {
    const release = deferred();
    server.use(
      http.post(PATH, async () => {
        await release.promise;
        return HttpResponse.json(ZERO_IMPACT);
      }),
    );
    const action = vi.fn<() => void>();
    const { result } = renderHook(() => useTodayImpactGate(SCOPE), { wrapper: makeWrapper() });

    let running: Promise<TodayImpactRunResult | null> = Promise.resolve(null);
    act(() => {
      running = result.current.run({ change: DETACH_CHANGE, policy: 'WHEN_UNCALCULABLE', action });
    });
    await waitFor(() => expect(result.current.isChecking).toBe(true));

    act(() => {
      result.current.cancel();
    });
    release.resolve();
    await act(async () => {
      await running;
    });

    await expect(running).resolves.toBe('DROPPED');
    expect(action).not.toHaveBeenCalled();
    expect(result.current.pending).toBeNull();
  });

  it('unmounting while the preview is in flight drops the action', async () => {
    const release = deferred();
    server.use(
      http.post(PATH, async () => {
        await release.promise;
        return HttpResponse.json(ZERO_IMPACT);
      }),
    );
    const action = vi.fn<() => void>();
    const { result, unmount } = renderHook(() => useTodayImpactGate(SCOPE), {
      wrapper: makeWrapper(),
    });

    let running: Promise<TodayImpactRunResult | null> = Promise.resolve(null);
    act(() => {
      running = result.current.run({ change: DETACH_CHANGE, policy: 'WHEN_UNCALCULABLE', action });
    });
    await waitFor(() => expect(result.current.isChecking).toBe(true));

    // The form that started the run closes (a bulk desi form inside a dialog).
    unmount();
    release.resolve();
    await expect(running).resolves.toBe('DROPPED');

    expect(action).not.toHaveBeenCalled();
  });

  it('a newer run drops one still checking: the first resolves DROPPED, the second RAN', async () => {
    // The first (detach) preview is held; the second (edit) one is served at
    // once. The two changes differ, so each run sends its own request.
    const release = deferred();
    server.use(
      http.post(PATH, async ({ request }) => {
        const body: unknown = await request.json();
        const isDetach =
          typeof body === 'object' &&
          body !== null &&
          'kind' in body &&
          body.kind === 'COST_DETACH';
        if (isDetach) await release.promise;
        return HttpResponse.json(ZERO_IMPACT);
      }),
    );
    const firstAction = vi.fn<() => void>();
    const secondAction = vi.fn<() => void>();
    const { result } = renderHook(() => useTodayImpactGate(SCOPE), { wrapper: makeWrapper() });

    let first: Promise<TodayImpactRunResult | null> = Promise.resolve(null);
    act(() => {
      first = result.current.run({
        change: DETACH_CHANGE,
        policy: 'WHEN_UNCALCULABLE',
        action: firstAction,
      });
    });
    await waitFor(() => expect(result.current.isChecking).toBe(true));

    let second: TodayImpactRunResult | null = null;
    await act(async () => {
      second = await result.current.run({
        change: EDIT_CHANGE,
        policy: 'WHEN_SHARED',
        action: secondAction,
      });
    });

    expect(second).toBe('RAN');
    expect(secondAction).toHaveBeenCalledOnce();

    // The first preview lands after the newer run superseded it: nothing runs.
    release.resolve();
    await act(async () => {
      await expect(first).resolves.toBe('DROPPED');
    });

    expect(firstAction).not.toHaveBeenCalled();
    expect(result.current.isChecking).toBe(false);
    expect(result.current.pending).toBeNull();
  });

  // Guards unchanged behaviour: an action run at once that rejects makes run
  // reject with no result, and the callers' catch blocks rely on that.
  it('an action run at once that rejects rejects run', async () => {
    serveImpact(ZERO_IMPACT);
    const action = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('write failed'));
    const { result } = renderHook(() => useTodayImpactGate(SCOPE), { wrapper: makeWrapper() });

    await act(async () => {
      await expect(
        result.current.run({ change: DETACH_CHANGE, policy: 'WHEN_UNCALCULABLE', action }),
      ).rejects.toThrow('write failed');
    });

    expect(action).toHaveBeenCalledOnce();
    expect(result.current.isChecking).toBe(false);
    expect(result.current.pending).toBeNull();
  });

  it('keeps the dialog open when the action rejects', async () => {
    serveImpact(BARE_IMPACT);
    const action = vi.fn<() => Promise<void>>().mockRejectedValue(new Error('write failed'));
    const { result } = renderHook(() => useTodayImpactGate(SCOPE), { wrapper: makeWrapper() });

    await act(async () => {
      await result.current.run({ change: DETACH_CHANGE, policy: 'WHEN_UNCALCULABLE', action });
    });
    await act(async () => {
      await expect(result.current.confirm()).rejects.toThrow('write failed');
    });

    expect(action).toHaveBeenCalledOnce();
    expect(result.current.pending).not.toBeNull();
  });
});
