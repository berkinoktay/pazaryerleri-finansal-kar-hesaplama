import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { liveKeys } from '@/features/live-performance/query-keys';
import {
  LIVE_PERFORMANCE_QUERY_ROOT,
  LIVE_RECOMPUTE_SETTLE_MS,
  refreshLivePerformance,
} from '@/lib/live-performance-refresh';
import { todayImpactKeys } from '@/lib/today-order-impact/today-order-impact-keys';

describe('refreshLivePerformance', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('invalidates the live root and the impact previews now, and the live root once more after the recompute settles', () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, 'invalidateQueries');

    refreshLivePerformance(client);

    // First pass: the live root, and every today's-order impact preview (the
    // write changed what a preview counts, so no note keeps an older count).
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenCalledWith({ queryKey: LIVE_PERFORMANCE_QUERY_ROOT });
    expect(spy).toHaveBeenCalledWith({ queryKey: todayImpactKeys.all });

    vi.advanceTimersByTime(LIVE_RECOMPUTE_SETTLE_MS - 1);
    expect(spy).toHaveBeenCalledTimes(2);

    // Second pass: the live root only.
    vi.advanceTimersByTime(1);
    expect(spy).toHaveBeenCalledTimes(3);
    expect(spy).toHaveBeenLastCalledWith({ queryKey: LIVE_PERFORMANCE_QUERY_ROOT });
  });

  it('liveKeys.all is the shared root', () => {
    expect(liveKeys.all).toBe(LIVE_PERFORMANCE_QUERY_ROOT);
  });
});
