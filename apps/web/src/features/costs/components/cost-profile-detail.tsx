'use client';

import { CAPABILITIES } from '@pazarsync/utils';
import { ArrowLeft01Icon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { toast } from 'sonner';

import { PageHeader } from '@/components/patterns/page-header';
import { PageSkeleton } from '@/components/patterns/page-skeleton';
import { TimeAgo } from '@/components/patterns/time-ago';
import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Link, useRouter } from '@/i18n/navigation';
import { returnFocusOnClose } from '@/lib/is-focus-lost';
import { useTodayImpactGate } from '@/lib/today-order-impact/use-today-impact-gate';
import { useCan } from '@/providers/current-scope';

import type { CostProfileFormValues } from '../validation/cost-profile.schema';
import { isFinalCostWriteRefusal } from '../lib/cost-write-refusal';
import { pricedFieldsChanged } from '../lib/priced-fields-changed';
import { editedNote } from '../lib/edited-note';
import { RESTORE_TOAST_KEY } from '../lib/restore-links';
import { isStaleCostProfileRefusal } from '../lib/stale-cost-profile-refusal';
import { useCostProfile } from '../hooks/use-cost-profile';
import { useCostProfileVersions } from '../hooks/use-cost-profile-versions';
import { useCostProfileAttachedVariants } from '../hooks/use-cost-profile-attached-variants';
import { useArchiveCostProfile } from '../hooks/use-archive-cost-profile';
import { useRestoreCostProfile } from '../hooks/use-restore-cost-profile';
import { useRestoreLinksChoice } from '../hooks/use-restore-links-choice';
import { useUpdateCostProfile } from '../hooks/use-update-cost-profile';
import { CostProfileTypeBadge } from './cost-profile-type-badge';
import {
  CostProfileEditImpactNote,
  CostProfileForm,
  profileToFormValues,
  type CostProfileFormSubmitHelpers,
} from './cost-profile-form';
import { CostProfileHistoryList } from './cost-profile-history-list';
import { CostProfileAttachedVariants } from './cost-profile-attached-variants';
import { CostProfileReadOnlyFields } from './cost-profile-read-only-fields';
import { CostProfileRestoreConfirm } from './cost-profile-restore-confirm';

import type {
  RestoreCostProfileResponse,
  UpdateCostProfileInput,
} from '../types/cost-profile.types';

// ─── Tab values (stable strings used as Radix value) ─────────────────────────
const TAB_DETAIL = 'detail' as const;
const TAB_HISTORY = 'history' as const;
const TAB_VARIANTS = 'variants' as const;

type TabValue = typeof TAB_DETAIL | typeof TAB_HISTORY | typeof TAB_VARIANTS;

// ─── Props ────────────────────────────────────────────────────────────────────

export interface CostProfileDetailProps {
  orgId: string;
  profileId: string;
}

// ─── Component ────────────────────────────────────────────────────────────────

/**
 * Full detail view for a cost profile — mounted by the [profileId]/page route.
 *
 * Layout:
 *   PageHeader with breadcrumb (leading) · title · type + archive badges · meta
 *   ─────────────────────────────────────────────────────────────────────────
 *   Tabs: Detay / Geçmiş / Bağlı varyantlar
 *     Detay tab            → the form for a writer, the profile as text
 *                            (CostProfileReadOnlyFields) for a viewer
 *     Geçmiş tab           → reverse-chronological event timeline (inline diff)
 *     Bağlı varyantlar tab → image-led list with deep link to /products
 *
 * @useWhen rendering the full detail page for a single cost profile
 */
export function CostProfileDetail({
  orgId,
  profileId,
}: CostProfileDetailProps): React.ReactElement {
  const tDetail = useTranslations('costs.detail');
  const tEditConfirm = useTranslations('costs.editConfirm');
  const tRestore = useTranslations('costs.restore');
  const tCommon = useTranslations('common');
  const router = useRouter();
  // DATA_WRITE: the archive or restore button, the editable form and each detach button. A
  // viewer sees no write control. UX only: the server refuses each of these writes on its own.
  const canWrite = useCan(CAPABILITIES.DATA_WRITE);

  // ─── State ─────────────────────────────────────────────────────────────
  const [activeTab, setActiveTab] = React.useState<TabValue>(TAB_DETAIL);

  // ─── Queries ────────────────────────────────────────────────────────────
  const { data: profile, isLoading: profileLoading } = useCostProfile(orgId, profileId);
  const { data: versionsData, isLoading: versionsLoading } = useCostProfileVersions(
    orgId,
    profileId,
  );
  const { data: variantsData, isLoading: variantsLoading } = useCostProfileAttachedVariants(
    orgId,
    profileId,
  );

  const versions = versionsData?.data ?? [];
  const variants = variantsData?.data ?? [];
  const isArchived = profile?.archivedAt !== null && profile?.archivedAt !== undefined;

  // ─── Mutations ──────────────────────────────────────────────────────────
  const archive = useArchiveCostProfile();
  const restore = useRestoreCostProfile();
  const update = useUpdateCostProfile();
  // Profiles are store-scoped: the preview reads the profile's own store. The
  // empty fallback is never sent: the archive and restore buttons render only once
  // the profile has loaded, and their click handlers guard it.
  const archiveGate = useTodayImpactGate({ orgId, storeId: profile?.storeId ?? '' });
  const archiveGateBusy = archiveGate.isChecking || archiveGate.pending !== null;
  const restoreGate = useTodayImpactGate({ orgId, storeId: profile?.storeId ?? '' });
  const restoreGateBusy = restoreGate.isChecking || restoreGate.pending !== null;
  const restoreChoice = useRestoreLinksChoice();

  // ALWAYS: the dialog opens at once and the archive runs only from its confirm,
  // so `run` never runs the action itself and cannot reject.
  function handleArchiveClick() {
    if (profile === undefined || archiveGateBusy || editGateBusy || restoreGateBusy) return;
    void archiveGate.run({
      change: { kind: 'COST_PROFILE_ARCHIVE', profileId },
      policy: 'ALWAYS',
      action: async () => {
        await archive.mutateAsync({ orgId, profileId });
      },
    });
  }

  // ALWAYS, as the archive above. The restore asks how to treat the profile's links and
  // toasts what the server did. The attached variants tab removes single links (through its
  // own detach gate) before a restore; this confirm removes all of them or none.
  // A refusal that a retry cannot change closes the confirm and the global toast names it.
  // When the profile is already active (another tab restored it) the hook reads it again, so
  // the header offers the archive; when it is gone (another tab deleted it) nothing is left
  // to show here, so the seller goes back to the list. A busy, rate-limited or unanswered
  // write rejects and the confirm stays open for a retry.
  function handleRestoreClick() {
    if (profile === undefined || restoreGateBusy || archiveGateBusy || editGateBusy) return;
    // Before every run: a choice from an earlier dialog must never reach this one, where
    // the choice may not even be offered.
    restoreChoice.reset();
    void restoreGate.run({
      change: { kind: 'COST_PROFILE_RESTORE', profileId },
      policy: 'ALWAYS',
      action: async () => {
        const links = restoreChoice.readLinks();
        let restored: RestoreCostProfileResponse;
        try {
          restored = await restore.mutateAsync({ orgId, profileId, links });
        } catch (error) {
          if (!isFinalCostWriteRefusal(error)) throw error;
          if (isStaleCostProfileRefusal(error) && error.code === 'COST_PROFILE_NOT_FOUND') {
            router.replace('/costs');
          }
          return;
        }
        // The server's count, not the preview's: links can change between the two.
        toast.success(tRestore(RESTORE_TOAST_KEY[links], { count: restored.changedVariantCount }));
      },
    });
  }

  // A priced edit asks first when another product uses the profile. Its own
  // gate: each impact dialog opens on its own gate's pending preview.
  const editGate = useTodayImpactGate({ orgId, storeId: profile?.storeId ?? '' });
  const editGateBusy = editGate.isChecking || editGate.pending !== null;
  // The preview failed, so whether another product shares the cost is unknown.
  const editImpactUnknown = editGate.pending?.preview.status === 'failed';

  // A refusal that a retry cannot change (a 4xx other than 429) closes the confirm and
  // shows any field message in the form, which keeps the typed values; any other failure
  // keeps the confirm open for a retry.
  async function savePricedEdit(
    body: UpdateCostProfileInput,
    helpers: CostProfileFormSubmitHelpers,
  ): Promise<void> {
    try {
      await editGate.run({
        change: { kind: 'COST_PROFILE_EDIT', profileId },
        policy: 'WHEN_SHARED',
        action: async () => {
          try {
            await update.mutateAsync({ orgId, profileId, body });
          } catch (error) {
            if (!isFinalCostWriteRefusal(error)) throw error;
            helpers.showServerFieldErrors(error);
          }
        },
      });
    } catch {
      // A save run at once failed in a way a retry may change: the global
      // MutationCache onError has already toasted it; the form keeps the typed values.
    }
  }

  function handleFormSubmit(values: CostProfileFormValues, helpers: CostProfileFormSubmitHelpers) {
    if (profile === undefined || editGateBusy || archiveGateBusy || restoreGateBusy) return;
    // An unchanged save is still sent: the cached profile may be stale, so only the API
    // judges it, and it answers an unchanged patch without a version or a recompute. The
    // role is fixed at creation and is never sent.
    const body: UpdateCostProfileInput = {
      name: values.name,
      amountGross: values.amountGross,
      vatRate: values.vatRate,
      // A cleared note is sent as null, which clears the saved one.
      note: editedNote(values.note),
    };
    // Compared with the saved profile, not the form's initial values.
    if (pricedFieldsChanged(profile, values)) {
      void savePricedEdit(body, helpers);
      return;
    }
    // A field the API refused shows its message under that field; the form keeps the
    // typed values.
    update.mutate(
      { orgId, profileId, body },
      {
        onError: (error) => {
          helpers.showServerFieldErrors(error);
        },
      },
    );
  }

  // The header's archive or restore button. Both are one Button in one slot, so the label
  // swaps in place on the same element and an archived profile keeps the focus on it.
  const headerActionRef = React.useRef<HTMLButtonElement | null>(null);
  // The form's save button.
  const submitRef = React.useRef<HTMLButtonElement | null>(null);
  // The attached variants tab: it takes the focus when the last variant is detached.
  const variantsTabRef = React.useRef<HTMLButtonElement | null>(null);

  // The confirms have no trigger of their own, so Radix would leave the focus on the body
  // when they close: the control the flow started from takes it (the header action for the
  // archive and the restore). A focus that already moved on stays where it went.
  function handleArchiveConfirmCloseAutoFocus(event: Event): void {
    returnFocusOnClose(event, headerActionRef.current);
  }

  function handleEditConfirmCloseAutoFocus(event: Event): void {
    returnFocusOnClose(event, submitRef.current);
  }

  // The whole screen (header title/meta/actions, tab counts, form) hangs off
  // the profile query, so a full page-anatomy placeholder beats a '…' title
  // with three generic bars. Rendered after all hooks, so this early return
  // is safe; tab state resets only if the component unmounts, not here.
  if (profileLoading) {
    return <PageSkeleton label={tCommon('loading')} withBackLink framed />;
  }

  // ─── Header slots ───────────────────────────────────────────────────────

  // Back-nav matches the other framed detail pages: an outline Button carrying
  // the arrow. `asChild` renders it as the Link (Button's leadingIcon is ignored
  // under asChild, so the icon rides as a Slot child and is auto-sized by the
  // Button's [&_svg] rule) — same route + i18n label, but keeps Link prefetch.
  const headerLeading = (
    <Button variant="outline" size="sm" asChild>
      <Link href="/costs">
        <ArrowLeft01Icon aria-hidden />
        {tDetail('header.backToList')}
      </Link>
    </Button>
  );

  const headerMeta = profile ? (
    <div className="gap-sm flex flex-wrap items-center">
      <CostProfileTypeBadge type={profile.type} />
      {isArchived ? (
        <Badge tone="warning" size="sm">
          {tDetail('header.archivedBadge')}
        </Badge>
      ) : null}
      <span className="text-muted-foreground/60 text-xs">·</span>
      <span className="text-muted-foreground text-xs">
        {tDetail('header.lastUpdated')}{' '}
        <TimeAgo value={profile.updatedAt} className="text-foreground" />
      </span>
    </div>
  ) : null;

  const headerActions =
    profile && canWrite ? (
      isArchived ? (
        <Button
          ref={headerActionRef}
          variant="outline"
          size="sm"
          onClick={handleRestoreClick}
          disabled={restore.isPending || restoreGateBusy || archiveGateBusy || editGateBusy}
        >
          {tDetail('actions.restore')}
        </Button>
      ) : (
        <Button
          ref={headerActionRef}
          variant="outline"
          size="sm"
          onClick={handleArchiveClick}
          disabled={archive.isPending || archiveGateBusy || editGateBusy || restoreGateBusy}
          className="text-warning hover:text-warning hover:border-warning/40"
        >
          {tDetail('actions.archive')}
        </Button>
      )
    ) : null;

  return (
    <div className="gap-lg flex flex-col">
      <PageHeader
        variant="framed"
        title={profile?.name ?? profileId}
        leading={headerLeading}
        meta={headerMeta}
        actions={headerActions}
      />

      <Tabs
        value={activeTab}
        onValueChange={(v) => {
          if (v === TAB_DETAIL || v === TAB_HISTORY || v === TAB_VARIANTS) {
            setActiveTab(v);
          }
        }}
        variant="underline"
      >
        <TabsList>
          <TabsTrigger value={TAB_DETAIL}>{tDetail('tabs.detail')}</TabsTrigger>
          <TabsTrigger value={TAB_HISTORY}>
            {tDetail('tabs.history')}
            {versions.length > 0 ? (
              <span className="bg-muted text-muted-foreground ml-xs text-2xs rounded-full px-1.5 py-px font-medium tabular-nums">
                {versions.length}
              </span>
            ) : null}
          </TabsTrigger>
          <TabsTrigger ref={variantsTabRef} value={TAB_VARIANTS}>
            {tDetail('tabs.attachedVariants')}
            {variants.length > 0 ? (
              <span className="bg-muted text-muted-foreground ml-xs text-2xs rounded-full px-1.5 py-px font-medium tabular-nums">
                {variants.length}
              </span>
            ) : null}
          </TabsTrigger>
        </TabsList>

        {/* ── Detay tab ─────────────────────────────────────────── */}
        <TabsContent value={TAB_DETAIL} className="mt-lg">
          <Card>
            <CardHeader>
              <h2 className="text-foreground text-sm font-semibold">
                {tDetail('detailTab.title')}
              </h2>
              <p className="text-muted-foreground text-xs">{tDetail('detailTab.description')}</p>
            </CardHeader>
            <CardContent>
              {/* Loading early-returns above; this fallback only covers a
                  resolved-but-missing profile (e.g. a failed fetch). */}
              {profile === undefined ? (
                <div className="gap-md flex flex-col">
                  <Skeleton className="max-w-form h-10 w-full" />
                  <Skeleton className="max-w-form h-10 w-full" />
                  <Skeleton className="max-w-form h-10 w-full" />
                </div>
              ) : (
                <div className="max-w-form">
                  {/* A viewer sees no write control: the profile reads as text, not as a
                      form (the impact note belongs to an edit, so it goes with the form). */}
                  {canWrite ? (
                    <CostProfileForm
                      initialValues={profileToFormValues(profile)}
                      onSubmit={handleFormSubmit}
                      onCancel={() => {
                        // Reset to last saved — parent re-fetches after successful update
                      }}
                      isSubmitting={
                        update.isPending || editGateBusy || archiveGateBusy || restoreGateBusy
                      }
                      footerNote={<CostProfileEditImpactNote orgId={orgId} profile={profile} />}
                      savedType={profile.type}
                      submitRef={submitRef}
                    />
                  ) : (
                    <CostProfileReadOnlyFields profile={profile} />
                  )}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ── Geçmiş tab ────────────────────────────────────────── */}
        <TabsContent value={TAB_HISTORY} className="mt-lg">
          <Card>
            <CardHeader>
              <h2 className="text-foreground text-sm font-semibold">
                {tDetail('historyTab.title')}
              </h2>
              <p className="text-muted-foreground text-xs">{tDetail('historyTab.description')}</p>
            </CardHeader>
            <CardContent>
              <CostProfileHistoryList versions={versions} isLoading={versionsLoading} />
            </CardContent>
          </Card>
        </TabsContent>

        {/* ── Bağlı varyantlar tab ──────────────────────────────── */}
        <TabsContent value={TAB_VARIANTS} className="mt-lg">
          <Card>
            <CardHeader>
              <h2 className="text-foreground text-sm font-semibold">
                {tDetail('variantsTab.title')}
              </h2>
              <p className="text-muted-foreground text-xs">{tDetail('variantsTab.description')}</p>
            </CardHeader>
            <CardContent>
              <CostProfileAttachedVariants
                orgId={orgId}
                storeId={profile?.storeId ?? ''}
                profileId={profileId}
                variants={variants}
                isLoading={variantsLoading}
                canWrite={canWrite}
                emptyFocusTargetRef={variantsTabRef}
              />
            </CardContent>
          </Card>
        </TabsContent>
      </Tabs>

      {/* Archive confirmation dialog: how many of today's orders lose this cost */}
      <TodayImpactConfirm
        gate={archiveGate}
        title={tDetail('archiveConfirm.title')}
        description={tDetail('archiveConfirm.description')}
        tone="default"
        confirmLabel={tDetail('archiveConfirm.confirm')}
        onCloseAutoFocus={handleArchiveConfirmCloseAutoFocus}
      />

      {/* Restore confirmation: keep the profile's links or remove them */}
      <CostProfileRestoreConfirm
        gate={restoreGate}
        links={restoreChoice.links}
        onLinksChange={restoreChoice.setLinks}
        isPending={restore.isPending}
        onCloseAutoFocus={handleArchiveConfirmCloseAutoFocus}
      />

      {/* Shared-profile confirmation of a priced edit */}
      <TodayImpactConfirm
        gate={editGate}
        title={editImpactUnknown ? tEditConfirm('unknownTitle') : tEditConfirm('title')}
        description={
          editImpactUnknown ? tEditConfirm('unknownDescription') : tEditConfirm('description')
        }
        confirmLabel={tEditConfirm('confirm')}
        tone="default"
        onCloseAutoFocus={handleEditConfirmCloseAutoFocus}
      />
    </div>
  );
}
