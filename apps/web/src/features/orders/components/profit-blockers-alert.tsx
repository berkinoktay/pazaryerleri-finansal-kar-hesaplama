'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';

import { useProfitBlockerReasons } from '../hooks/use-profit-blocker-reasons';
import { type ProfitBlocker } from '../lib/profit-blocker-message';

import { ProfitBlockerReasonList } from './profit-blocker-reason-list';

export interface ProfitBlockersAlertProps {
  /** The API's `profitBlockers`; empty for every order whose profit is computable. */
  blockers: readonly ProfitBlocker[];
}

/**
 * Order-detail warning for a profit the API reports as not computable: a title and
 * one line per reason, above the profit section. Renders nothing without blockers.
 * The orders-list sheet and the live-performance sheet both render the order detail,
 * so the same alert reaches the seller from every surface. When a reason is fixed on
 * another screen (a missing own shipping tariff price), one link under the reasons
 * leads there.
 */
export function ProfitBlockersAlert({
  blockers,
}: ProfitBlockersAlertProps): React.ReactElement | null {
  const t = useTranslations('profitBlockers');
  const { reasons, action } = useProfitBlockerReasons(blockers);

  if (blockers.length === 0) {
    return null;
  }

  return (
    <Alert tone="warning" size="md">
      <AlertTitle>{t('title')}</AlertTitle>
      {reasons.length > 0 ? (
        <AlertDescription>
          <ProfitBlockerReasonList reasons={reasons} />
        </AlertDescription>
      ) : null}
      {action !== null ? (
        // The same slot and button as the Alert's own action, which only takes a click handler.
        <div className="mt-sm">
          <Button asChild size="sm" variant="outline">
            <Link href={action.href}>{t(action.labelKey)}</Link>
          </Button>
        </div>
      ) : null}
    </Alert>
  );
}
