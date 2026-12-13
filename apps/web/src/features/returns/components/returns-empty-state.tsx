'use client';

import { ReturnRequestIcon, StoreLocation01Icon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { NoStoreEmptyState } from '@/components/common/no-store-empty-state';
import { EmptyState } from '@/components/patterns/empty-state';

interface ReturnsEmptyStateProps {
  variant: 'no-store' | 'no-returns';
}

export function ReturnsEmptyState({ variant }: ReturnsEmptyStateProps): React.ReactElement {
  const t = useTranslations('returnsPage.empty');

  if (variant === 'no-store') {
    return (
      <NoStoreEmptyState
        icon={StoreLocation01Icon}
        title={t('noStore.title')}
        description={t('noStore.description')}
        ctaLabel={t('noStore.cta')}
      />
    );
  }

  return (
    <EmptyState
      icon={ReturnRequestIcon}
      title={t('noReturns.title')}
      description={t('noReturns.description')}
    />
  );
}
