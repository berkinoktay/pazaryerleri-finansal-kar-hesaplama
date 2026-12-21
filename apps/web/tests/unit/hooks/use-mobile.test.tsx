import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { MOBILE_MEDIA_QUERY, useIsMobile } from '@/hooks/use-mobile';

interface FakeMediaQueryList {
  matches: boolean;
  media: string;
  addEventListener: (type: 'change', listener: () => void) => void;
  removeEventListener: (type: 'change', listener: () => void) => void;
}

/** A matchMedia stub whose answer the test flips, recording every query it is asked. */
function stubMatchMedia(initial: boolean): {
  queries: string[];
  setMatches: (next: boolean) => void;
} {
  const queries: string[] = [];
  const listeners = new Set<() => void>();
  const list: FakeMediaQueryList = {
    matches: initial,
    media: '',
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
  };
  vi.stubGlobal('matchMedia', (query: string): FakeMediaQueryList => {
    queries.push(query);
    list.media = query;
    return list;
  });
  return {
    queries,
    setMatches: (next) => {
      list.matches = next;
      listeners.forEach((listener) => listener());
    },
  };
}

describe('useIsMobile', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks the browser the same range query as the phone CSS variant', () => {
    const media = stubMatchMedia(true);

    renderHook(() => useIsMobile());

    expect(MOBILE_MEDIA_QUERY).toBe('(width < 768px)');
    expect(media.queries).toEqual([MOBILE_MEDIA_QUERY]);
  });

  it("follows the query's answer, not the integer window width", () => {
    // A fractional viewport just under 768px: the query matches although innerWidth
    // rounds up to 768.
    vi.stubGlobal('innerWidth', 768);
    stubMatchMedia(true);

    const { result } = renderHook(() => useIsMobile());

    expect(result.current).toBe(true);
  });

  it('updates when the query starts or stops matching', () => {
    const media = stubMatchMedia(false);
    const { result } = renderHook(() => useIsMobile());
    expect(result.current).toBe(false);

    act(() => media.setMatches(true));
    expect(result.current).toBe(true);

    act(() => media.setMatches(false));
    expect(result.current).toBe(false);
  });
});
