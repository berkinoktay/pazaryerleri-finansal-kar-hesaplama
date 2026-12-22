'use client';

import { CAPABILITIES } from '@pazarsync/utils';
import { useQueryClient } from '@tanstack/react-query';
import { type ColumnDef, type Table as TanstackTable } from '@tanstack/react-table';
import {
  Alert02Icon,
  MedalFirstPlaceIcon,
  MedalSecondPlaceIcon,
  MedalThirdPlaceIcon,
} from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import { parseAsString, parseAsStringEnum, useQueryStates } from 'nuqs';
import * as React from 'react';

import { CopyableValue } from '@/components/patterns/copyable-value';
import { Currency } from '@/components/patterns/currency';
import { UnmatchedVariantBadge } from '@/components/patterns/unmatched-variant-badge';
import { DataTable } from '@/components/patterns/data-table';
import { DataTablePagination } from '@/components/patterns/data-table-pagination';
import { DataTableToolbar } from '@/components/patterns/data-table-toolbar';
import { EmptyState } from '@/components/patterns/empty-state';
import { FilterTabs } from '@/components/patterns/filter-tabs';
import { ImageCell } from '@/components/patterns/image-cell';
import { Button } from '@/components/ui/button';
import { CostEntryCell } from '@/features/costs/components/cost-entry-cell';
import type { QuickAmount } from '@/features/costs/types/cost-profile.types';
import {
  DesiCellPopover,
  type DesiEditableVariant,
} from '@/features/products/components/desi-cell-popover';
import { useIsMobile } from '@/hooks/use-mobile';
import { formatTrDecimal } from '@/lib/parse-tr-decimal';
import { foldSearchText, normalizeSearchTerm } from '@/lib/search-term';
import { useCan } from '@/providers/current-scope';

import type { TodayProductRow } from '../api/get-live-today-products.api';
import { useLiveTodayProducts } from '../hooks/use-live-today-products';
import { liveKeys } from '../query-keys';

type ProductsTab = 'all' | 'missing' | 'missingDesi';

interface LiveTodayProductsProps {
  orgId: string;
  storeId: string;
}

/** Podium medal for ranks 1-3 (neutral tone — amber is reserved for the cost CTA). */
function medalForRank(rank: number): React.ComponentType<{ className?: string }> | null {
  switch (rank) {
    case 1:
      return MedalFirstPlaceIcon;
    case 2:
      return MedalSecondPlaceIcon;
    case 3:
      return MedalThirdPlaceIcon;
    default:
      return null;
  }
}

/**
 * A missing desi shown to a member who cannot write: muted text, no action. (The cost
 * column's read-only face comes from the shared CostEntryCell.)
 */
function MissingInputText({ label }: { label: string }): React.ReactElement {
  return (
    <span className="gap-2xs text-muted-foreground inline-flex items-center text-xs whitespace-nowrap">
      <Alert02Icon aria-hidden className="size-icon-sm text-warning shrink-0" />
      {label}
    </span>
  );
}

interface CostActionProps {
  orgId: string;
  storeId: string;
  variantId: string;
  /**
   * Mapped from the row's backend status field (`costStatus === 'missing'`): the variant has
   * no purchase cost, even when an extra expense alone gives it a cost total.
   */
  isMissing: boolean;
  /** The backend's current cost total of the row; shown only when the cost is not missing. */
  currentCostTry: string | null;
  profileCount: number;
  quickAmount: QuickAmount | null;
  /** Names the product in the cell's accessible labels and the popover title. */
  productLabel: string;
  canWrite: boolean;
  onChanged: () => void;
}

/**
 * The cost control of a row with a variant: the shared CostEntryCell. A member who can write
 * types a purchase cost straight into the row (a missing row shows the outline warning
 * "add cost" action) and opens the cost popover from its details button; a member who cannot
 * write sees the amount as plain text with a details button that opens the read-only cost
 * breakdown, or a muted "no cost" line with no button (UX only; the backend refuses the write).
 *
 * The cost column renders it for both a costed and a missing row, and the cell keeps one root
 * in every state, so a row that flips between the two after a write or a refetch keeps its
 * typed draft, its open popover and its open dialogs instead of remounting them. The mobile
 * inline row of the product cell (MobileInlineInputs) renders it the same way, so both places
 * show the same control.
 */
function CostAction(props: CostActionProps): React.ReactElement {
  return (
    <CostEntryCell
      {...props}
      rowQueryKey={liveKeys.todayProducts(props.orgId, props.storeId)}
      missingTone="alert"
    />
  );
}

interface MissingDesiActionProps {
  orgId: string;
  storeId: string;
  variant: DesiEditableVariant;
  canWrite: boolean;
  onSaved: () => void;
}

/**
 * The missing-desi action of a row with a variant: the outline "Desi gir" action that opens the
 * products feature's DesiCellPopover, or a muted "no desi" line for a member who cannot write.
 * Shared by the desi column and the mobile inline row of the product cell.
 */
function MissingDesiAction({
  orgId,
  storeId,
  variant,
  canWrite,
  onSaved,
}: MissingDesiActionProps): React.ReactElement {
  const t = useTranslations('livePerformance.todayProducts');
  if (!canWrite) {
    return <MissingInputText label={t('desiMissingReadOnly')} />;
  }
  return (
    <DesiCellPopover orgId={orgId} storeId={storeId} variant={variant} onSaved={onSaved}>
      <Button type="button" size="sm" variant="outline" className="gap-2xs shrink-0">
        <Alert02Icon className="size-icon-sm text-warning" />
        {t('addDesiButton')}
      </Button>
    </DesiCellPopover>
  );
}

/** The desi fields DesiCellPopover edits, read from a row with a variant (column and inline row). */
function toDesiVariant(product: TodayProductRow, variantId: string): DesiEditableVariant {
  return {
    id: variantId,
    dimensionalWeight: product.dimensionalWeight,
    syncedDimensionalWeight: product.syncedDimensionalWeight,
    isDimensionalWeightOverridden: product.isDimensionalWeightOverridden,
  };
}

/** The cost facts CostAction reads from a row (column and inline row): backend fields only. */
function toCostFacts(
  product: TodayProductRow,
): Pick<CostActionProps, 'isMissing' | 'currentCostTry' | 'profileCount' | 'quickAmount'> {
  return {
    isMissing: product.costStatus === 'missing',
    currentCostTry: product.currentCostTry,
    profileCount: product.profileCount,
    quickAmount: product.quickAmount,
  };
}

interface MobileInlineInputsProps {
  orgId: string;
  storeId: string;
  product: TodayProductRow;
  canWrite: boolean;
  onChanged: () => void;
}

/** A known desi as read-only text: the desi column and the phone row of the product cell. */
function KnownDesiValue({ value }: { value: string }): React.ReactElement {
  return <span className="text-muted-foreground tabular-nums">{formatTrDecimal(value)}</span>;
}

/**
 * Phone only: the cost and desi columns are hidden on a phone (`meta.phoneHidden`), so the
 * product cell shows the cost control and the desi once, in a wrapping row under the identity
 * line. The cost control shows for every row with a variant, costed or missing, so a cost
 * typed or a first profile attached from it keeps its draft, popover and dialogs (the same
 * CostAction root as the column); the desi shows as text when it is known (a seller desi of
 * 0 included) and as its action when it is missing, and a digital product (no desi, not
 * missing) shows none. A row without a variant shows nothing here: the cost column's
 * costed-without-variant amount has no counterpart because the backend never produces that
 * row (a variant-less row is always missing), so that defensive branch stays unreachable on a
 * phone. It reads the viewport itself, so a breakpoint change re-renders only this row and
 * never rebuilds the table's cells. useIsMobile is false on the server and the first client
 * render, so nothing renders before mount (no hydration mismatch).
 */
function MobileInlineInputs({
  orgId,
  storeId,
  product,
  canWrite,
  onChanged,
}: MobileInlineInputsProps): React.ReactElement | null {
  const t = useTranslations('livePerformance.todayProducts');
  const isMobile = useIsMobile();
  const { variantId } = product;
  if (!isMobile || variantId === null) return null;

  const costed = product.costStatus === 'costed';
  // A costed row without an amount shows a dash in the column; nothing to repeat here.
  const showCost = !costed || product.currentCostTry !== null;
  const knownDesi = product.isDimensionalWeightMissing ? null : product.dimensionalWeight;
  const showDesi = product.isDimensionalWeightMissing || knownDesi !== null;
  if (!showCost && !showDesi) return null;

  return (
    <div className="gap-sm flex flex-wrap items-center">
      {showCost ? (
        <span className="gap-sm inline-flex items-center">
          {costed ? (
            <span className="text-muted-foreground text-xs">{t('columns.cost')}</span>
          ) : null}
          <CostAction
            orgId={orgId}
            storeId={storeId}
            variantId={variantId}
            {...toCostFacts(product)}
            productLabel={product.productName ?? product.barcode}
            canWrite={canWrite}
            onChanged={onChanged}
          />
        </span>
      ) : null}
      {product.isDimensionalWeightMissing ? (
        <MissingDesiAction
          orgId={orgId}
          storeId={storeId}
          variant={toDesiVariant(product, variantId)}
          canWrite={canWrite}
          onSaved={onChanged}
        />
      ) : null}
      {knownDesi !== null ? (
        <span className="gap-sm inline-flex items-center">
          <span className="text-muted-foreground text-xs">{t('columns.desi')}</span>
          <KnownDesiValue value={knownDesi} />
        </span>
      ) : null}
    </div>
  );
}

/**
 * "Bugün Sipariş Alan Ürünler" — one row per product variant that sold today,
 * merged over orders ∪ buffer. A single DataTable: client-side sort (default
 * units desc), Tümü / Maliyet bekleyen / Desi bekleyen tabs, product-name
 * search, and pagination — the dataset is bounded to today's distinct products
 * so it loads fully. The Sıra column awards a neutral podium medal to the
 * current-sort top-3; the Maliyet column renders the shared CostEntryCell: the
 * product's current cost (the backend's total, quick amount included) when
 * costed, else an outline "add cost" action. Either one opens an in-row field
 * that writes the purchase cost directly; a details button beside it opens the
 * variant-level cost popover (purchase cost, extra expenses, attach, detach).
 * The Desi column shows the effective desi, else an inline "Desi gir" action
 * (the products feature's DesiCellPopover) when the backend flags it missing.
 * On a phone those two columns are hidden (meta.phoneHidden) and the product
 * cell shows the cost control and the desi once under the identity line
 * (MobileInlineInputs: the cost control of every row with a variant, the desi
 * as text when known or its action when missing). On a wider screen nothing
 * extra renders.
 * Both write controls need DATA_WRITE: a member who cannot write sees the
 * amount as plain text (with a details button that opens the read-only cost
 * breakdown), or a muted "no cost" / "no desi" line with no button (UX only;
 * the backend refuses the write). No per-product profit. Realtime invalidation
 * (liveKeys.all) refetches on order / buffer / cost changes; a cost or desi
 * saved here also refreshes the live queries directly, because an order that
 * still waits on the other input keeps its buffer row unchanged and so emits
 * no realtime event.
 */
export function LiveTodayProducts({ orgId, storeId }: LiveTodayProductsProps): React.ReactElement {
  const t = useTranslations('livePerformance.todayProducts');
  const query = useLiveTodayProducts(orgId, storeId);
  const queryClient = useQueryClient();
  // Gates the cost and desi write controls (UX only; the backend refuses the write).
  const canWrite = useCan(CAPABILITIES.DATA_WRITE);
  // Stable identity: it is a `columns` dependency, and a fresh function per
  // render would rebuild the cells (closing an open popover mid-save).
  // The cost and desi write hooks already refresh the live root before this
  // callback runs; `cancelRefetch: false` joins that in-flight fetch instead
  // of cancelling it and sending a second request.
  const refreshLive = React.useCallback(
    () => void queryClient.invalidateQueries({ queryKey: liveKeys.all }, { cancelRefetch: false }),
    [queryClient],
  );
  // Stable reference (`?? []` makes a fresh array each render) so the derived
  // memos below don't recompute on every render.
  const queryRows = query.data?.data;
  const allRows = React.useMemo(() => queryRows ?? [], [queryRows]);

  // URL state (nuqs) — tab + search survive reload/share; param names are
  // products-prefixed because the orders table on the same page owns
  // `ordersFilter`.
  const [{ productsTab: tab, productsQ: search }, setUrlState] = useQueryStates({
    productsTab: parseAsStringEnum<ProductsTab>(['all', 'missing', 'missingDesi']).withDefault(
      'all',
    ),
    productsQ: parseAsString.withDefault(''),
  });
  const setTab = (next: ProductsTab): void => void setUrlState({ productsTab: next });
  const setSearch = (next: string): void => void setUrlState({ productsQ: next });

  const missingCount = React.useMemo(
    () => allRows.filter((row) => row.costStatus === 'missing').length,
    [allRows],
  );

  // The backend owns the missing-desi rule (a 0 desi or a digital product is
  // not missing); the web only reads the flag.
  const missingDesiCount = React.useMemo(
    () => allRows.filter((row) => row.isDimensionalWeightMissing).length,
    [allRows],
  );

  // The normalized search term: the filter below matches it, and the table's row-set key
  // reads it, so an edit that keeps the matches (a trailing space, a letter case) keeps the page.
  const term = normalizeSearchTerm(search);

  // Tab + search filter the data array client-side (the table then sorts /
  // paginates the result). hasActiveFilters drives the empty-vs-no-results split.
  const rows = React.useMemo(() => {
    return allRows.filter((row) => {
      if (tab === 'missing' && row.costStatus !== 'missing') return false;
      if (tab === 'missingDesi' && !row.isDimensionalWeightMissing) return false;
      // Çözülemeyen satırın aranabilir kimliği barkoddur (ürün adı yok).
      const haystack = row.productName ?? row.barcode;
      if (term !== '' && !foldSearchText(haystack).includes(term)) return false;
      return true;
    });
  }, [allRows, tab, term]);

  const hasActiveFilters = tab !== 'all' || search.trim() !== '';

  const clearFilters = React.useCallback(
    () => void setUrlState({ productsTab: 'all', productsQ: '' }),
    [setUrlState],
  );

  const columns = React.useMemo<ColumnDef<TodayProductRow>[]>(
    () => [
      {
        id: 'rank',
        header: () => t('columns.rank'),
        enableSorting: false,
        enableHiding: false,
        cell: ({ row, table }) => {
          // O(n) findIndex per row (O(n²)/table render) — acceptable only because today's
          // distinct-product set is bounded; do not copy into an unbounded table.
          const position = table.getSortedRowModel().rows.findIndex((r) => r.id === row.id) + 1;
          const Medal = medalForRank(position);
          if (Medal === null) {
            return <span className="text-muted-foreground tabular-nums">{position}</span>;
          }
          return (
            <span className="inline-flex items-center justify-center">
              <Medal aria-hidden className="size-icon-lg text-foreground" />
              <span className="sr-only">{t('rankLabel', { rank: position })}</span>
            </span>
          );
        },
      },
      {
        accessorKey: 'productName',
        header: () => t('columns.product'),
        // Loaded cell is image + name + identifier line — preview the same
        // footprint so rows keep their height while loading.
        meta: { label: t('columns.product'), skeleton: 'identity' },
        cell: ({ row }) => {
          const product = row.original;
          // Çözülemeyen satır (görünürlük sözleşmesi, spec 2026-06-12 §7):
          // kimlik ham barkoda düşer + "Eşleşme bekliyor" rozeti — satır asla
          // sessizce kaybolmaz. Eager onarım sonrası nadir istisna halidir.
          return (
            <div className="gap-sm flex items-center">
              <ImageCell
                src={product.thumbUrl}
                alt={product.productName ?? product.barcode}
                size="md"
              />
              <div className="gap-3xs flex min-w-0 flex-col">
                <span className="text-foreground line-clamp-1 text-sm font-medium">
                  {product.productName ?? product.barcode}
                </span>
                <div className="gap-x-sm gap-y-3xs flex flex-wrap items-center">
                  {product.unresolved ? (
                    <UnmatchedVariantBadge
                      className="w-fit"
                      vendorMissing={product.vendorMissing}
                    />
                  ) : null}
                  {/* Trendyol sync stores a missing stock code as '' rather than null. */}
                  {product.stockCode !== null && product.stockCode !== '' ? (
                    <CopyableValue value={product.stockCode} label={t('stockCodeLabel')}>
                      <span className="text-muted-foreground font-mono text-xs">
                        {product.stockCode}
                      </span>
                    </CopyableValue>
                  ) : null}
                  <CopyableValue value={product.barcode} label={t('barcodeLabel')}>
                    <span className="text-muted-foreground font-mono text-xs">
                      {product.barcode}
                    </span>
                  </CopyableValue>
                </div>
                <MobileInlineInputs
                  orgId={orgId}
                  storeId={storeId}
                  product={product}
                  canWrite={canWrite}
                  onChanged={refreshLive}
                />
              </div>
            </div>
          );
        },
      },
      {
        accessorKey: 'orderCount',
        header: () => t('columns.orderCount'),
        meta: { numeric: true, label: t('columns.orderCount') },
        cell: ({ row }) => <span className="tabular-nums">{row.original.orderCount}</span>,
      },
      {
        accessorKey: 'unitsSold',
        header: () => t('columns.unitsSold'),
        meta: { numeric: true, label: t('columns.unitsSold') },
        cell: ({ row }) => (
          <span className="text-foreground font-medium tabular-nums">{row.original.unitsSold}</span>
        ),
      },
      {
        id: 'revenue',
        // Sort-only float coercion of the Decimal string; the displayed value stays the
        // exact Decimal string via <Currency> below. Float rounding only affects ordering.
        accessorFn: (row) => Number(row.revenue),
        header: () => t('columns.revenue'),
        meta: { numeric: true, label: t('columns.revenue') },
        cell: ({ row }) => <Currency value={row.original.revenue} />,
      },
      {
        id: 'cost',
        header: () => t('columns.cost'),
        enableSorting: false,
        meta: { label: t('columns.cost'), phoneHidden: true },
        // Both write branches render the same CostAction (one CostEntryCell
        // root), so a row that flips between costed and missing after a write
        // or a refetch keeps its typed draft, open popover or open dialog
        // instead of remounting it. The row facts come from row.original, so
        // the columns memo gains no dependency.
        cell: ({ row }) => {
          const product = row.original;
          if (product.costStatus === 'costed') {
            if (product.currentCostTry === null) {
              return <span className="text-muted-foreground">—</span>;
            }
            // No variant to edit: the amount as text (CostAction shows it as
            // text too for a member without DATA_WRITE).
            if (product.variantId === null) {
              return <Currency value={product.currentCostTry} className="text-muted-foreground" />;
            }
            return (
              <CostAction
                orgId={orgId}
                storeId={storeId}
                variantId={product.variantId}
                {...toCostFacts(product)}
                productLabel={product.productName ?? product.barcode}
                canWrite={canWrite}
                onChanged={refreshLive}
              />
            );
          }
          // Çözülemeyen satıra maliyet bağlanamaz (variant yok) — attach CTA'sı
          // yerine nötr çizgi; kimlik rozetini ürün hücresi taşıyor.
          if (product.variantId === null) {
            return <span className="text-muted-foreground">—</span>;
          }
          return (
            <CostAction
              orgId={orgId}
              storeId={storeId}
              variantId={product.variantId}
              {...toCostFacts(product)}
              productLabel={product.productName ?? product.barcode}
              canWrite={canWrite}
              onChanged={refreshLive}
            />
          );
        },
      },
      {
        id: 'desi',
        header: () => t('columns.desi'),
        enableSorting: false,
        meta: { label: t('columns.desi'), phoneHidden: true },
        cell: ({ row }) => {
          const product = row.original;
          // An unresolved row has no variant to edit: a neutral dash.
          if (product.variantId === null) {
            return <span className="text-muted-foreground">—</span>;
          }
          if (product.isDimensionalWeightMissing) {
            return (
              <MissingDesiAction
                orgId={orgId}
                storeId={storeId}
                variant={toDesiVariant(product, product.variantId)}
                canWrite={canWrite}
                onSaved={refreshLive}
              />
            );
          }
          // A digital product without desi is not missing: no action, a neutral dash.
          if (product.dimensionalWeight === null) {
            return <span className="text-muted-foreground">—</span>;
          }
          return <KnownDesiValue value={product.dimensionalWeight} />;
        },
      },
    ],
    [t, orgId, storeId, refreshLive, canWrite],
  );

  const toolbar = React.useCallback(
    (table: TanstackTable<TodayProductRow>) => (
      <DataTableToolbar
        table={table}
        searchValue={search}
        onSearchChange={setSearch}
        searchPlaceholder={t('searchPlaceholder')}
      />
    ),
    [search, t],
  );

  const tabs = (
    <FilterTabs<ProductsTab>
      value={tab}
      onValueChange={setTab}
      loading={query.isPending}
      options={[
        { value: 'all', label: t('tabs.all'), count: allRows.length },
        { value: 'missing', label: t('tabs.missing'), count: missingCount },
        { value: 'missingDesi', label: t('tabs.missingDesi'), count: missingDesiCount },
      ]}
    />
  );

  return (
    <section className="gap-sm flex flex-col">
      <h2 className="text-foreground text-lg font-semibold">{t('title')}</h2>
      <DataTable
        columns={columns}
        data={rows}
        getRowId={(row) => row.variantId ?? `barcode:${row.barcode}`}
        initialSorting={[{ id: 'unitsSold', desc: true }]}
        loading={query.isLoading}
        error={query.isError}
        onRetry={() => void query.refetch()}
        tabs={tabs}
        toolbar={toolbar}
        pagination={(table) => <DataTablePagination table={table} />}
        // Store, tab and search decide the row set: a change returns to page 1. The key reads the
        // filter's normalized term, so a trailing space or a letter case change keeps the page.
        rowSetKey={JSON.stringify([storeId, tab, term])}
        hasActiveFilters={hasActiveFilters}
        onClearFilters={clearFilters}
        empty={<EmptyState title={t('emptyTitle')} embedded />}
        noResultsState={
          <EmptyState
            title={t('noResultsTitle')}
            description={t('noResultsDescription')}
            embedded
            action={
              <Button type="button" variant="outline" size="sm" onClick={clearFilters}>
                {t('clearFilters')}
              </Button>
            }
          />
        }
      />
    </section>
  );
}
