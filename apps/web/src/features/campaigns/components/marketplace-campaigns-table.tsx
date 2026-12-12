'use client';

import { type ColumnDef } from '@tanstack/react-table';
import { Delete02Icon, Megaphone01Icon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { BulkActionBar } from '@/components/patterns/bulk-action-bar';
import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { DataTable } from '@/components/patterns/data-table';
import { DataTablePagination } from '@/components/patterns/data-table-pagination';
import {
  ROW_ACTIONS_COLUMN_ID,
  createRowActionsColumn,
  type RowAction,
} from '@/components/patterns/data-table-row-actions';
import { TableNoResultsState } from '@/components/patterns/data-table-states';
import { DataTableToolbar } from '@/components/patterns/data-table-toolbar';
import { EmptyState } from '@/components/patterns/empty-state';
import { Checkbox } from '@/components/ui/checkbox';
import { SoftSquareIcon } from '@/components/ui/soft-square-icon';

import { UPLOAD_GATES } from '../lib/campaign-access';
import { useCampaignAccess } from '../lib/campaign-access-context';
import { useDescribeDiscountConfig } from '../lib/discount-config';
import { statusForRow, type MarketplaceCampaignListRow } from '../lib/marketplace-campaign-list';

import { CampaignUploadButton } from './campaign-upload-button';
import { DiscountTypeBadge } from './discount-type-badge';
import { MarketplaceCampaignFundingBadge } from './marketplace-campaign-funding-badge';
import { MarketplaceCampaignPeriod } from './marketplace-campaign-period';
import { MarketplaceCampaignStatusBadge } from './marketplace-campaign-status-badge';

export interface MarketplaceCampaignsTableProps {
  /** Already filtered (search + status) by the parent; the table only paginates/sorts. */
  rows: MarketplaceCampaignListRow[];
  actions: RowAction<MarketplaceCampaignListRow>[];
  /** FilterTabs (status) mounted in the table's tab strip. */
  tabsNode: React.ReactNode;
  searchValue: string;
  onSearchChange: (next: string) => void;
  /**
   * Parent-computed "any filter active?" — search/status live OUTSIDE TanStack columnFilters
   * (the parent pre-filters `rows`), so both the no-results body and the toolbar's clear ghost
   * read this signal instead of a synthetic columnFilters mirror.
   */
  hasActiveFilters: boolean;
  onClearFilters: () => void;
  onOpen: (id: string) => void;
  /** The first-run empty state's call to action (opens the upload dialog). */
  onUpload: () => void;
  onDeleteMany: (ids: string[]) => void;
  /** Forwarded to DataTable: skeleton rows while the list query is in flight. */
  loading?: boolean;
  /**
   * Identity of the row set the table shows (store, status tab, search). A change returns the
   * table to page 1 and clears the row selection (decision K2: a selection is valid only on the
   * visible page).
   */
  rowSetKey: string;
}

/**
 * The saved-uploads table for Kampanyalar (desktop; the mobile cards take over below `md`) — the
 * full DataTable feature set: a status tab strip, a toolbar (search + column visibility + clear),
 * sortable columns, row selection with a bulk-delete bar, and pagination. Search + status
 * filtering are owned by the parent so the desktop and mobile controls stay in sync. Like the
 * İndirimler list the name cell carries a one-line kurgu summary next to a kurgu badge column;
 * on top of it a campaign row shows Trendyol's funding rate and the campaign window.
 */
export function MarketplaceCampaignsTable({
  rows,
  actions,
  tabsNode,
  searchValue,
  onSearchChange,
  hasActiveFilters,
  onClearFilters,
  onOpen,
  onUpload,
  onDeleteMany,
  loading = false,
  rowSetKey,
}: MarketplaceCampaignsTableProps): React.ReactElement {
  const tCols = useTranslations('marketplaceCampaignsPage.list.columns');
  const tList = useTranslations('marketplaceCampaignsPage.list');
  const tEmpty = useTranslations('marketplaceCampaignsPage.list.empty');
  const tBulk = useTranslations('marketplaceCampaignsPage.list.bulk');
  const describeConfig = useDescribeDiscountConfig();
  // Row selection exists only for bulk delete, so a member who cannot write gets no checkboxes.
  const { canWrite, upload } = useCampaignAccess();

  // Holds the ids to bulk-delete plus a reset bound to the live table instance, so confirming
  // the delete also clears row selection (the raw rowSelection record isn't auto-pruned when the
  // deleted rows leave the data).
  const [bulk, setBulk] = React.useState<{ ids: string[]; resetSelection: () => void } | null>(
    null,
  );

  const columns = React.useMemo<ColumnDef<MarketplaceCampaignListRow>[]>(() => {
    const selectColumn: ColumnDef<MarketplaceCampaignListRow> = {
      id: 'select',
      enableSorting: false,
      enableHiding: false,
      header: ({ table }) => (
        <Checkbox
          checked={
            table.getIsAllPageRowsSelected() ||
            (table.getIsSomePageRowsSelected() && 'indeterminate')
          }
          onCheckedChange={(value) => table.toggleAllPageRowsSelected(!!value)}
          aria-label={tList('selectAll')}
          className="cursor-pointer"
        />
      ),
      cell: ({ row }) => (
        <Checkbox
          checked={row.getIsSelected()}
          onCheckedChange={(value) => row.toggleSelected(!!value)}
          aria-label={tList('selectRow')}
          className="cursor-pointer"
        />
      ),
    };
    return [
      ...(canWrite ? [selectColumn] : []),
      {
        id: 'name',
        header: () => tCols('name'),
        meta: { label: tCols('name') },
        cell: ({ row }) => (
          <div className="gap-sm flex items-center">
            <SoftSquareIcon tone="primary" variant="soft" size="md">
              <Megaphone01Icon />
            </SoftSquareIcon>
            <div className="min-w-0">
              <div className="text-foreground truncate text-sm font-semibold">
                {row.original.name}
              </div>
              <div className="text-muted-foreground text-2xs truncate">
                {describeConfig(row.original)}
              </div>
            </div>
          </div>
        ),
      },
      {
        // accessorFn unlocks getCanSort(); the custom cell renders the kurgu badge.
        id: 'type',
        accessorFn: (row) => row.discountType,
        header: () => tCols('type'),
        meta: { label: tCols('type') },
        cell: ({ row }) => <DiscountTypeBadge type={row.original.discountType} />,
      },
      {
        // Sorts by rate; the cell stays empty for an unfunded (0 %) campaign.
        id: 'funding',
        accessorFn: (row) => Number(row.trendyolFundingPct),
        header: () => tCols('funding'),
        meta: { label: tCols('funding') },
        cell: ({ row }) => (
          <MarketplaceCampaignFundingBadge fundingPct={row.original.trendyolFundingPct} />
        ),
      },
      {
        // ISO strings sort chronologically; a missing window sorts first.
        id: 'period',
        accessorFn: (row) => row.startsAt ?? '',
        header: () => tCols('period'),
        meta: { label: tCols('period') },
        cell: ({ row }) => (
          <MarketplaceCampaignPeriod
            startsAt={row.original.startsAt}
            endsAt={row.original.endsAt}
          />
        ),
      },
      {
        id: 'products',
        accessorFn: (row) => row.itemCount,
        header: () => tCols('products'),
        meta: { numeric: true, label: tCols('products') },
        cell: ({ row }) => (
          <span className="text-foreground font-semibold tabular-nums">
            {row.original.itemCount}
          </span>
        ),
      },
      {
        // Priced / total — the seller's core "how far am I" signal.
        id: 'selected',
        accessorFn: (row) => row.selectedCount,
        header: () => tCols('selected'),
        meta: { numeric: true, label: tCols('selected') },
        cell: ({ row }) => (
          <span className="tabular-nums">
            <span className="text-foreground font-semibold">{row.original.selectedCount}</span>
            <span className="text-muted-foreground">/{row.original.itemCount}</span>
          </span>
        ),
      },
      {
        id: 'status',
        accessorFn: (row) => (row.exported ? 1 : 0),
        header: () => tCols('status'),
        meta: { label: tCols('status') },
        cell: ({ row }) => <MarketplaceCampaignStatusBadge status={statusForRow(row.original)} />,
      },
      createRowActionsColumn<MarketplaceCampaignListRow>(actions),
    ];
  }, [canWrite, tCols, tList, describeConfig, actions]);

  return (
    <>
      <DataTable<MarketplaceCampaignListRow, unknown>
        columns={columns}
        data={rows}
        loading={loading}
        rowSetKey={rowSetKey}
        getRowId={(row) => row.id}
        enableRowSelection={canWrite}
        onRowClick={(row) => onOpen(row.id)}
        hasActiveFilters={hasActiveFilters}
        onClearFilters={onClearFilters}
        initialColumnPinning={{ right: [ROW_ACTIONS_COLUMN_ID] }}
        tabs={tabsNode}
        toolbar={(table) => (
          <DataTableToolbar
            table={table}
            searchValue={searchValue}
            onSearchChange={onSearchChange}
            searchPlaceholder={tList('search')}
            hasActiveFilters={hasActiveFilters}
            onClearFilters={onClearFilters}
          />
        )}
        pagination={(table) => <DataTablePagination table={table} />}
        fab={
          canWrite
            ? (table) => {
                const selected = table.getSelectedRowModel().rows;
                return (
                  <BulkActionBar
                    selectedCount={selected.length}
                    onClear={() => table.resetRowSelection()}
                    countLabel={(count) => tBulk('selected', { count })}
                    actions={[
                      {
                        id: 'delete',
                        label: tBulk('delete'),
                        icon: <Delete02Icon />,
                        tone: 'destructive',
                        onClick: () =>
                          setBulk({
                            ids: selected.map((row) => row.original.id),
                            resetSelection: () => table.resetRowSelection(),
                          }),
                      },
                    ]}
                  />
                );
              }
            : undefined
        }
        noResultsState={<TableNoResultsState onClearFilters={onClearFilters} />}
        empty={
          <EmptyState
            embedded
            icon={Megaphone01Icon}
            title={tEmpty('title')}
            description={tEmpty('description')}
            // The platform sentence stands once, at the tab row; here the button is only disabled.
            action={
              upload === UPLOAD_GATES.HIDDEN ? undefined : (
                <CampaignUploadButton withNote={false} label={tEmpty('cta')} onClick={onUpload} />
              )
            }
          />
        }
      />

      <ConfirmDialog
        open={bulk !== null}
        onOpenChange={(open) => {
          if (!open) setBulk(null);
        }}
        title={tBulk('deleteTitle')}
        description={tBulk('deleteDescription', { count: bulk?.ids.length ?? 0 })}
        confirmLabel={tBulk('deleteConfirm')}
        onConfirm={() => {
          if (bulk !== null) {
            onDeleteMany(bulk.ids);
            bulk.resetSelection();
          }
          setBulk(null);
        }}
      />
    </>
  );
}
