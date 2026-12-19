'use client';

import { onlineManager } from '@tanstack/react-query';
import { useSyncExternalStore } from 'react';

function subscribe(onChange: () => void): () => void {
  window.addEventListener('online', onChange);
  window.addEventListener('offline', onChange);
  const unsubscribe = onlineManager.subscribe(onChange);
  return () => {
    window.removeEventListener('online', onChange);
    window.removeEventListener('offline', onChange);
    unsubscribe();
  };
}

function getSnapshot(): boolean {
  return navigator.onLine && onlineManager.isOnline();
}

function getServerSnapshot(): boolean {
  // The server cannot observe the client's connection.
  return true;
}

/**
 * Whether the browser is online, as both the browser and React Query see it.
 *
 * - `navigator.onLine` catches a page that loaded offline: React Query's online manager
 *   starts online whatever the browser says and flips only on a later window event.
 * - `onlineManager.isOnline()` follows `onlineManager.setOnline`, which is how tests (and any
 *   code that overrides React Query's own detection) drive the state.
 *
 * Read through `useSyncExternalStore` (browser-owned state: no setState in an effect). The
 * server snapshot assumes online, so the server markup and the hydration render match; the
 * first client render after hydration reconciles to the real value.
 */
export function useIsOnline(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
