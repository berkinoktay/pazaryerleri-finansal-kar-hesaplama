'use client';

import { useFormatter, useTranslations } from 'next-intl';
import { parseAsString, parseAsStringEnum, useQueryStates } from 'nuqs';
import * as React from 'react';

import { ConfirmDialog } from '@/components/patterns/confirm-dialog';
import { FilterTabs } from '@/components/patterns/filter-tabs';
import { PageHeader } from '@/components/patterns/page-header';
import { normalizeSearchTerm } from '@/lib/search-term';

import type { CommissionTariffListItem } from '../api/list-tariffs.api';
import {
  matchesTariffQuery,
  summarizeTariffList,
  toListRows,
  type TariffListRow,
} from '../lib/commission-tariff-list';
import type { TariffValidity } from '../types';

import { CampaignReadOnlyNotice } from './campaign-read-only-notice';
import { CampaignUploadButton } from './campaign-upload-button';
import { CommissionTariffListSummary } from './commission-tariff-list-summary';
import { CommissionTariffListTable } from './commission-tariff-list-table';
import { useTariffRowActions } from './use-tariff-row-actions';

type StatusFilter = 'all' | TariffValidity | 'draft';

export interface CommissionTariffsListViewProps {
  /** The selected store: part of the table's row-set identity, so a store switch starts over. */
  storeId: string;
  items: readonly CommissionTariffListItem[];
  onOpen: (id: string) => void;
  onCreate: () => void;
  onExport: (id: string) => void;
  onDelete: (id: string) => void;
  /**
   * List query in flight: the full chrome (header, summary strip, tab strip,
   * table shell) stays mounted while the summary cells, tab counts, and table
   * body swap to skeletons — no generic gray-bar page.
   */
  loading?: boolean;
}

/**
 * The route-open LIST screen for Product Commission Tariffs. Always renders the
 * full shell — header + actions, summary strip, then one data panel with a
 * status tab strip, a search + column-visibility toolbar, sortable columns,
 * row selection + bulk delete, and pagination. The "no tariffs yet" case lives
 * as an empty state INSIDE the panel so the page never collapses to an empty
 * page. Search + status filtering are owned here so every control stays in sync.
 */
export function CommissionTariffsListView({
  storeId,
  items,
  onOpen,
  onCreate,
  onExport,
  onDelete,
  loading = false,
}: CommissionTariffsListViewProps): React.ReactElement {
  const t = useTranslations('campaignsPages.productCommissionTariffs');
  const tList = useTranslations('commissionTariffsPage.list');
  const tTemplates = useTranslations('commissionTariffsPage.templates');
  const tFilters = useTranslations('commissionTariffsPage.filters');
  const tStatus = useTranslations('commissionTariffsPage.listStatus');

  // URL state (nuqs): search + status tab survive reload/share.
  const [urlFilters, setUrlFilters] = useQueryStates(
    {
      q: parseAsString.withDefault(''),
      status: parseAsStringEnum<StatusFilter>([
        'all',
        'active',
        'upcoming',
        'past',
        'draft',
      ]).withDefault('all'),
    },
    { history: 'push' },
  );
  const query = urlFilters.q;
  const statusFilter = urlFilters.status;
  // Per-keystroke q writes REPLACE (no letter-by-letter Back history);
  // the status tab keeps the hook-level push.
  const setQuery = (next: string): void => void setUrlFilters({ q: next }, { history: 'replace' });
  const setStatusFilter = (next: StatusFilter): void => void setUrlFilters({ status: next });
  const [deleteTarget, setDeleteTarget] = React.useState<TariffListRow | null>(null);

  const rows = React.useMemo(() => toListRows(items), [items]);
  const queryFiltered = React.useMemo(
    () => rows.filter((row) => matchesTariffQuery(row, query)),
    [rows, query],
  );
  const matchesStatus = React.useCallback(
    (row: TariffListRow): boolean =>
      statusFilter === 'all' ||
      (statusFilter === 'draft' ? row.validity === null : row.validity === statusFilter),
    [statusFilter],
  );
  const filtered = React.useMemo(
    () => queryFiltered.filter(matchesStatus),
    [queryFiltered, matchesStatus],
  );

  // Per-status counts over the search-filtered set, so the tabs reflect the search.
  const statusCounts = React.useMemo(() => {
    const counts = { all: queryFiltered.length, active: 0, upcoming: 0, past: 0, draft: 0 };
    for (const row of queryFiltered) {
      if (row.validity === null) counts.draft += 1;
      else counts[row.validity] += 1;
    }
    return counts;
  }, [queryFiltered]);

  const hasActiveFilters = query.trim() !== '' || statusFilter !== 'all';

  const stats = React.useMemo(() => summarizeTariffList(rows), [rows]);
  const format = useFormatter();

  const requestDelete = React.useCallback((row: TariffListRow) => setDeleteTarget(row), []);
  const actions = useTariffRowActions({ onOpen, onExport, onRequestDelete: requestDelete });

  const clearFilters = React.useCallback(
    () => void setUrlFilters({ q: '', status: 'all' }),
    [setUrlFilters],
  );
  const deleteMany = React.useCallback(
    (ids: string[]) => ids.forEach((id) => onDelete(id)),
    [onDelete],
  );

  // The data panel's top row: status tabs on the left, the page's primary
  // actions on the right — so "Upload Excel" sits next to the data it feeds,
  // not isolated in the page's far corner.
  const tabsRow = (
    <div className="gap-sm flex flex-wrap items-center justify-between">
      <FilterTabs
        value={statusFilter}
        onValueChange={setStatusFilter}
        loading={loading}
        aria-label={tList('filterLabel')}
        options={[
          { value: 'all', label: tFilters('all'), count: statusCounts.all },
          { value: 'active', label: tStatus('active'), count: statusCounts.active },
          { value: 'upcoming', label: tStatus('upcoming'), count: statusCounts.upcoming },
          { value: 'past', label: tStatus('past'), count: statusCounts.past },
          { value: 'draft', label: tStatus('draft'), count: statusCounts.draft },
        ]}
      />
      <CampaignUploadButton size="sm" label={tList('upload')} onClick={onCreate} />
    </div>
  );

  return (
    <div className="gap-lg flex flex-col">
      <PageHeader
        variant="framed"
        title={t('title')}
        intent={t('intent')}
        meta={
          stats.lastUpdatedAt !== null
            ? tList('lastUpdated', {
                date: format.dateTime(new Date(stats.lastUpdatedAt), 'short'),
              })
            : undefined
        }
        summary={<CommissionTariffListSummary stats={stats} loading={loading} />}
      />
      <CampaignReadOnlyNotice />

      <CommissionTariffListTable
        rows={filtered}
        loading={loading}
        // Store, status tab and search decide the row set: a change returns to page 1. The
        // normalized term keeps the page on a trailing space or a letter case change.
        rowSetKey={JSON.stringify([storeId, statusFilter, normalizeSearchTerm(query)])}
        actions={actions}
        tabsNode={tabsRow}
        searchValue={query}
        onSearchChange={setQuery}
        hasActiveFilters={hasActiveFilters}
        onClearFilters={clearFilters}
        onOpen={onOpen}
        onUpload={onCreate}
        onDeleteMany={deleteMany}
      />

      <ConfirmDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) setDeleteTarget(null);
        }}
        title={tTemplates('deleteTitle')}
        description={tTemplates('deleteDescription')}
        confirmLabel={tTemplates('deleteConfirm')}
        onConfirm={() => {
          if (deleteTarget !== null) onDelete(deleteTarget.id);
          setDeleteTarget(null);
        }}
      />
    </div>
  );
}
