'use client';

import { useTranslations } from 'next-intl';
import type * as React from 'react';

import type { TodayOrderImpactChange } from '@/lib/today-order-impact/today-order-impact.api';
import { useTodayOrderImpact } from '@/lib/today-order-impact/use-today-order-impact';
import { cn } from '@/lib/utils';

/**
 * One muted line under a cost or desi edit: how many of today's orders the
 * change recalculates. Informative only: it renders nothing while the preview
 * loads or when it fails (the confirm gate owns the failure path).
 *
 * @useWhen telling the seller, before saving, how many of today's orders a cost or desi edit recalculates (use TodayImpactConfirm when the write must ask first)
 */

export interface TodayImpactNoteProps {
  orgId: string;
  storeId: string;
  change: TodayOrderImpactChange;
  className?: string;
}

export function TodayImpactNote({
  orgId,
  storeId,
  change,
  className,
}: TodayImpactNoteProps): React.ReactElement | null {
  const t = useTranslations('todayImpact');
  const query = useTodayOrderImpact({ orgId, storeId, change });
  if (query.status !== 'success') return null;

  return (
    <p className={cn('text-muted-foreground text-xs', className)}>
      {t('note', { count: query.data.recalculatedOrderCount })}
    </p>
  );
}
