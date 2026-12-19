'use client';

import { useQueryClient } from '@tanstack/react-query';
import { useTranslations } from 'next-intl';
import { useEffect, useRef } from 'react';

import { useIsOnline } from '@/lib/use-is-online';

/**
 * Top-fixed banner that surfaces when the browser loses network
 * connectivity. Paired with the global `QueryProvider` onError which
 * suppresses `NETWORK_ERROR` toasts while this banner is visible —
 * one clear signal beats two (banner + toast stacks).
 *
 * On reconnect, invalidates every query so the UI pulls fresh data
 * rather than showing stale cached values from the offline window.
 *
 * State read via `useIsOnline` (hydration-safe: the server snapshot
 * assumes online, which renders nothing here; the first client render
 * reconciles to the real value).
 */
export function NetworkStatusBanner(): React.ReactElement | null {
  const t = useTranslations('common.networkStatus');
  const queryClient = useQueryClient();
  const isOnline = useIsOnline();
  const previousOnlineRef = useRef(isOnline);

  useEffect(() => {
    const wasOffline = previousOnlineRef.current === false;
    previousOnlineRef.current = isOnline;
    if (wasOffline && isOnline) {
      // Re-fetch everything; data cached during the offline window
      // may be stale or point at a half-applied write.
      void queryClient.invalidateQueries();
    }
  }, [isOnline, queryClient]);

  if (isOnline) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="bg-destructive text-destructive-foreground px-md py-xs pointer-events-auto fixed inset-x-0 top-0 z-50 text-center text-sm font-medium"
    >
      {t('offline')}
    </div>
  );
}
