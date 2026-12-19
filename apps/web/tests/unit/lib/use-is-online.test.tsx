import { onlineManager } from '@tanstack/react-query';
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { useIsOnline } from '@/lib/use-is-online';

// happy-dom has no own `onLine` property, so a configurable getter overrides it.
function setNavigatorOnLine(value: boolean): void {
  Object.defineProperty(globalThis.navigator, 'onLine', {
    configurable: true,
    get: () => value,
  });
}

afterEach(() => {
  setNavigatorOnLine(true);
  act(() => {
    onlineManager.setOnline(true);
  });
});

describe('useIsOnline', () => {
  it('follows onlineManager', () => {
    const { result } = renderHook(() => useIsOnline());
    expect(result.current).toBe(true);

    act(() => {
      onlineManager.setOnline(false);
    });
    expect(result.current).toBe(false);

    act(() => {
      onlineManager.setOnline(true);
    });
    expect(result.current).toBe(true);
  });

  it('reads navigator.onLine and follows the window offline and online events', () => {
    const { result } = renderHook(() => useIsOnline());
    expect(result.current).toBe(true);

    setNavigatorOnLine(false);
    act(() => {
      window.dispatchEvent(new Event('offline'));
    });
    expect(result.current).toBe(false);

    setNavigatorOnLine(true);
    act(() => {
      window.dispatchEvent(new Event('online'));
    });
    expect(result.current).toBe(true);
  });

  it('is offline on a page that loaded offline, before any window event', () => {
    setNavigatorOnLine(false);

    const { result } = renderHook(() => useIsOnline());

    // React Query's online manager starts online whatever the browser says.
    expect(onlineManager.isOnline()).toBe(true);
    expect(result.current).toBe(false);
  });
});
