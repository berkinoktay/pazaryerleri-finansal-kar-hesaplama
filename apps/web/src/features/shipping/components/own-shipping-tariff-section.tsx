'use client';

import { Decimal } from 'decimal.js';
import { Delete02Icon, Download04Icon, Edit02Icon, Upload04Icon } from 'hugeicons-react';
import { useFormatter, useTranslations } from 'next-intl';
import { useState } from 'react';
import { toast } from 'sonner';

import { CAPABILITIES } from '@pazarsync/utils';

import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { Currency } from '@/components/patterns/currency';
import { EmptyState } from '@/components/patterns/empty-state';
import { SettingsSection } from '@/components/patterns/settings-section';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import { DOMAIN_ICONS } from '@/lib/domain-icons';
import { downloadBlob } from '@/lib/download-blob';
import { EM_DASH } from '@/lib/format-percent';
import { useCan } from '@/providers/current-scope';

import { useClearOwnShippingTariff } from '../hooks/use-clear-own-shipping-tariff';
import { useDownloadOwnShippingTariffTemplate } from '../hooks/use-download-own-shipping-tariff-template';
import { useOwnShippingTariff } from '../hooks/use-own-shipping-tariff';
import type { OwnShippingTariff } from '../types/shipping.types';

import { OwnShippingTariffRenameDialog } from './own-shipping-tariff-rename-dialog';
import { OwnShippingTariffUploadDialog } from './own-shipping-tariff-upload-dialog';

export interface OwnShippingTariffSectionProps {
  orgId: string;
  storeId: string;
}

/** The download's name when the response carries no `Content-Disposition` (the API sends one). */
const FALLBACK_FILENAME = 'kargo-tarifesi.xlsx';

/** Skeleton rows of the loading state, mirroring the loaded table's shape. */
const SKELETON_ROWS = [0, 1, 2, 3] as const;

type OpenDialog = 'upload' | 'rename' | 'clear' | null;

/**
 * The store's own shipping tariff: the current version's title and last update, the desi ->
 * price table (VAT excluded, and VAT included at the backend's rate), and the Excel download,
 * upload, rename and clear actions. Shown on the shipping settings page whatever the tariff
 * source segment, so a seller can prepare the table before switching to their own contract.
 *
 * Every role may read and download the table (DATA_READ); the three writes (upload, rename,
 * clear) are shown only to a role with STORES_CONFIGURE. UX only: the API enforces both.
 * Upload is enabled once the tariff has loaded; rename and clear only while the table has rows
 * (not for a tariff never entered, nor for a cleared one).
 *
 * The empty state tells the two row-less cases apart: no version at all (never entered) or a
 * version whose table was cleared.
 *
 * Display only: both prices come from the backend as decimal strings and are rendered with the
 * shared currency formatter; nothing is computed here.
 */
export function OwnShippingTariffSection({
  orgId,
  storeId,
}: OwnShippingTariffSectionProps): React.ReactElement {
  const t = useTranslations('shipping.settings.ownTariff');
  const format = useFormatter();
  const tariffQuery = useOwnShippingTariff(orgId, storeId);
  const download = useDownloadOwnShippingTariffTemplate(orgId, storeId);
  const clear = useClearOwnShippingTariff(orgId, storeId);
  const canConfigure = useCan(CAPABILITIES.STORES_CONFIGURE);
  const [openDialog, setOpenDialog] = useState<OpenDialog>(null);

  // Cached data outlives a failed background refetch (`isError` with data), so the table and
  // its actions follow the data, not the query status.
  const tariff = tariffQuery.data;
  const version = tariff?.version ?? null;
  // Rename and clear act on the table on screen, so both need at least one row: a tariff never
  // entered and a cleared one (a version with no rows) have nothing to rename or clear. This
  // also covers the loading and failed-first-load cases (no tariff at all).
  const tableVisible = tariff !== undefined && tariff.rows.length > 0;
  // Upload prefills the current title, so it waits for the tariff itself: while it loads, and
  // after a first load that failed (no data at all), there is no title to start from.
  const tariffLoaded = tariff !== undefined;

  const handleDownload = (): void => {
    download.mutate(undefined, {
      onSuccess: (file) => downloadBlob(file.blob, file.filename ?? FALLBACK_FILENAME),
    });
  };

  const handleClear = async (): Promise<void> => {
    // Rejects on failure so the confirm stays open; the global pipeline toasts the error.
    await clear.mutateAsync();
    toast.success(t('toasts.cleared'));
  };

  const closeDialog = (open: boolean): void => {
    if (!open) setOpenDialog(null);
  };

  return (
    <SettingsSection
      title={t('title')}
      description={t('description')}
      icon={<DOMAIN_ICONS.shippingSource />}
    >
      <div className="gap-md flex flex-col">
        {version !== null ? (
          <div className="gap-3xs flex flex-col">
            {version.title !== null ? (
              <p className="text-sm">
                <span className="text-muted-foreground">{t('tariffName')}: </span>
                <span className="text-foreground font-medium">{version.title}</span>
              </p>
            ) : null}
            <p className="text-muted-foreground text-xs">
              {t('lastUpdated', { date: format.dateTime(new Date(version.createdAt), 'short') })}
            </p>
          </div>
        ) : null}

        <div className="gap-xs flex flex-col sm:flex-row sm:flex-wrap">
          <Button
            type="button"
            variant="outline"
            leadingIcon={<Download04Icon aria-hidden />}
            loading={download.isPending}
            onClick={handleDownload}
          >
            {t('actions.download')}
          </Button>
          {canConfigure ? (
            <>
              <Button
                type="button"
                leadingIcon={<Upload04Icon aria-hidden />}
                disabled={!tariffLoaded}
                onClick={() => setOpenDialog('upload')}
              >
                {t('actions.upload')}
              </Button>
              <Button
                type="button"
                variant="ghost"
                leadingIcon={<Edit02Icon aria-hidden />}
                disabled={!tableVisible}
                onClick={() => setOpenDialog('rename')}
              >
                {t('actions.rename')}
              </Button>
              <Button
                type="button"
                variant="destructive-ghost"
                leadingIcon={<Delete02Icon aria-hidden />}
                disabled={!tableVisible}
                onClick={() => setOpenDialog('clear')}
              >
                {t('actions.clear')}
              </Button>
            </>
          ) : null}
        </div>

        <OwnTariffBody isPending={tariffQuery.isPending} tariff={tariff} />
      </div>

      <OwnShippingTariffUploadDialog
        orgId={orgId}
        storeId={storeId}
        open={openDialog === 'upload'}
        onOpenChange={closeDialog}
        currentTitle={version?.title ?? null}
      />
      <OwnShippingTariffRenameDialog
        orgId={orgId}
        storeId={storeId}
        open={openDialog === 'rename'}
        onOpenChange={closeDialog}
        currentTitle={version?.title ?? null}
      />
      <ConfirmDialog
        open={openDialog === 'clear'}
        onOpenChange={closeDialog}
        title={t('clearDialog.title')}
        description={t('clearDialog.description')}
        confirmLabel={t('clearDialog.confirm')}
        cancelLabel={t('clearDialog.cancel')}
        onConfirm={handleClear}
      />
    </SettingsSection>
  );
}

interface OwnTariffBodyProps {
  isPending: boolean;
  tariff: OwnShippingTariff | undefined;
}

/**
 * The loading, error, empty or table state of the section's body. Data wins over the query
 * status: the load error shows only when there is no tariff to show at all.
 */
function OwnTariffBody({ isPending, tariff }: OwnTariffBodyProps): React.ReactElement {
  const t = useTranslations('shipping.settings.ownTariff');
  const format = useFormatter();

  if (tariff === undefined && isPending) {
    return (
      <div
        role="status"
        aria-busy
        aria-label={t('loading')}
        className="border-border bg-card overflow-hidden rounded-md border"
      >
        {SKELETON_ROWS.map((row) => (
          <div
            key={row}
            className="border-border px-md py-sm gap-md flex items-center justify-between border-b last:border-b-0"
          >
            <Skeleton className="h-4 w-12" />
            <Skeleton className="h-4 w-20" />
            <Skeleton className="h-4 w-20" />
          </div>
        ))}
      </div>
    );
  }

  if (tariff === undefined) {
    return (
      <EmptyState icon={DOMAIN_ICONS.info} iconTone="destructive" title={t('loadError')} embedded />
    );
  }

  if (tariff.rows.length === 0) {
    // No version at all: never entered. A version without rows: the table was cleared.
    return (
      <EmptyState
        icon={DOMAIN_ICONS.shippingSource}
        title={tariff.version === null ? t('empty') : t('emptyCleared')}
        embedded
      />
    );
  }

  return (
    <div className="gap-xs flex flex-col">
      {/* One row per desi tier, so up to the API upload bound OWN_SHIPPING_TARIFF_MAX_DESI rows:
          the frame caps its height and, as a flex column, shrinks the table's own scroll area
          (the sticky header's scroller, both axes) instead of growing the page.
          Not virtualized on purpose: the stored table holds only the tiers with a price (an
          upload skips rows whose price is blank), and a real tariff is usually a few dozen
          rows. The worst case is OWN_SHIPPING_TARIFF_MAX_DESI rows inside the
          max-h-table-scroll frame, and the plan allows no new dependency, so
          @tanstack/react-virtual is not added. */}
      <div className="border-border bg-card max-h-table-scroll flex flex-col overflow-hidden rounded-md border">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>{t('columns.desi')}</TableHead>
              <TableHead data-numeric="true">{t('columns.priceNet')}</TableHead>
              <TableHead data-numeric="true">{t('columns.priceGross')}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {tariff.rows.map((row) => (
              <TableRow key={row.desi}>
                <TableCell className="tabular-nums">{row.desi}</TableCell>
                <TableCell data-numeric="true">
                  <Currency value={row.priceNet} />
                </TableCell>
                <TableCell data-numeric="true">
                  {row.priceGross !== null ? (
                    <Currency value={row.priceGross} />
                  ) : (
                    <span className="text-muted-foreground-dim">{EM_DASH}</span>
                  )}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </div>
      {tariff.vatRate !== null ? (
        <p className="text-muted-foreground text-xs">
          {t('vatNote', {
            // The rate is a percent as a decimal string; formatted for display only.
            rate: format.number(new Decimal(tariff.vatRate).toNumber(), 'amount'),
          })}
        </p>
      ) : null}
    </div>
  );
}
