import { QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { liveKeys } from '@/features/live-performance/query-keys';
import {
  LIVE_PERFORMANCE_QUERY_ROOT,
  LIVE_RECOMPUTE_SETTLE_MS,
  refreshLivePerformance,
} from '@/lib/live-performance-refresh';

describe('refreshLivePerformance', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('invalidates the live root now and once more after the recompute settles', () => {
    const client = new QueryClient();
    const spy = vi.spyOn(client, 'invalidateQueries');

    refreshLivePerformance(client);

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith({ queryKey: LIVE_PERFORMANCE_QUERY_ROOT });

    vi.advanceTimersByTime(LIVE_RECOMPUTE_SETTLE_MS - 1);
    expect(spy).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(1);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith({ queryKey: LIVE_PERFORMANCE_QUERY_ROOT });
  });

  it('liveKeys.all is the shared root', () => {
    expect(liveKeys.all).toBe(LIVE_PERFORMANCE_QUERY_ROOT);
  });
});
