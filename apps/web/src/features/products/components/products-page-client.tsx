'use client';

import { CAPABILITIES } from '@pazarsync/utils';
import { Tag01Icon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { PageHeader } from '@/components/patterns/page-header';
import { SyncCenter } from '@/components/patterns/sync-center';
import { Button } from '@/components/ui/button';
import { CostProfilesPanel } from '@/features/costs/components/cost-profiles-panel';
import { useCostProfile } from '@/features/costs/hooks/use-cost-profile';
import type { CostProfileListItem } from '@/features/costs/types/cost-profile.types';
import { PageSyncControl } from '@/features/sync/components/page-sync-control';
import { PageSyncFooterTrace } from '@/features/sync/components/page-sync-footer-trace';
import { StaleDataBanner } from '@/features/sync/components/stale-data-banner';
import { useStoreSyncs } from '@/features/sync/hooks/use-store-syncs';
import { toSyncCenterLogs } from '@/features/sync/lib/derive-sync-snapshot';
import { ApiError } from '@/lib/api-error';
import { returnFocusOnClose } from '@/lib/is-focus-lost';
import { useUrlSearchDraft } from '@/lib/use-url-search-draft';
import { useCan } from '@/providers/current-scope';

import { useProductFacets } from '../hooks/use-product-facets';
import { useProductFilterFields } from '../hooks/use-product-filter-fields';
import { useProducts } from '../hooks/use-products';
import { useProductsFilters } from '../hooks/use-products-filters';
import { useRefreshProducts } from '../hooks/use-refresh-products';
import { aggregateMissingShipping } from '../lib/aggregate-missing-shipping';
import { pageToStepBackTo, resolveProductsEmptyVariant } from '../lib/products-empty-variant';
import { filtersToListProductsArgs } from '../lib/products-filter-fields';

import { MissingCostWarningBanner } from './missing-cost-warning-banner';
import { ProductsMissingShippingBanner } from './missing-shipping-banner';
import { ProductsEmptyState } from './products-empty-state';
import { ProductsSummary } from './products-summary';
import { ProductsTable } from './products-table';
import { type ProductsOverrideTab } from './products-tab-strip';

interface ProductsPageClientProps {
  orgId: string | null;
  storeId: string | null;
  pageTitle: string;
  pageIntent: string;
}

/**
 * Top-level client component for the products page. Owns:
 *   - URL state (via useProductsFilters / nuqs) — q, filters (FilterRow[]
 *     carrying status/brand/category and the range dimensions),
 *     overrideMissing, productId, costProfileId, page, perPage, sort.
 *   - Server state (via useProducts / useProductFacets — React Query).
 *   - Sync surface (active sync logs via REST + Realtime overlay). Freshness
 *     and the manual PRODUCTS trigger live in the header's PageSyncControl; the
 *     SyncCenter sheet is a history-only surface here.
 *   - The cost profiles side panel, opened from the header; its link to the
 *     products of a profile sets the costProfileId filter here.
 *   - Composition of header + tab strip + table + sync center.
 *
 * The toolbar (search input + the advancedFilter add-button/chip row) and
 * pagination footer are mounted inside ProductsTable's render-prop slots so
 * the table-bordered card frames the whole control surface visually.
 */
export function ProductsPageClient({
  orgId,
  storeId,
  pageTitle,
  pageIntent,
}: ProductsPageClientProps): React.ReactElement {
  const t = useTranslations('products.filters');
  const tPage = useTranslations('products.page');
  const { filters, setFilters, replacePage, dropCostProfile } = useProductsFilters();
  // Stable while the filter setter is, so an unrelated re-render does not restart the debounce.
  const writeSearch = React.useCallback(
    // setFilters also moves to page 1 and clears a deep-linked productId.
    (search: string): void => void setFilters({ q: search }),
    [setFilters],
  );
  // The box keeps its own text; the trimmed search lands in the URL once per settled edit.
  const {
    search: q,
    draft: qInput,
    setDraft: setQInput,
  } = useUrlSearchDraft(filters.q, writeSearch);
  const [syncCenterOpen, setSyncCenterOpen] = React.useState(false);
  const [costProfilesOpen, setCostProfilesOpen] = React.useState(false);
  // The panel has no trigger of its own: this button takes the focus back when it closes.
  const costProfilesButtonRef = React.useRef<HTMLButtonElement | null>(null);

  const noStoreSelected = orgId === null || storeId === null;

  // Names the filter's chip and tells which store the profile belongs to.
  const profileQuery = useCostProfile(
    orgId,
    filters.costProfileId.length > 0 ? filters.costProfileId : null,
    { silent: true },
  );
  // A profile belongs to one store, but the URL keeps the filter through a store or org switch
  // (Back or an old link can bring one too), and there it matches no product. Such a filter is
  // left out of the request and the chip at once, and the effect below takes it out of the URL.
  // A 404 is a profile of another org or of a store the reader has no access to.
  const isProfileOfAnotherStore =
    !noStoreSelected &&
    ((profileQuery.data !== undefined && profileQuery.data.storeId !== storeId) ||
      (profileQuery.error instanceof ApiError && profileQuery.error.status === 404));
  const hasProfileFilter = filters.costProfileId.length > 0 && !isProfileOfAnotherStore;
  React.useEffect(() => {
    if (isProfileOfAnotherStore) void dropCostProfile();
  }, [isProfileOfAnotherStore, dropCostProfile]);

  // No status chip means no status param: the backend applies its default
  // listing scope (not delisted, not archived), so the page never narrows
  // the list on its own. The trimmed search drives the request, its query key
  // and the selection's rowSetKey together.
  const listArgs = noStoreSelected
    ? null
    : filtersToListProductsArgs(orgId, storeId, {
        ...filters,
        q,
        // What the URL holds once the filter is dropped, so the list is asked for only once.
        ...(isProfileOfAnotherStore ? { costProfileId: '', page: 1 } : {}),
      });
  const productsQuery = useProducts(listArgs);
  const facetsQuery = useProductFacets(orgId, storeId);
  const { activeSyncs, recentSyncs } = useStoreSyncs(storeId);
  const filterFields = useProductFilterFields(facetsQuery.data);
  const refresh = useRefreshProducts(orgId, storeId);
  // The same capability that hides the header's sync control (useStartPageSync),
  // so the empty state never asks a reader to run a sync they cannot start.
  const canSync = useCan(CAPABILITIES.SYNC_TRIGGER);

  // A page that came back empty past the new last page (the seller emptied
  // the last page of an override tab) moves back to that last page. The URL
  // is the external state being synced, hence an effect; replacePage is
  // idempotent, so a re-run before the URL settles is harmless.
  const stepBackPage =
    productsQuery.data === undefined
      ? null
      : pageToStepBackTo({
          page: filters.page,
          rowCount: productsQuery.data.data.length,
          totalPages: productsQuery.data.pagination.totalPages,
        });
  React.useEffect(() => {
    if (stepBackPage !== null) void replacePage(stepBackPage);
  }, [stepBackPage, replacePage]);

  if (noStoreSelected) {
    return (
      <>
        <PageHeader variant="framed" title={pageTitle} intent={pageIntent} />
        <ProductsEmptyState variant="no-store" />
      </>
    );
  }

  const data = productsQuery.data?.data ?? [];
  const pagination = productsQuery.data?.pagination ?? {
    page: filters.page,
    perPage: filters.perPage,
    total: 0,
    totalPages: 0,
  };

  // Aggregate per-page non-OK shipping estimates for the banner.
  // Computed in render — `aggregateMissingShipping` is O(n) over the
  // page's variants (≤ perPage products × variants), well within
  // render budget. Memoizing was considered and rejected: React's
  // reference-equality on `data` already short-circuits when the
  // upstream query result is identical.
  const shippingCounts = aggregateMissingShipping(data);

  const isInitialLoad = productsQuery.isLoading;
  const isEmptyAfterLoad = !isInitialLoad && data.length === 0;
  // A failed first fetch has no rows to fall back on: the table shows its
  // error state with a retry instead of an empty-state copy that would claim
  // the tab is clear. A failed background refetch keeps the cached rows.
  const listFailed = productsQuery.isError && productsQuery.data === undefined;
  // Advanced-filter chips are the filter system (status/brand/category all live
  // inside filters.filters); the search and the cost profile are the other two.
  const hasActiveSearchOrFilter = q.length > 0 || filters.filters.length > 0 || hasProfileFilter;

  function clearSearchAndFilters(): void {
    setQInput('');
    void setFilters({ q: '', filters: [], costProfileId: '', page: 1 });
  }

  // The panel counts a profile's variants over the default listing scope, so everything that
  // would narrow or replace that scope goes: the search, the advanced filters (a status one
  // replaces the scope) and the missing-cost or missing-desi tab. The list then shows exactly
  // the counted variants. The sort and the page size stay.
  function showProductsOfProfile(profile: CostProfileListItem): void {
    setQInput('');
    void setFilters({
      costProfileId: profile.id,
      q: '',
      filters: [],
      overrideMissing: null,
      page: 1,
    });
    setCostProfilesOpen(false);
  }

  // An archived profile is named as such: the rows' cost popovers do not list it.
  function profileChipLabel(): string {
    const profile = profileQuery.data;
    if (profile === undefined) return t('profileChipLoading');
    return profile.archivedAt === null
      ? t('profileChipLabel', { name: profile.name })
      : t('profileChipLabelArchived', { name: profile.name });
  }

  const syncCenterLogs = toSyncCenterLogs(activeSyncs, recentSyncs);

  const tabValue: ProductsOverrideTab = filters.overrideMissing ?? 'all';
  // Tab-aware empty-state variant: an empty missing-cost or missing-desi tab
  // reads as "you're all set", unless a search or filter is what emptied it.
  const emptyVariant = resolveProductsEmptyVariant({
    isEmptyAfterLoad,
    total: pagination.total,
    overrideMissing: filters.overrideMissing,
    hasActiveSearchOrFilter,
  });

  return (
    <>
      <div className="gap-lg flex flex-col">
        <PageHeader
          variant="framed"
          title={pageTitle}
          intent={pageIntent}
          summary={
            // Drop the summary strip only when the facets query errored AND no
            // prior data is cached; a stale-but-present count set keeps rendering
            // (React Query retains last success), so a background-refetch error
            // never leaves the strip stuck in an aria-busy skeleton.
            facetsQuery.isError && facetsQuery.data === undefined ? undefined : (
              <ProductsSummary counts={facetsQuery.data?.overrideCounts} />
            )
          }
          // Controls row: the cost profiles panel's button (every member may read the
          // profiles), then the unified PageSyncControl, which owns freshness + the manual
          // PRODUCTS sync trigger + the source breakdown popover. onFlowsSettled
          // invalidates the list + facet caches when a products-page sync
          // completes (there was never a standalone "Yenile" button here).
          actions={
            <>
              <Button
                ref={costProfilesButtonRef}
                type="button"
                variant="outline"
                size="sm"
                leadingIcon={<Tag01Icon />}
                onClick={() => setCostProfilesOpen(true)}
              >
                {tPage('costProfilesButton')}
              </Button>
              <PageSyncControl
                pageKey="products"
                onOpenHistory={() => setSyncCenterOpen(true)}
                onFlowsSettled={() => refresh.mutate()}
              />
            </>
          }
        />

        {/* Aged-data warning strip (in content flow, between header and table). */}
        <StaleDataBanner pageKey="products" />

        <MissingCostWarningBanner
          orgId={orgId}
          storeId={storeId}
          // The banner counts the whole store, and no variant of a product cost profile misses
          // its cost: a kept profile filter would open a shorter or an empty tab.
          onFilterClick={() =>
            void setFilters({ overrideMissing: 'cost', costProfileId: '', page: 1 })
          }
        />

        <ProductsMissingShippingBanner counts={shippingCounts} />

        <ProductsTable
          orgId={orgId}
          storeId={storeId}
          data={data}
          // The selection belongs to the list query the visible page came from: a new page,
          // per-page, search, filter, tab, sort, deep-linked product or store clears it.
          rowSetKey={JSON.stringify(listArgs)}
          // The step back to the last page reads as a load, not an empty page.
          loading={isInitialLoad || stepBackPage !== null}
          error={listFailed}
          onRetry={() => void productsQuery.refetch()}
          paginationLeading={<PageSyncFooterTrace pageKey="products" />}
          empty={
            emptyVariant !== undefined ? (
              <ProductsEmptyState
                variant={emptyVariant}
                onClearFilters={clearSearchAndFilters}
                canSync={canSync}
              />
            ) : undefined
          }
          pagination={pagination}
          q={qInput}
          overrideMissing={filters.overrideMissing}
          sort={filters.sort}
          filterFields={filterFields}
          filterRows={filters.filters}
          onFiltersApply={(rows) => void setFilters({ filters: rows, page: 1 })}
          onFiltersClear={clearSearchAndFilters}
          profileFilter={
            hasProfileFilter
              ? {
                  label: profileChipLabel(),
                  onRemove: () => void setFilters({ costProfileId: '' }),
                }
              : null
          }
          overrideTab={tabValue}
          overrideCounts={facetsQuery.data?.overrideCounts}
          facetsLoading={facetsQuery.isLoading}
          onOverrideTabChange={(next) =>
            void setFilters({
              overrideMissing: next === 'all' ? null : next,
              page: 1,
            })
          }
          onSearchChange={setQInput}
          onSortChange={(next) => void setFilters({ sort: next })}
          onPageChange={(next) => void setFilters({ page: next })}
          onPerPageChange={(next) => void setFilters({ perPage: next, page: 1 })}
        />
      </div>

      <CostProfilesPanel
        orgId={orgId}
        storeId={storeId}
        open={costProfilesOpen}
        onOpenChange={setCostProfilesOpen}
        onShowProducts={showProductsOfProfile}
        onCloseAutoFocus={(event) => returnFocusOnClose(event, costProfilesButtonRef.current)}
      />

      <SyncCenter
        open={syncCenterOpen}
        onOpenChange={setSyncCenterOpen}
        logs={syncCenterLogs}
        // History-only surface: the manual PRODUCTS trigger lives solely in the
        // header's PageSyncControl (single source of truth), matching the
        // orders/returns pages. Duplicating it here raced the shared cooldown.
        triggers={[]}
      />
    </>
  );
}
