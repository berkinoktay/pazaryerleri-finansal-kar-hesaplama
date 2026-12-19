'use client';

import { useTranslations } from 'next-intl';
import type * as React from 'react';

import { useIsOnline } from '@/lib/use-is-online';
import { cn } from '@/lib/utils';

/**
 * One muted line by a send control that is disabled while the browser is offline: sending
 * works again once the connection is back.
 *
 * A polite live region that stays mounted whatever the connection: only its text fills in
 * while offline, so a drop with the surface already open is announced (a region inserted
 * together with its text often is not). Empty, it is visually hidden and taken out of the
 * layout flow, so online it adds no gap to the flex or grid it sits in.
 *
 * The caller disables its own send control with `useIsOnline`; this line only explains it.
 *
 * @useWhen explaining, inside a dialog or popover, why its send control is disabled while offline (the page-wide NetworkStatusBanner states the connection itself)
 */
export function OfflineSendNote(): React.ReactElement {
  const t = useTranslations('common.networkStatus');
  const isOnline = useIsOnline();
  return (
    <p role="status" className={cn('text-muted-foreground text-xs', isOnline && 'sr-only')}>
      {isOnline ? null : t('sendDisabled')}
    </p>
  );
}
