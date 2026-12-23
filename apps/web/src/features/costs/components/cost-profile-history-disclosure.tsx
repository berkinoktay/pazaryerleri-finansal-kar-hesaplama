'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';

import { useCostProfileVersions } from '../hooks/use-cost-profile-versions';

import { CostProfileHistoryList } from './cost-profile-history-list';

export interface CostProfileHistoryDisclosureProps {
  orgId: string;
  profileId: string;
}

/**
 * The price history of a profile as a collapsed section of its edit or read-only dialog. The
 * versions are read only once the section is opened: its content mounts then, and the read
 * starts with it.
 *
 * @useWhen showing a cost profile's history beside other content, collapsed by default (use CostProfileHistoryList for a history that is always on screen)
 */
export function CostProfileHistoryDisclosure({
  orgId,
  profileId,
}: CostProfileHistoryDisclosureProps): React.ReactElement {
  const t = useTranslations('costs.panel');
  return (
    <Collapsible className="border-border rounded-md border">
      <CollapsibleTrigger>{t('history')}</CollapsibleTrigger>
      <CollapsibleContent className="px-sm pt-xs pb-sm">
        <ProfileVersions orgId={orgId} profileId={profileId} />
      </CollapsibleContent>
    </Collapsible>
  );
}

function ProfileVersions({
  orgId,
  profileId,
}: CostProfileHistoryDisclosureProps): React.ReactElement {
  const tCommon = useTranslations('common');
  const query = useCostProfileVersions(orgId, profileId);

  // A failed read is not "no history": it says so and offers a retry.
  if (query.isError && query.data === undefined) {
    return (
      <div role="alert" className="gap-sm flex items-center justify-between text-xs">
        <span className="text-muted-foreground">{tCommon('dataTable.error.title')}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="text-primary"
          onClick={() => void query.refetch()}
        >
          {tCommon('retry')}
        </Button>
      </div>
    );
  }

  // Pending, not loading: a read paused while offline is no empty history either.
  return <CostProfileHistoryList versions={query.data?.data ?? []} isLoading={query.isPending} />;
}
