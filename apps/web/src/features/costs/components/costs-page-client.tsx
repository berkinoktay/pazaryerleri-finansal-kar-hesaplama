'use client';

import { CAPABILITIES } from '@pazarsync/utils';
import { PlusSignIcon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import { parseAsBoolean, parseAsString, parseAsStringEnum, useQueryStates } from 'nuqs';
import * as React from 'react';
import { toast } from 'sonner';

import { PageHeader } from '@/components/patterns/page-header';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { Button } from '@/components/ui/button';
import { returnFocusOnClose } from '@/lib/is-focus-lost';
import { pickNeighbourId } from '@/lib/pick-neighbour-id';
import { useTodayImpactGate } from '@/lib/today-order-impact/use-today-impact-gate';
import { useUrlSearchDraft } from '@/lib/use-url-search-draft';
import { useCan } from '@/providers/current-scope';

import {
  CostProfileType,
  type CostProfile,
  type RestoreCostProfileResponse,
} from '../types/cost-profile.types';
import { useCostProfilesInfinite } from '../hooks/use-cost-profiles';
import { useCostsFilterFields } from '../hooks/use-costs-filter-fields';
import { costsFilterParamsFromRows, costsFilterRowsFromParams } from '../lib/costs-filter-fields';
import { isFinalCostWriteRefusal } from '../lib/cost-write-refusal';
import { RESTORE_TOAST_KEY } from '../lib/restore-links';
import { isStaleCostProfileRefusal } from '../lib/stale-cost-profile-refusal';
import { useArchiveCostProfile } from '../hooks/use-archive-cost-profile';
import { useRestoreCostProfile } from '../hooks/use-restore-cost-profile';
import { useRestoreLinksChoice } from '../hooks/use-restore-links-choice';

import { CostProfileCreateDialog } from './cost-profile-create-dialog';
import { CostProfileEmptyState } from './cost-profile-empty-state';
import { CostProfileRestoreConfirm } from './cost-profile-restore-confirm';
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

/**
 * An archive or restore in flight: the row it started from, the row after it, and whether the
 * row left the list (the write went through, or the API refused a row that was stale).
 */
interface RowFlowPlan {
  own: string;
  neighbour: string | null;
  done: boolean;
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
  const tRestore = useTranslations('costs.restore');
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
  // Stable while the nuqs setter is, so an unrelated re-render does not restart the debounce.
  const writeSearch = React.useCallback(
    (search: string): void => void setFilters({ q: search }),
    [setFilters],
  );
  const {
    search: q,
    draft: qInput,
    setDraft: setQInput,
  } = useUrlSearchDraft(filters.q, writeSearch);
  const typeFilter: CostProfileType | '' = filters.type ?? '';
  const showArchived = filters.archived;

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
  // The latest archive or restore; its confirm reads it when it closes.
  const rowFlowPlanRef = React.useRef<RowFlowPlan | null>(null);

  // ─── Queries (cursor-paginated — every page reachable via load-more) ────
  const query = useCostProfilesInfinite(
    orgId !== null && storeId !== null
      ? {
          orgId,
          storeId,
          filters: {
            ...(q.length > 0 ? { q } : {}),
            ...(showArchived ? { archived: 'true' as const } : {}),
            ...(typeFilter !== '' ? { type: typeFilter } : {}),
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
  const { mutateAsync: restoreProfile, isPending: restorePending } = useRestoreCostProfile();
  // The empty fallback is never sent: the archive and restore row actions render only on
  // the store-scoped branch below, and their click handlers guard both ids.
  const archiveGate = useTodayImpactGate({ orgId: orgId ?? '', storeId: storeId ?? '' });
  const { run: runArchiveGate } = archiveGate;
  const restoreGate = useTodayImpactGate({ orgId: orgId ?? '', storeId: storeId ?? '' });
  const { run: runRestoreGate } = restoreGate;
  // setLinks, readLinks and reset are stable; links is render state and stays out of the row
  // handlers' deps: the restore action reads the choice when it runs, not when the row
  // handler was built.
  const {
    links: restoreLinks,
    setLinks: setRestoreLinks,
    readLinks: readRestoreLinks,
    reset: resetRestoreLinks,
  } = useRestoreLinksChoice();

  // The three row handlers below are stable: the table rebuilds its columns when one changes,
  // which remounts every row's action menu button and would drop a focus handed to one. So
  // none of them depends on state that changes while a flow runs (the gates' or the choice's).

  // ALWAYS: the dialog opens at once and the archive runs only from its confirm,
  // so `run` never runs the action itself and cannot reject. No busy guard is needed:
  // `run` opens the modal confirm in the click that started it (ALWAYS never enters the
  // checking state), and the confirm covers the rows until it closes, so no second archive
  // can start while one is asked or written. The same holds for the restore below.
  const handleArchiveClick = React.useCallback(
    (profile: CostProfile): void => {
      if (orgId === null || storeId === null) return;
      const plan: RowFlowPlan = {
        own: profile.id,
        neighbour: pickNeighbourId(idsInDocumentOrder(rowActionsRef.current), profile.id),
        done: false,
      };
      rowFlowPlanRef.current = plan;
      void runArchiveGate({
        change: { kind: 'COST_PROFILE_ARCHIVE', profileId: profile.id },
        policy: 'ALWAYS',
        action: async () => {
          await archiveProfile({ orgId, profileId: profile.id });
          plan.done = true;
        },
      });
    },
    [orgId, storeId, runArchiveGate, archiveProfile],
  );

  // A restore asks how to treat the profile's links and toasts what the server did. A refusal
  // that a retry cannot change closes the confirm and the global toast names it. When the row
  // was stale (another tab already restored or deleted the profile) the hook reads the list
  // again, so the row leaves the archived view and the focus moves on; any other such refusal
  // (the write permission was lost while the confirm was open) keeps the row and its focus.
  // A busy, rate-limited or unanswered write rejects and the confirm stays open for a retry.
  const handleRestoreClick = React.useCallback(
    (profile: CostProfile): void => {
      if (orgId === null || storeId === null) return;
      const plan: RowFlowPlan = {
        own: profile.id,
        neighbour: pickNeighbourId(idsInDocumentOrder(rowActionsRef.current), profile.id),
        done: false,
      };
      rowFlowPlanRef.current = plan;
      // Before every run: a choice from an earlier dialog must never reach this one, where
      // the choice may not even be offered.
      resetRestoreLinks();
      void runRestoreGate({
        change: { kind: 'COST_PROFILE_RESTORE', profileId: profile.id },
        policy: 'ALWAYS',
        action: async () => {
          const links = readRestoreLinks();
          let restored: RestoreCostProfileResponse;
          try {
            restored = await restoreProfile({ orgId, profileId: profile.id, links });
          } catch (error) {
            if (!isFinalCostWriteRefusal(error)) throw error;
            plan.done = isStaleCostProfileRefusal(error);
            return;
          }
          plan.done = true;
          // The server's count, not the preview's: links can change between the two.
          toast.success(
            tRestore(RESTORE_TOAST_KEY[links], { count: restored.changedVariantCount }),
          );
        },
      });
    },
    [orgId, storeId, runRestoreGate, restoreProfile, resetRestoreLinks, readRestoreLinks, tRestore],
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

  // The archive or restore confirm closed: an archived row leaves the active view and a
  // restored one the archived view, so the next row's action menu button takes the focus (the
  // previous row's when it was last); a cancel keeps the row's own.
  function handleRowFlowConfirmCloseAutoFocus(event: Event): void {
    const plan = rowFlowPlanRef.current;
    const rowId = plan === null ? null : plan.done ? plan.neighbour : plan.own;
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
        onRestoreClick={handleRestoreClick}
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
        onCloseAutoFocus={handleRowFlowConfirmCloseAutoFocus}
      />

      <CostProfileRestoreConfirm
        gate={restoreGate}
        links={restoreLinks}
        onLinksChange={setRestoreLinks}
        isPending={restorePending}
        onCloseAutoFocus={handleRowFlowConfirmCloseAutoFocus}
      />
    </div>
  );
}
