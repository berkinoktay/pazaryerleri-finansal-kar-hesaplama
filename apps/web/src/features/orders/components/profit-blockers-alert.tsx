'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import { CAPABILITIES } from '@pazarsync/utils';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import { useCan } from '@/providers/current-scope';

import { useProfitBlockerReasons } from '../hooks/use-profit-blocker-reasons';
import { type ProfitBlocker, type ProfitBlockerAction } from '../lib/profit-blocker-message';

import { ProfitBlockerReasonList } from './profit-blocker-reason-list';

export interface ProfitBlockersAlertProps {
  /** The API's `profitBlockers`; empty for every order whose profit is computable. */
  blockers: readonly ProfitBlocker[];
}

/**
 * The link to the screen that removes a blocker (today only the shipping settings, for
 * a missing own shipping tariff price). Shown only to a role that may change that
 * screen: the shipping settings' write buttons need STORES_CONFIGURE, so any other role
 * keeps the reason sentences without a link it could not act on. A child of the alert,
 * so the scope is read only when there is a link to gate.
 */
function ProfitBlockerActionLink({
  action,
}: {
  action: ProfitBlockerAction;
}): React.ReactElement | null {
  const t = useTranslations('profitBlockers');
  const canConfigure = useCan(CAPABILITIES.STORES_CONFIGURE);

  if (!canConfigure) {
    return null;
  }

  return (
    // The same slot and button as the Alert's own action, which only takes a click handler.
    <div className="mt-sm">
      <Button asChild size="sm" variant="outline">
        <Link href={action.href}>{t(action.labelKey)}</Link>
      </Button>
    </div>
  );
}

/**
 * Order-detail warning for a profit the API reports as not computable: a title and
 * one line per reason, above the profit section. Renders nothing without blockers.
 * The orders-list sheet and the live-performance sheet both render the order detail,
 * so the same alert reaches the seller from every surface. When a reason is fixed on
 * another screen (a missing own shipping tariff price), one link under the reasons
 * leads there, for a role that may change that screen.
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
      {action !== null ? <ProfitBlockerActionLink action={action} /> : null}
    </Alert>
  );
}
