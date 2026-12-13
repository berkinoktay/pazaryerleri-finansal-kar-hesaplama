'use client';

import { CAPABILITIES } from '@pazarsync/utils';
import { PlusSignIcon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import { parseAsBoolean, parseAsString, parseAsStringEnum, useQueryStates } from 'nuqs';
import * as React from 'react';

import { PageHeader } from '@/components/patterns/page-header';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { Button } from '@/components/ui/button';
import { returnFocusOnClose } from '@/lib/is-focus-lost';
import { pickNeighbourId } from '@/lib/pick-neighbour-id';
import { useTodayImpactGate } from '@/lib/today-order-impact/use-today-impact-gate';
import { useCan } from '@/providers/current-scope';

import { CostProfileType, type CostProfile } from '../types/cost-profile.types';
import { useCostProfilesInfinite } from '../hooks/use-cost-profiles';
import { useCostsFilterFields } from '../hooks/use-costs-filter-fields';
import { costsFilterParamsFromRows, costsFilterRowsFromParams } from '../lib/costs-filter-fields';
import { useArchiveCostProfile } from '../hooks/use-archive-cost-profile';
import { useRestoreCostProfile } from '../hooks/use-restore-cost-profile';

import { CostProfileCreateDialog } from './cost-profile-create-dialog';
import { CostProfileEmptyState } from './cost-profile-empty-state';
import { CostProfileTable } from './cost-profile-table';

interface CostsPageClientProps {
  orgId: string | null;
  /** Active store. Cost profiles are store-scoped; null = the org has no store. */
  storeId: string | null;
}

/** Where the focus goes when the create or edit dialog closes. */
type DialogReturnTarget =
  | { kind: 'element'; element: HTMLElement }
  | { kind: 'row'; profileId: string };

/** An archive in flight: the row it started from, the row after it, and whether it went through. */
interface ArchivePlan {
  own: string;
  neighbour: string | null;
  archived: boolean;
}

/** True when `b` comes after `a` in the document. */
function precedes(a: Node, b: Node): boolean {
  return (a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
}

/** Ids of the registered row buttons, in the order the rows appear on the page. */
function idsInDocumentOrder(buttons: ReadonlyMap<string, HTMLElement>): string[] {
  return [...buttons.entries()].sort(([, a], [, b]) => (precedes(a, b) ? -1 : 1)).map(([id]) => id);
}

/**
 * Client shell for the /costs list page.
 *
 * Owns filter state, dialog state, and wires query + mutation hooks.
 * The server page shell (app/[locale]/(dashboard)/costs/page.tsx) resolves
 * the active org AND store and hands both here — profiles are store-scoped.
 */
export function CostsPageClient({ orgId, storeId }: CostsPageClientProps): React.ReactElement {
  const t = useTranslations('costs');
  // DATA_WRITE: the create button and the row actions (edit, archive or restore). A viewer
  // sees no write control. UX only: the server refuses each of these writes on its own.
  const canWrite = useCan(CAPABILITIES.DATA_WRITE);

  // ─── Filter state — URL-owned (nuqs): reload/share reproduces the view. ──
  const [filters, setFilters] = useQueryStates(
    {
      q: parseAsString.withDefault(''),
      type: parseAsStringEnum<CostProfileType>([...Object.values(CostProfileType)]),
      archived: parseAsBoolean.withDefault(false),
    },
    { history: 'push' },
  );
  // Trimmed on read too: an untrimmed URL (an old history entry, a bookmark) queries the
  // same cache key as its trimmed form and is never rewritten by the search effect.
  const q = filters.q.trim();
  const typeFilter: CostProfileType | '' = filters.type ?? '';
  const showArchived = filters.archived;

  // Search keeps a local echo so each keystroke doesn't push a history entry;
  // the settled value lands in the URL (and the server query) after ~250ms
  // idle. Mirrors the products page pattern. The URL gets the trimmed text:
  // the API rejects a search that is empty once trimmed, and trimming at the
  // source keeps one cache key per search (the box keeps what was typed).
  const [qInput, setQInput] = React.useState(q);
  React.useEffect(() => {
    const settled = qInput.trim();
    if (settled === q) return;
    const handle = window.setTimeout(() => void setFilters({ q: settled }), 250);
    return () => window.clearTimeout(handle);
  }, [qInput, q, setFilters]);

  // ─── Dialog state ───────────────────────────────────────────────────────
  const [createOpen, setCreateOpen] = React.useState(false);
  const [editProfile, setEditProfile] = React.useState<CostProfile | null>(null);

  // ─── Focus targets: the dialogs have no trigger of their own ───────────
  // Each row's action menu button by profile id, kept as the rows mount and unmount.
  const rowActionsRef = React.useRef(new Map<string, HTMLButtonElement>());
  const registerRowActions = React.useCallback(
    (profile: CostProfile, trigger: HTMLButtonElement | null): void => {
      if (trigger === null) {
        rowActionsRef.current.delete(profile.id);
        return;
      }
      rowActionsRef.current.set(profile.id, trigger);
    },
    [],
  );
  // The header's create button: the fallback when the control a flow started from is gone.
  const headerCtaRef = React.useRef<HTMLButtonElement | null>(null);
  // What opened the create or edit dialog.
  const dialogReturnRef = React.useRef<DialogReturnTarget | null>(null);
  // The latest archive; its confirm reads it when it closes.
  const archivePlanRef = React.useRef<ArchivePlan | null>(null);

  // ─── Queries (cursor-paginated — every page reachable via load-more) ────
  const query = useCostProfilesInfinite(
    orgId !== null && storeId !== null
      ? {
          orgId,
          storeId,
          filters: {
            ...(q.length > 0 ? { q } : {}),
            ...(showArchived ? { archived: 'true' as const } : {}),
            ...(typeFilter.length > 0 ? { type: typeFilter } : {}),
          },
        }
      : null,
  );
  const isLoading = query.isLoading;
  const profiles = query.data?.pages.flatMap((page) => page.data) ?? [];

  const filterFields = useCostsFilterFields();
  const filterRows = costsFilterRowsFromParams({ typeFilter, showArchived });
  const hasActiveFilters = q.length > 0 || typeFilter.length > 0 || showArchived;
  const handleClearFilters = (): void => {
    setQInput('');
    void setFilters({ q: '', type: null, archived: false });
  };

  // ─── Mutations ──────────────────────────────────────────────────────────
  const { mutateAsync: archiveProfile } = useArchiveCostProfile();
  const { mutate: restoreProfile } = useRestoreCostProfile();
  // The empty fallback is never sent: the archive row action renders only on
  // the store-scoped branch below, and handleArchiveClick guards both ids.
  const archiveGate = useTodayImpactGate({ orgId: orgId ?? '', storeId: storeId ?? '' });
  const { run: runArchiveGate } = archiveGate;

  // The three row handlers below are stable: the table rebuilds its columns when one changes,
  // which remounts every row's action menu button and would drop a focus handed to one. So
  // none of them depends on state that changes while a flow runs (the archive gate's).

  // ALWAYS: the dialog opens at once and the archive runs only from its confirm,
  // so `run` never runs the action itself and cannot reject. No busy guard is needed:
  // `run` opens the modal confirm in the click that started it (ALWAYS never enters the
  // checking state), and the confirm covers the rows until it closes, so no second archive
  // can start while one is asked or written.
  const handleArchiveClick = React.useCallback(
    (profile: CostProfile): void => {
      if (orgId === null || storeId === null) return;
      const plan: ArchivePlan = {
        own: profile.id,
        neighbour: pickNeighbourId(idsInDocumentOrder(rowActionsRef.current), profile.id),
        archived: false,
      };
      archivePlanRef.current = plan;
      void runArchiveGate({
        change: { kind: 'COST_PROFILE_ARCHIVE', profileId: profile.id },
        policy: 'ALWAYS',
        action: async () => {
          await archiveProfile({ orgId, profileId: profile.id });
          plan.archived = true;
        },
      });
    },
    [orgId, storeId, runArchiveGate, archiveProfile],
  );

  const handleRestore = React.useCallback(
    (profile: CostProfile): void => {
      if (orgId === null) return;
      restoreProfile({ orgId, profileId: profile.id });
    },
    [orgId, restoreProfile],
  );

  const handleEdit = React.useCallback((profile: CostProfile): void => {
    dialogReturnRef.current = { kind: 'row', profileId: profile.id };
    setEditProfile(profile);
    setCreateOpen(true);
  }, []);

  function handleCreateClick(event: React.MouseEvent<HTMLButtonElement>): void {
    dialogReturnRef.current = { kind: 'element', element: event.currentTarget };
    setCreateOpen(true);
  }

  function handleDialogSuccess(): void {
    // A created profile fills the list, so the empty state and its button leave once the list
    // is read again: the header's create button takes the focus instead. An edit keeps its row.
    if (dialogReturnRef.current?.kind === 'element') dialogReturnRef.current = null;
  }

  function dialogReturnElement(): HTMLElement | undefined {
    const target = dialogReturnRef.current;
    if (target === null) return undefined;
    switch (target.kind) {
      case 'element':
        return target.element;
      case 'row':
        return rowActionsRef.current.get(target.profileId);
      default: {
        const _exhaustive: never = target;
        throw new Error(`Unhandled dialog return target: ${JSON.stringify(_exhaustive)}`);
      }
    }
  }

  // The create or edit dialog closed: the button that opened it takes the focus back (a row's
  // action menu button for an edit), or the header's create button when that one is gone.
  function handleDialogCloseAutoFocus(event: Event): void {
    returnFocusOnClose(event, dialogReturnElement(), headerCtaRef.current);
  }

  // The archive confirm closed: an archived row leaves the list, so the next row's action menu
  // button takes the focus (the previous row's when it was last); a cancel keeps the row's own.
  function handleArchiveConfirmCloseAutoFocus(event: Event): void {
    const plan = archivePlanRef.current;
    const rowId = plan === null ? null : plan.archived ? plan.neighbour : plan.own;
    const rowActions = rowId === null ? undefined : rowActionsRef.current.get(rowId);
    returnFocusOnClose(event, rowActions, headerCtaRef.current);
  }

  // Cost profiles are store-scoped: with no active store there is nothing to
  // create against. Replace the body with a no-store empty state (a store-less
  // "New cost" CTA would open a dialog that can't mount) — mirrors the products
  // page's no-store gate.
  if (orgId === null || storeId === null) {
    return (
      <div className="gap-lg flex flex-col">
        <PageHeader variant="framed" title={t('page.title')} intent={t('page.description')} />
        <CostProfileEmptyState variant="no-store" />
      </div>
    );
  }

  return (
    <div className="gap-lg flex flex-col">
      <PageHeader
        variant="framed"
        title={t('page.title')}
        intent={t('page.description')}
        actions={
          canWrite ? (
            <Button ref={headerCtaRef} onClick={handleCreateClick} size="sm">
              <PlusSignIcon className="size-icon-xs" />
              {t('page.createCta')}
            </Button>
          ) : undefined
        }
      />

      {/* The table chrome (toolbar + headers + pagination) ALWAYS renders so the
          page shape stays stable — loading shows skeleton rows, zero profiles
          shows the embedded empty state (with its "create first profile" CTA
          for a writer) INSIDE the table body instead of a full-page takeover that left the
          right side barren. Mirrors the Returns/Products gold standard. */}
      <CostProfileTable
        data={profiles}
        loading={isLoading}
        empty={<CostProfileEmptyState onCreateClick={canWrite ? handleCreateClick : undefined} />}
        q={qInput}
        onSearchChange={setQInput}
        advancedFilter={{
          fields: filterFields,
          value: filterRows,
          onApply: (rows) => {
            const next = costsFilterParamsFromRows(rows);
            void setFilters({
              type: next.typeFilter === '' ? null : next.typeFilter,
              archived: next.showArchived,
            });
          },
        }}
        hasActiveFilters={hasActiveFilters}
        onClearFilters={handleClearFilters}
        hasMore={query.hasNextPage}
        onLoadMore={() => void query.fetchNextPage()}
        loadingMore={query.isFetchingNextPage}
        canWrite={canWrite}
        onEditClick={handleEdit}
        onArchiveClick={handleArchiveClick}
        onRestoreClick={handleRestore}
        onRowActionsTriggerRef={registerRowActions}
      />

      {orgId !== null && storeId !== null ? (
        <CostProfileCreateDialog
          orgId={orgId}
          storeId={storeId}
          open={createOpen}
          editProfile={editProfile}
          onOpenChange={(open) => {
            setCreateOpen(open);
            if (!open) setEditProfile(null);
          }}
          onSuccess={handleDialogSuccess}
          onCloseAutoFocus={handleDialogCloseAutoFocus}
        />
      ) : null}

      <TodayImpactConfirm
        gate={archiveGate}
        title={t('archive.confirmTitle')}
        description={t('archive.confirmDescription')}
        tone="default"
        confirmLabel={t('archive.confirm')}
        onCloseAutoFocus={handleArchiveConfirmCloseAutoFocus}
      />
    </div>
  );
}
