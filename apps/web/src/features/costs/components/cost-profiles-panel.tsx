'use client';

import { CAPABILITIES, COST_PROFILE_NAME_MAX_LENGTH } from '@pazarsync/utils';
import { Archive01Icon, ArrowReloadVerticalIcon, Edit01Icon, PlusSignIcon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { toast } from 'sonner';

import { DataTableRowActions, type RowAction } from '@/components/patterns/data-table-row-actions';
import { SearchInput } from '@/components/patterns/search-input';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from '@/components/ui/sheet';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { focusFirst, isFocusLost } from '@/lib/is-focus-lost';
import { pickNeighbourId } from '@/lib/pick-neighbour-id';
import { useTodayImpactGate } from '@/lib/today-order-impact/use-today-impact-gate';
import { useDebouncedValue } from '@/lib/use-debounced-value';
import { SEARCH_DEBOUNCE_MS } from '@/lib/use-url-search-draft';
import { useCan } from '@/providers/current-scope';

import { useCostProfileRowFlows } from '../hooks/use-cost-profile-row-flows';
import { useCostProfilesInfinite } from '../hooks/use-cost-profiles';
import { useUpdateCostProfile } from '../hooks/use-update-cost-profile';
import { isPerOrderExpense } from '../lib/charge-basis';
import { isCostWriteValidationRefusal, isFinalCostWriteRefusal } from '../lib/cost-write-refusal';
import {
  CostProfileType,
  isCostProfileType,
  type CostProfile,
  type CostProfileListItem,
} from '../types/cost-profile.types';

import { CostProfileAmountEditor } from './cost-profile-amount-editor';
import { CostProfileCreateDialog } from './cost-profile-create-dialog';
import { CostProfileEmptyState } from './cost-profile-empty-state';
import { CostProfileTypeIconSquare, ProfileAmount } from './cost-profile-glyphs';
import { CostProfileHistoryDisclosure } from './cost-profile-history-disclosure';
import {
  CostProfilePickerLoadError,
  type CostProfilePickerState,
  pickerStateOf,
} from './cost-profile-picker-status';
import { CostProfileRestoreConfirm } from './cost-profile-restore-confirm';
import { CostProfileViewDialog } from './cost-profile-view-dialog';

export interface CostProfilesPanelProps {
  orgId: string;
  /** Cost profiles are store-scoped: the panel lists, creates and edits this store's. */
  storeId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The seller asked for the products that use a profile. The owner lists them and closes the panel. */
  onShowProducts: (profile: CostProfileListItem) => void;
  /**
   * Passed to the sheet: where the focus goes when the panel closes. The panel has no trigger
   * of its own, so without it the focus would stay on the body.
   */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Hands the focus to the first control that takes it, unless the seller already moved it to
 * another control. The sheet traps the focus: when a row or an editor that held it leaves the
 * list, the trap puts it on the sheet itself, so a focus on an element that contains one of
 * the controls counts as lost, like one that fell to the body.
 */
function handFocusBack(...controls: (HTMLElement | null | undefined)[]): void {
  const active = document.activeElement;
  const isOnContainer = controls.some(
    (control) => control !== null && control !== undefined && active?.contains(control) === true,
  );
  if (isFocusLost() || isOnContainer) focusFirst(...controls);
}

/** Keeps a row's button by profile id while it is mounted. */
function trackButton(
  buttons: Map<string, HTMLButtonElement>,
  profileId: string,
  button: HTMLButtonElement | null,
): void {
  if (button === null) {
    buttons.delete(profileId);
    return;
  }
  buttons.set(profileId, button);
}

/** The ids of the listed profiles, in the order the seller sees the rows. */
function idsOf(listed: readonly CostProfileListItem[]): string[] {
  return listed.map((profile) => profile.id);
}

/** The control of a row that opened its edit dialog, and takes the focus back from it. */
type EditOpener = 'name' | 'menu';

/**
 * The store's cost profiles in a side panel over the page, the active ones or the archived
 * ones: search, a tab per role, the amount edited in the row, a dialog for the other fields and
 * the price history, a menu that archives or restores a profile, and a link to the products
 * that use each one.
 *
 * An amount save asks first when another product also uses the profile, as the edit dialog
 * does; every linked product counts, since the edit starts from no product. An archive and a
 * restore always ask. A viewer gets the lists, the product links and a read-only view of each
 * profile (the server refuses the writes on its own).
 *
 * The dialogs and the confirms are siblings of the sheet, not children: each is a modal of its
 * own on top of it, so Escape closes the top one and leaves the panel open. In a row's amount
 * editor Escape leaves the editor only. None of them has a trigger of its own, so each hands
 * the focus back by hand: an edit or a view to its row, a new profile to the header's create
 * button, an archive or a restore to its row, or to a neighbour when the row left the list.
 *
 * @useWhen managing a store's cost profiles (edit, archive, restore) beside the page that uses them
 */
export function CostProfilesPanel({
  orgId,
  storeId,
  open,
  onOpenChange,
  onShowProducts,
  onCloseAutoFocus,
}: CostProfilesPanelProps): React.ReactElement {
  const t = useTranslations('costs');
  const canWrite = useCan(CAPABILITIES.DATA_WRITE);

  // ─── Dialogs ────────────────────────────────────────────────────────────
  const [createOpen, setCreateOpen] = React.useState(false);
  // Keys the list, so each created profile starts it over: the archived view, a role tab or a
  // search would hide the new profile, and nothing else says that it was saved.
  const [createdCount, setCreatedCount] = React.useState(0);
  // The profile the edit dialog shows; kept after it closes so the closing dialog keeps its
  // text. Null until the first edit.
  const [editedProfile, setEditedProfile] = React.useState<CostProfile | null>(null);
  const [editOpen, setEditOpen] = React.useState(false);
  // The profile a viewer's read-only dialog shows, kept after it closes for the same reason.
  const [viewedProfile, setViewedProfile] = React.useState<CostProfile | null>(null);
  const [viewOpen, setViewOpen] = React.useState(false);
  // The header's create button: also where a dialog's focus goes when its row is gone. Always
  // rendered for a writer, unlike the empty list's button.
  const newButtonRef = React.useRef<HTMLButtonElement | null>(null);
  // Each row's name and menu button by profile id, kept as the rows mount and unmount.
  const nameButtonsRef = React.useRef(new Map<string, HTMLButtonElement>());
  const registerNameButton = React.useCallback(
    (profileId: string, button: HTMLButtonElement | null): void =>
      trackButton(nameButtonsRef.current, profileId, button),
    [],
  );
  const menuButtonsRef = React.useRef(new Map<string, HTMLButtonElement>());
  const registerMenuButton = React.useCallback(
    (profile: CostProfile, button: HTMLButtonElement | null): void =>
      trackButton(menuButtonsRef.current, profile.id, button),
    [],
  );
  // Read only when the edit dialog closes.
  const editOpenerRef = React.useRef<EditOpener>('name');

  // ─── Archive and restore ────────────────────────────────────────────────
  const {
    archiveGate,
    restoreGate,
    restoreLinks,
    setRestoreLinks,
    restorePending,
    startArchive,
    startRestore,
    readLastFlow,
  } = useCostProfileRowFlows({ orgId, storeId });
  // The row that takes the focus if the row of the latest archive or restore leaves the list.
  const flowNeighbourRef = React.useRef<string | null>(null);

  // ─── The amount edited in its row ───────────────────────────────────────
  const { mutateAsync: updateProfile, isPending: updatePending } = useUpdateCostProfile();
  const amountGate = useTodayImpactGate({ orgId, storeId });
  // The preview failed, so whether another product shares the cost is unknown.
  const amountImpactUnknown = amountGate.pending?.preview.status === 'failed';
  const amountBusy = amountGate.isChecking || amountGate.pending !== null || updatePending;
  // The row whose amount is being edited; one row at a time.
  const [editingAmountOf, setEditingAmountOf] = React.useState<string | null>(null);
  // The row whose amount button takes the focus once it is back and enabled: the editor held
  // the focus and has left the list. Cleared once handed over.
  const [focusAmountOf, setFocusAmountOf] = React.useState<string | null>(null);
  const amountSaveButtonRef = React.useRef<HTMLButtonElement | null>(null);
  // The profile the last amount save wrote; null while a save runs or when it was refused.
  // Read only when the confirm closes.
  const savedAmountOfRef = React.useRef<string | null>(null);
  // A closed panel keeps no row in edit mode and hands no focus over: a save that answers
  // after the close must not pull the focus to a row at the next opening.
  if (!open && editingAmountOf !== null) setEditingAmountOf(null);
  if (!open && focusAmountOf !== null) setFocusAmountOf(null);

  // Leaves the editor for something else (another list, a dialog, the close): the focus is
  // already on its way there. A save still being checked, with no confirm yet, is dropped.
  function abandonAmountEdit(): void {
    if (amountGate.isChecking && amountGate.pending === null) amountGate.cancel();
    setEditingAmountOf(null);
  }

  // Escape, Cancel and an unchanged Enter leave from the editor's own controls.
  function leaveAmountEdit(): void {
    setFocusAmountOf(editingAmountOf);
    abandonAmountEdit();
  }

  function startAmountEdit(profileId: string): void {
    setFocusAmountOf(null);
    setEditingAmountOf(profileId);
  }

  // Stable, so a row's amount-button ref runs again only when its hand-over or its busy state
  // changes, not on every render of the panel.
  const clearFocusAmount = React.useCallback((): void => setFocusAmountOf(null), []);

  async function handleSaveAmount(profile: CostProfile, amountGross: string): Promise<void> {
    if (amountBusy) return;
    savedAmountOfRef.current = null;
    try {
      await amountGate.run({
        change: { kind: 'COST_PROFILE_EDIT', profileId: profile.id },
        policy: 'WHEN_SHARED',
        action: async () => {
          try {
            // Only the amount is sent: the PATCH keeps every omitted field, so a VAT or name
            // change made elsewhere since the list was read survives.
            await updateProfile({ orgId, profileId: profile.id, body: { amountGross } });
          } catch (error) {
            // A refusal that a retry cannot change closes the confirm; the editor stays open
            // with the typed amount. The global toast tells every code except a validation
            // refusal, which it leaves to the surface that sent the write.
            if (!isFinalCostWriteRefusal(error)) throw error;
            if (isCostWriteValidationRefusal(error)) {
              toast.error(t('quickCost.errors.INVALID_FIELD'));
            }
            return;
          }
          savedAmountOfRef.current = profile.id;
          // The seller may have left this editor for another row while the save ran.
          setEditingAmountOf((current) => (current === profile.id ? null : current));
          setFocusAmountOf(profile.id);
        },
      });
    } catch {
      // A save run at once failed in a way a retry may change: the global MutationCache
      // onError has already toasted it, and the editor stays open with the typed amount.
    }
  }

  // The confirm closed. Saved: the row is back, and its amount button takes the focus.
  // Cancelled or refused: the editor is still open, and its save button takes it back.
  function handleAmountConfirmCloseAutoFocus(event: Event): void {
    event.preventDefault();
    if (savedAmountOfRef.current !== null) {
      setFocusAmountOf(savedAmountOfRef.current);
      return;
    }
    handFocusBack(amountSaveButtonRef.current, newButtonRef.current);
  }

  // ─── Actions ────────────────────────────────────────────────────────────
  function handleOpenChange(next: boolean): void {
    if (!next) abandonAmountEdit();
    onOpenChange(next);
  }

  function handleCreate(): void {
    abandonAmountEdit();
    setCreateOpen(true);
  }

  function handleEdit(profile: CostProfile, opener: EditOpener): void {
    abandonAmountEdit();
    editOpenerRef.current = opener;
    setEditedProfile(profile);
    setEditOpen(true);
  }

  function handleEditCloseAutoFocus(event: Event, profileId: string): void {
    event.preventDefault();
    const nameButton = nameButtonsRef.current.get(profileId);
    const opener =
      editOpenerRef.current === 'menu' ? menuButtonsRef.current.get(profileId) : nameButton;
    handFocusBack(opener, nameButton, newButtonRef.current);
  }

  function handleView(profile: CostProfile): void {
    setViewedProfile(profile);
    setViewOpen(true);
  }

  // The neighbour comes from the listed profiles, not from the mounted menu buttons: a row in
  // its amount editor has no menu until the editor, abandoned here, has left.
  function handleArchive(profile: CostProfile, listed: readonly CostProfileListItem[]): void {
    abandonAmountEdit();
    flowNeighbourRef.current = pickNeighbourId(idsOf(listed), profile.id);
    startArchive(profile);
  }

  function handleRestore(profile: CostProfile, listed: readonly CostProfileListItem[]): void {
    abandonAmountEdit();
    flowNeighbourRef.current = pickNeighbourId(idsOf(listed), profile.id);
    startRestore(profile);
  }

  // The archive or restore confirm closed: a row that left the list hands the focus to its
  // neighbour, a cancelled or refused one keeps it.
  function handleRowFlowConfirmCloseAutoFocus(event: Event): void {
    event.preventDefault();
    const flow = readLastFlow();
    const rowId = flow === null || flow.rowLeft ? flowNeighbourRef.current : flow.profileId;
    const menuButton = rowId === null ? null : menuButtonsRef.current.get(rowId);
    handFocusBack(menuButton, newButtonRef.current);
  }

  function handleShowProducts(profile: CostProfileListItem): void {
    abandonAmountEdit();
    onShowProducts(profile);
  }

  return (
    <>
      <Sheet open={open} onOpenChange={handleOpenChange}>
        {/* Phone: left-xs + w-auto stretch the floating sheet between both insets; ml-auto
            keeps it on the right edge once max-w caps it. sm+: back to three quarters. */}
        <SheetContent
          side="right"
          variant="floating"
          className="max-w-sheet-detail sm:max-w-sheet-detail left-xs ml-auto flex w-auto flex-col gap-0 p-0 sm:left-auto sm:w-3/4"
          onEscapeKeyDown={(event) => {
            // Escape in a row's amount editor leaves the editor; the panel stays open.
            if (editingAmountOf === null) return;
            event.preventDefault();
            leaveAmountEdit();
          }}
          onCloseAutoFocus={onCloseAutoFocus}
        >
          {/* The end padding keeps the create button clear of the sheet's close button. */}
          <SheetHeader className="px-lg pt-lg pb-md pr-3xl gap-sm flex-row items-start justify-between">
            <div className="gap-3xs flex min-w-0 flex-col">
              <SheetTitle>{t('panel.title')}</SheetTitle>
              <SheetDescription>{t('panel.description')}</SheetDescription>
            </div>
            {canWrite ? (
              <Button
                ref={newButtonRef}
                size="sm"
                leadingIcon={<PlusSignIcon />}
                className="shrink-0"
                onClick={handleCreate}
              >
                {t('panel.new')}
              </Button>
            ) : null}
          </SheetHeader>

          <ProfilesPanelList
            key={createdCount}
            orgId={orgId}
            storeId={storeId}
            onListChange={abandonAmountEdit}
            onCreate={canWrite ? handleCreate : undefined}
            renderRow={(profile, _index, listed) =>
              profile.id === editingAmountOf ? (
                <CostProfileAmountEditor
                  key={profile.id}
                  orgId={orgId}
                  storeId={storeId}
                  profile={profile}
                  isPending={amountBusy}
                  onSave={(amountGross) => void handleSaveAmount(profile, amountGross)}
                  onCancel={leaveAmountEdit}
                  submitRef={amountSaveButtonRef}
                />
              ) : (
                <ProfileRow
                  key={profile.id}
                  profile={profile}
                  onShowProducts={() => handleShowProducts(profile)}
                  onNameButton={registerNameButton}
                  {...(canWrite
                    ? {
                        editing: {
                          onEdit: (opener) => handleEdit(profile, opener),
                          onArchive: () => handleArchive(profile, listed),
                          onRestore: () => handleRestore(profile, listed),
                          onMenuButton: registerMenuButton,
                          editDisabled: updatePending,
                          onEditAmount: () => startAmountEdit(profile.id),
                          amountDisabled: amountBusy,
                          focusAmount: focusAmountOf === profile.id,
                          onAmountFocused: clearFocusAmount,
                        },
                        onView: null,
                      }
                    : { editing: null, onView: () => handleView(profile) })}
                />
              )
            }
          />
        </SheetContent>
      </Sheet>

      <CostProfileCreateDialog
        orgId={orgId}
        storeId={storeId}
        open={createOpen}
        onOpenChange={setCreateOpen}
        onSuccess={() => setCreatedCount((count) => count + 1)}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          handFocusBack(newButtonRef.current);
        }}
      />

      {editedProfile !== null ? (
        <CostProfileCreateDialog
          // Another profile is another form: its fields never start from the previous one's.
          key={editedProfile.id}
          orgId={orgId}
          storeId={storeId}
          open={editOpen}
          onOpenChange={setEditOpen}
          editProfile={editedProfile}
          extraSection={<CostProfileHistoryDisclosure orgId={orgId} profileId={editedProfile.id} />}
          onCloseAutoFocus={(event) => handleEditCloseAutoFocus(event, editedProfile.id)}
        />
      ) : null}

      {viewedProfile !== null ? (
        <CostProfileViewDialog
          orgId={orgId}
          profile={viewedProfile}
          open={viewOpen}
          onOpenChange={setViewOpen}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            handFocusBack(nameButtonsRef.current.get(viewedProfile.id));
          }}
        />
      ) : null}

      <TodayImpactConfirm
        gate={amountGate}
        title={amountImpactUnknown ? t('editConfirm.unknownTitle') : t('editConfirm.title')}
        description={
          amountImpactUnknown ? t('editConfirm.unknownDescription') : t('editConfirm.description')
        }
        confirmLabel={t('editConfirm.confirm')}
        tone="default"
        onCloseAutoFocus={handleAmountConfirmCloseAutoFocus}
      />

      <TodayImpactConfirm
        gate={archiveGate}
        title={t('archive.confirmTitle')}
        description={t('archive.confirmDescription')}
        confirmLabel={t('archive.confirm')}
        tone="default"
        onCloseAutoFocus={handleRowFlowConfirmCloseAutoFocus}
      />

      <CostProfileRestoreConfirm
        gate={restoreGate}
        links={restoreLinks}
        onLinksChange={setRestoreLinks}
        isPending={restorePending}
        onCloseAutoFocus={handleRowFlowConfirmCloseAutoFocus}
      />
    </>
  );
}

// ─── Search, role tabs, archived switch and list ──────────────────────────────────────────────

const ALL_ROLES = 'ALL';
type RoleTab = typeof ALL_ROLES | CostProfileType;

function isRoleTab(value: string): value is RoleTab {
  return value === ALL_ROLES || isCostProfileType(value);
}

interface ProfilesPanelListProps {
  orgId: string;
  storeId: string;
  /** The seller asked for another list (a typed search, another tab, the archived ones). */
  onListChange: () => void;
  /** Creates a profile from the empty list; undefined for a viewer. */
  onCreate: (() => void) | undefined;
  /** Renders one `li`, keyed by the profile id; `listed` is every listed profile, in order. */
  renderRow: (
    profile: CostProfileListItem,
    index: number,
    listed: readonly CostProfileListItem[],
  ) => React.ReactNode;
}

/**
 * The panel's body. It lives inside the sheet's content, so it mounts with each opening (and
 * again after each create): the search, the tab and the archived switch start over, the list is
 * read only while the panel is open, and the closing panel keeps the rows it showed.
 */
function ProfilesPanelList({
  orgId,
  storeId,
  onListChange,
  onCreate,
  renderRow,
}: ProfilesPanelListProps): React.ReactElement {
  const t = useTranslations('costs');
  const tCommon = useTranslations('common');
  const [search, setSearch] = React.useState('');
  const [role, setRole] = React.useState<RoleTab>(ALL_ROLES);
  // The archived profiles instead of the active ones.
  const [archivedView, setArchivedView] = React.useState(false);
  const archivedSwitchId = React.useId();
  const searchRef = React.useRef<HTMLInputElement | null>(null);

  const debouncedSearch = useDebouncedValue(search, SEARCH_DEBOUNCE_MS);
  const query = useCostProfilesInfinite({
    orgId,
    storeId,
    filters: {
      archived: archivedView ? 'true' : 'false',
      q: debouncedSearch,
      ...(role !== ALL_ROLES ? { type: role } : {}),
    },
  });
  const profiles = query.data?.pages.flatMap((page) => page.data) ?? [];
  // Not `isFetching`, which is false while a read waits for the connection.
  const isReading = query.fetchStatus !== 'idle';

  // An empty list kept from an earlier visit is no answer while it is read again, or once that
  // read failed: an archive, a restore or a create may have put a profile in it since. Listed
  // rows stay on screen through both.
  function listState(): CostProfilePickerState {
    const state = pickerStateOf(query);
    if (state !== 'ready' || profiles.length > 0) return state;
    if (isReading) return 'loading';
    return query.isError ? 'error' : 'ready';
  }

  function changeSearch(next: string): void {
    onListChange();
    setSearch(next);
  }

  function changeRole(next: string): void {
    if (!isRoleTab(next)) return;
    onListChange();
    setRole(next);
  }

  function changeArchivedView(next: boolean): void {
    onListChange();
    setArchivedView(next);
  }

  function renderEmptyList(): React.ReactElement {
    // Judged by the search the list answers, not by the text still being typed.
    const isWholeList = debouncedSearch.trim() === '' && role === ALL_ROLES;
    // A store with no archived profile may well have active ones: never the first-profile text.
    if (isWholeList && !archivedView) return <CostProfileEmptyState onCreateClick={onCreate} />;
    return (
      <p role="status" className="text-muted-foreground py-lg text-center text-sm">
        {isWholeList ? t('panel.noArchived') : t('panel.noMatch')}
      </p>
    );
  }

  function renderList(): React.ReactElement {
    const state = listState();
    switch (state) {
      case 'loading':
        return (
          <div
            role="status"
            aria-busy
            aria-label={tCommon('loading')}
            className="gap-sm py-sm flex flex-col"
          >
            <Skeleton className="h-8 w-full" />
            <Skeleton className="h-8 w-4/5" />
            <Skeleton className="h-8 w-full" />
          </div>
        );
      case 'error':
        // A failed list is not an empty one: no empty text here.
        return (
          <CostProfilePickerLoadError
            onRetry={() => {
              // The retry button leaves with the error row; the search box takes the focus.
              searchRef.current?.focus();
              void query.refetch();
            }}
          />
        );
      case 'ready':
        if (profiles.length > 0) {
          return (
            <>
              <ul
                aria-label={archivedView ? t('panel.archivedListLabel') : t('panel.title')}
                className="divide-border flex flex-col divide-y"
              >
                {profiles.map(renderRow)}
              </ul>
              {query.hasNextPage ? (
                <div className="py-sm flex justify-center">
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void query.fetchNextPage()}
                    // Asking for more cancels a read under way, such as the one that takes an
                    // archived row away, and the list would keep that row.
                    disabled={isReading}
                  >
                    {t('panel.loadMore')}
                  </Button>
                </div>
              ) : null}
            </>
          );
        }
        return renderEmptyList();
      default: {
        const _exhaustive: never = state;
        throw new Error(`Unhandled profile list state: ${String(_exhaustive)}`);
      }
    }
  }

  return (
    <Tabs
      variant="underline"
      size="sm"
      value={role}
      onValueChange={changeRole}
      className="flex min-h-0 flex-1 flex-col"
    >
      <div className="px-lg gap-xs flex flex-col">
        <SearchInput
          ref={searchRef}
          value={search}
          onChange={(event) => changeSearch(event.target.value)}
          onClear={() => changeSearch('')}
          // The API refuses a longer search: no profile name is longer than this.
          maxLength={COST_PROFILE_NAME_MAX_LENGTH}
          placeholder={t('panel.searchPlaceholder')}
          aria-label={t('panel.searchPlaceholder')}
          autoComplete="off"
        />
        <TabsList className="pointer-coarse:h-11">
          <TabsTrigger value={ALL_ROLES}>{t('panel.typeAll')}</TabsTrigger>
          {Object.values(CostProfileType).map((type) => (
            <TabsTrigger key={type} value={type}>
              {t(`types.${type}`)}
            </TabsTrigger>
          ))}
        </TabsList>
        <div className="gap-xs flex items-center justify-end pointer-coarse:min-h-11">
          <Label
            htmlFor={archivedSwitchId}
            className="cursor-pointer pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center"
          >
            {t('panel.showArchived')}
          </Label>
          <Switch
            id={archivedSwitchId}
            checked={archivedView}
            onCheckedChange={changeArchivedView}
          />
        </div>
      </div>
      {/* One panel for whichever tab is active, so a tab change swaps the rows only. A plain
          overflow body, not ScrollArea: Radix wraps ScrollArea content in a display:table box
          that an unbreakable line widens past a phone-width sheet. */}
      <TabsContent value={role} className="mt-0 min-h-0 flex-1 overflow-y-auto">
        <div className="px-lg pb-lg">{renderList()}</div>
      </TabsContent>
    </Tabs>
  );
}

// ─── Row ─────────────────────────────────────────────────────────────────────

/** What a writer can do on a row. */
interface ProfileRowEditing {
  onEdit: (opener: EditOpener) => void;
  onArchive: () => void;
  onRestore: () => void;
  onMenuButton: (profile: CostProfile, button: HTMLButtonElement | null) => void;
  /**
   * True while an amount save is sent: until it answers the row still holds the old amount,
   * and an edit dialog filled from it would write that amount back.
   */
  editDisabled: boolean;
  onEditAmount: () => void;
  /** True while an amount save is checked, asks or is sent. */
  amountDisabled: boolean;
  /** The amount button takes the focus once it is enabled, if the focus is still lost. */
  focusAmount: boolean;
  /** Runs when that hand-over is settled. */
  onAmountFocused: () => void;
}

interface ProfileRowBaseProps {
  profile: CostProfileListItem;
  onShowProducts: () => void;
  onNameButton: (profileId: string, button: HTMLButtonElement | null) => void;
}

/**
 * What the name opens, always one of the two: a writer's row edits the profile. A viewer's
 * shows it read-only, with the amount as plain text and no menu.
 */
type ProfileRowProps = ProfileRowBaseProps &
  ({ editing: ProfileRowEditing; onView: null } | { editing: null; onView: () => void });

/**
 * One profile: role, name, amount, how many listed variants use it and, for a writer, the
 * row's menu. The role of an expense charged once per order says so and wraps in its column,
 * which from `md` up is equally wide in every row, so the amounts stay aligned. On a phone the
 * first line holds the name and the menu, and the rest follows on a second one: the same one
 * menu button is moved there by `order`, since a second button hidden by breakpoint could not
 * take the focus. The break is `md`, not `sm`: the sheet takes three quarters of the screen, too
 * little for one line below that.
 */
function ProfileRow({
  profile,
  onShowProducts,
  onNameButton,
  editing,
  onView,
}: ProfileRowProps): React.ReactElement {
  const t = useTranslations('costs');
  const amountId = React.useId();
  const countId = React.useId();
  const count = t('panel.variantCount', { count: profile.attachedVariantCount });

  return (
    <li className="py-xs gap-x-sm flex flex-wrap items-center">
      <div className="gap-sm flex min-w-0 flex-1 items-center">
        <CostProfileTypeIconSquare type={profile.type} />
        {editing !== null ? (
          <ProfileNameButton
            profile={profile}
            label={t('panel.editAria', { name: profile.name })}
            onClick={() => editing.onEdit('name')}
            onNameButton={onNameButton}
            disabled={editing.editDisabled}
          />
        ) : (
          <ProfileNameButton
            profile={profile}
            label={t('panel.viewAria', { name: profile.name })}
            onClick={onView}
            onNameButton={onNameButton}
          />
        )}
      </div>
      {/* pl-9: the second line of a phone row starts under the name, past the role icon. */}
      <div className="gap-sm order-3 flex basis-full items-center pl-9 md:order-none md:shrink-0 md:basis-auto md:pl-0">
        <span className="text-muted-foreground mr-auto text-xs md:w-24">
          {isPerOrderExpense(profile) ? t('panel.typePerOrder') : t(`types.${profile.type}`)}
        </span>
        {editing !== null ? (
          <ProfileAmountButton
            label={t('panel.editAmountAria', { name: profile.name })}
            describedBy={amountId}
            onClick={editing.onEditAmount}
            disabled={editing.amountDisabled}
            takeFocus={editing.focusAmount}
            onFocusSettled={editing.onAmountFocused}
          >
            <span id={amountId}>
              <ProfileAmount amount={profile.amountGross} />
            </span>
          </ProfileAmountButton>
        ) : (
          <ProfileAmount
            amount={profile.amountGross}
            className="text-foreground text-right text-xs md:min-w-20"
          />
        )}
        {profile.attachedVariantCount > 0 ? (
          <Button
            type="button"
            variant="link"
            size="sm"
            className="justify-end px-0 md:w-24"
            aria-label={t('panel.showProductsAria', { name: profile.name })}
            aria-describedby={countId}
            onClick={onShowProducts}
          >
            <span id={countId} className="tabular-nums">
              {count}
            </span>
          </Button>
        ) : (
          <span className="text-muted-foreground text-right text-xs md:w-24">{count}</span>
        )}
      </div>
      {editing !== null ? (
        <div className="order-2 shrink-0 md:order-none">
          <ProfileRowMenu profile={profile} editing={editing} />
        </div>
      ) : null}
    </li>
  );
}

interface ProfileRowMenuProps {
  profile: CostProfileListItem;
  editing: ProfileRowEditing;
}

/** Edit, and archive or restore, whichever the profile's state allows. */
function ProfileRowMenu({ profile, editing }: ProfileRowMenuProps): React.ReactElement {
  const t = useTranslations('costs.panel');
  const editAction: RowAction<CostProfileListItem> = {
    label: t('actions.edit'),
    icon: <Edit01Icon />,
    onSelect: () => editing.onEdit('menu'),
    disabled: () => editing.editDisabled,
  };
  const archiveAction: RowAction<CostProfileListItem> = {
    label: t('actions.archive'),
    icon: <Archive01Icon />,
    onSelect: editing.onArchive,
    tone: 'warning',
    separatorBefore: true,
  };
  const restoreAction: RowAction<CostProfileListItem> = {
    label: t('actions.restore'),
    icon: <ArrowReloadVerticalIcon />,
    onSelect: editing.onRestore,
    separatorBefore: true,
  };
  return (
    <DataTableRowActions
      row={profile}
      actions={[editAction, profile.archivedAt === null ? archiveAction : restoreAction]}
      triggerLabel={t('rowActionsAria', { name: profile.name })}
      onTriggerRef={editing.onMenuButton}
    />
  );
}

interface ProfileNameButtonProps extends Pick<ProfileRowBaseProps, 'onNameButton'> {
  profile: CostProfile;
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

/** The profile's name as the button that opens its edit dialog, or its read-only one. */
function ProfileNameButton({
  profile,
  label,
  onClick,
  onNameButton,
  disabled = false,
}: ProfileNameButtonProps): React.ReactElement {
  const profileId = profile.id;
  const buttonRef = React.useCallback(
    (node: HTMLButtonElement | null): void => onNameButton(profileId, node),
    [onNameButton, profileId],
  );
  return (
    <button
      ref={buttonRef}
      type="button"
      aria-label={label}
      onClick={onClick}
      disabled={disabled}
      className="text-foreground duration-fast flex min-w-0 cursor-pointer items-center text-left text-sm underline-offset-4 transition-colors hover:underline disabled:cursor-default disabled:no-underline pointer-coarse:min-h-11"
    >
      <span className="py-2xs line-clamp-2 min-w-0 break-words">{profile.name}</span>
    </button>
  );
}

interface ProfileAmountButtonProps {
  label: string;
  /** Id of the amount inside: the label names the action, so the amount is told apart. */
  describedBy: string;
  onClick: () => void;
  disabled: boolean;
  takeFocus: boolean;
  onFocusSettled: () => void;
  children: React.ReactNode;
}

/** The amount as the button that swaps the row into its amount editor. */
function ProfileAmountButton({
  label,
  describedBy,
  onClick,
  disabled,
  takeFocus,
  onFocusSettled,
  children,
}: ProfileAmountButtonProps): React.ReactElement {
  // A disabled button cannot take the focus: while a write still runs the hand-over waits, and
  // the ref runs again once the button is enabled.
  const buttonRef = React.useCallback(
    (node: HTMLButtonElement | null): void => {
      if (node === null || !takeFocus || disabled) return;
      handFocusBack(node);
      onFocusSettled();
    },
    [takeFocus, disabled, onFocusSettled],
  );
  return (
    <Button
      ref={buttonRef}
      type="button"
      variant="ghost"
      size="sm"
      className="px-xs justify-end md:min-w-20"
      aria-label={label}
      aria-describedby={describedBy}
      onClick={onClick}
      disabled={disabled}
    >
      {children}
    </Button>
  );
}
