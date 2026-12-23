'use client';

import { LayerAddIcon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { EmptyState } from '@/components/patterns/empty-state';
import { Button } from '@/components/ui/button';

interface CostProfileEmptyStateProps {
  /**
   * Opens the create dialog. The panel omits it for a reader without DATA_WRITE: the
   * read-only description then shows, with no create button.
   */
  onCreateClick?: () => void;
}

/**
 * Empty state of the cost profiles panel's active list: the store has no profile yet.
 * Composed from the `EmptyState` pattern — no new primitives. It stands inside the panel,
 * under the search and the role tabs, so it uses `embedded` to drop the standalone
 * dashed-card frame.
 */
export function CostProfileEmptyState({
  onCreateClick,
}: CostProfileEmptyStateProps): React.ReactElement {
  const t = useTranslations('costs');

  return (
    <EmptyState
      embedded
      icon={LayerAddIcon}
      title={t('empty.title')}
      description={
        onCreateClick !== undefined ? t('empty.description') : t('empty.descriptionReadOnly')
      }
      action={
        onCreateClick !== undefined ? (
          <Button onClick={onCreateClick} size="sm">
            {t('empty.action')}
          </Button>
        ) : undefined
      }
    />
  );
}
