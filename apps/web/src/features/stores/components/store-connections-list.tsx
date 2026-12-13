'use client';

import { Add01Icon, MoreVerticalIcon } from 'hugeicons-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';
import { toast } from 'sonner';

import { CAPABILITIES } from '@pazarsync/utils';

import { MarketplaceLogo } from '@/components/patterns/marketplace-logo';
import { SettingsCardHeader } from '@/components/patterns/settings-section';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { DOMAIN_ICONS } from '@/lib/domain-icons';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { type ToneKey } from '@/lib/variants';
import { useCan } from '@/providers/current-scope';

import type { Store } from '../api/list-stores.api';
import { useDisconnectStore } from '../hooks/use-disconnect-store';
import { useStores } from '../hooks/use-stores';

import { ConnectStoreModal } from './connect-store-modal';
import { StoresEmptyState } from './stores-empty-state';

const STATUS: Record<Store['status'], { tone: ToneKey; key: 'active' | 'error' | 'disabled' }> = {
  ACTIVE: { tone: 'success', key: 'active' },
  CONNECTION_ERROR: { tone: 'destructive', key: 'error' },
  DISABLED: { tone: 'neutral', key: 'disabled' },
};

export interface StoreConnectionsListProps {
  orgId: string;
  initialStores: Store[];
}

/**
 * The connected-stores list (Store > Connections). Lists every connected
 * marketplace store with its status and last sync, a connect action (the wired
 * connect modal), and a per-store menu: disconnect (wired, with a destructive
 * confirm) and credential rotation (draft). Reads/refreshes via the same React
 * Query cache the dashboard uses.
 *
 * Every role sees the list. The connect action needs STORES_CONNECT, the
 * disconnect item STORES_DISCONNECT and the rotate item STORES_CONFIGURE; the
 * menu shows only when at least one of its items does. Hiding them is UX only:
 * the API enforces the same capabilities on every store write.
 */
export function StoreConnectionsList({
  orgId,
  initialStores,
}: StoreConnectionsListProps): React.ReactElement {
  const t = useTranslations('settings.connections');
  const tStores = useTranslations('stores');
  const tStatus = useTranslations('featureStatus');
  const format = useFormatter();
  const canConnect = useCan(CAPABILITIES.STORES_CONNECT);
  const canDisconnect = useCan(CAPABILITIES.STORES_DISCONNECT);
  const canConfigure = useCan(CAPABILITIES.STORES_CONFIGURE);
  const hasStoreActions = canConfigure || canDisconnect;

  const { data } = useStores(orgId, { initialData: initialStores });
  const stores = data ?? initialStores;
  const disconnect = useDisconnectStore(orgId);

  const [connectOpen, setConnectOpen] = useState(false);
  const [target, setTarget] = useState<Store | null>(null);

  function confirmDisconnect(): void {
    if (target === null) return;
    disconnect.mutate(target.id, {
      onSuccess: () => {
        toast.success(t('disconnected'));
        setTarget(null);
      },
      onError: () => setTarget(null),
    });
  }

  if (stores.length === 0) {
    // The list modal keeps the slot it has in the branch below, so a connect
    // dialog that is open when the last store disappears (a refetch after a
    // disconnect elsewhere) stays mounted with what was typed into it.
    return (
      <>
        <StoresEmptyState orgId={orgId} />
        <ConnectStoreModal orgId={orgId} open={connectOpen} onOpenChange={setConnectOpen} />
      </>
    );
  }

  return (
    <>
      <Card>
        <SettingsCardHeader
          icon={<DOMAIN_ICONS.stores />}
          title={t('listTitle')}
          actions={
            canConnect ? (
              <Button size="sm" onClick={() => setConnectOpen(true)}>
                <Add01Icon />
                {t('connect')}
              </Button>
            ) : undefined
          }
        />
        <div className="divide-border-muted flex flex-col divide-y">
          {stores.map((store) => {
            const status = STATUS[store.status];
            return (
              <div key={store.id} className="gap-md p-lg flex items-center">
                <MarketplaceLogo
                  platform={store.platform}
                  size="lg"
                  alt={tStores(`platforms.${store.platform}`)}
                />
                <div className="gap-3xs flex min-w-0 flex-1 flex-col">
                  <div className="gap-xs flex flex-wrap items-center">
                    <span className="text-foreground truncate text-sm font-medium">
                      {store.name}
                    </span>
                    <Badge tone={status.tone} size="sm">
                      {t(`status.${status.key}`)}
                    </Badge>
                    {store.environment === 'SANDBOX' ? (
                      <Badge size="sm" className="tracking-wide uppercase">
                        {tStores('environments.SANDBOX')}
                      </Badge>
                    ) : null}
                  </div>
                  <span className="text-2xs text-muted-foreground tabular-nums">
                    #{store.externalAccountId} · {t('lastSync')}:{' '}
                    {store.lastSyncAt !== null
                      ? format.dateTime(new Date(store.lastSyncAt), 'short')
                      : t('neverSynced')}
                  </span>
                </div>
                {hasStoreActions ? (
                  <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                      <Button variant="ghost" size="icon-sm" aria-label={t('actions.menu')}>
                        <MoreVerticalIcon />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                      {canConfigure ? (
                        <DropdownMenuItem onSelect={() => toast.info(tStatus('draftActionToast'))}>
                          {t('actions.rotate')}
                        </DropdownMenuItem>
                      ) : null}
                      {canDisconnect ? (
                        <DropdownMenuItem
                          className="text-destructive focus:text-destructive"
                          onSelect={() => setTarget(store)}
                        >
                          {t('actions.disconnect')}
                        </DropdownMenuItem>
                      ) : null}
                    </DropdownMenuContent>
                  </DropdownMenu>
                ) : null}
              </div>
            );
          })}
        </div>
      </Card>

      <ConnectStoreModal orgId={orgId} open={connectOpen} onOpenChange={setConnectOpen} />

      <AlertDialog
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) setTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('disconnectConfirm.title')}</AlertDialogTitle>
            <AlertDialogDescription>
              {t('disconnectConfirm.body', { name: target?.name ?? '' })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('disconnectConfirm.cancel')}</AlertDialogCancel>
            <AlertDialogAction onClick={confirmDisconnect} disabled={disconnect.isPending}>
              {t('disconnectConfirm.confirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
