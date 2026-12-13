'use client';

import { CAPABILITIES } from '@pazarsync/utils';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { EmptyState, type EmptyStateProps } from '@/components/patterns/empty-state';
import { Button, type ButtonProps } from '@/components/ui/button';
import { Link } from '@/i18n/navigation';
import { STORE_SETTINGS_HREF } from '@/lib/store-settings-links';
import { useCan } from '@/providers/current-scope';

interface NoStoreEmptyStateProps {
  /** The feature's translated "no store" title, shown to a role that can connect a store. */
  title: string;
  /** The feature's translated "no store" description, shown to a role that can connect a store. */
  description: string;
  /** The translated connect-store link label. Omit it for a state without a link. */
  ctaLabel?: string;
  icon?: EmptyStateProps['icon'];
  embedded?: boolean;
  ctaVariant?: ButtonProps['variant'];
  ctaSize?: ButtonProps['size'];
}

/**
 * The "no store" state every store-scoped feature page shows when no store is active.
 *
 * A role that can connect a store sees the feature's own copy and a link to the store
 * connections page. Any other role cannot act on that link, so it sees the "no store
 * access" copy (ask an organization admin) and no link instead. UX gating only: the API
 * refuses a store connect from such a role anyway.
 *
 * Lives in `common/`, not `patterns/`, because it reads the current scope through `useCan`
 * and the design showcase renders patterns without a scope provider.
 */
export function NoStoreEmptyState({
  title,
  description,
  ctaLabel,
  icon,
  embedded,
  ctaVariant,
  ctaSize,
}: NoStoreEmptyStateProps): React.ReactElement {
  const canConnect = useCan(CAPABILITIES.STORES_CONNECT);
  const tNoAccess = useTranslations('dashboard.noStoreAccess');

  if (!canConnect) {
    return (
      <EmptyState
        embedded={embedded}
        icon={icon}
        title={tNoAccess('title')}
        description={tNoAccess('description')}
        action={undefined}
      />
    );
  }

  return (
    <EmptyState
      embedded={embedded}
      icon={icon}
      title={title}
      description={description}
      action={
        ctaLabel !== undefined ? (
          <Button asChild variant={ctaVariant} size={ctaSize}>
            <Link href={STORE_SETTINGS_HREF}>{ctaLabel}</Link>
          </Button>
        ) : undefined
      }
    />
  );
}
