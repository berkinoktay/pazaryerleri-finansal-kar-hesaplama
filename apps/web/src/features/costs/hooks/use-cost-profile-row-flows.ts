'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';
import { toast } from 'sonner';

import {
  type TodayImpactGate,
  useTodayImpactGate,
} from '@/lib/today-order-impact/use-today-impact-gate';

import { isFinalCostWriteRefusal } from '../lib/cost-write-refusal';
import { RESTORE_TOAST_KEY } from '../lib/restore-links';
import { isStaleCostProfileRefusal } from '../lib/stale-cost-profile-refusal';
import type {
  CostProfile,
  RestoreCostProfileResponse,
  RestoreLinksMode,
} from '../types/cost-profile.types';

import { useArchiveCostProfile } from './use-archive-cost-profile';
import { useRestoreCostProfile } from './use-restore-cost-profile';
import { useRestoreLinksChoice } from './use-restore-links-choice';

export interface CostProfileRowFlowResult {
  profileId: string;
  /** True when the row leaves the list it was in: the write went through, or the API refused a stale row. */
  rowLeft: boolean;
}

export interface CostProfileRowFlows {
  archiveGate: TodayImpactGate;
  restoreGate: TodayImpactGate;
  restoreLinks: RestoreLinksMode;
  setRestoreLinks: (next: RestoreLinksMode) => void;
  restorePending: boolean;
  /** Opens the archive confirm (COST_PROFILE_ARCHIVE, policy ALWAYS). Stable. */
  startArchive: (profile: CostProfile) => void;
  /** Resets the links choice, then opens the restore confirm (COST_PROFILE_RESTORE, policy ALWAYS). Stable. */
  startRestore: (profile: CostProfile) => void;
  /** The latest flow, for the confirm's close handler; null before the first one. Stable. */
  readLastFlow: () => CostProfileRowFlowResult | null;
}

/**
 * The archive and restore flows of a cost profile row: the today-impact gate of each, the
 * restore's links choice, and whether the row left its list. The caller mounts the two confirms
 * on the gates and decides where the focus goes when one closes.
 *
 * Both flows ask with policy ALWAYS: the dialog opens in the click that started it and the write
 * runs only from its confirm, so `run` never runs the action itself and cannot reject. No busy
 * guard is needed either: the open confirm covers the rows until it closes.
 */
export function useCostProfileRowFlows(scope: {
  orgId: string;
  storeId: string;
}): CostProfileRowFlows {
  const { orgId, storeId } = scope;
  const tRestore = useTranslations('costs.restore');
  const { mutateAsync: archiveProfile } = useArchiveCostProfile();
  const { mutateAsync: restoreProfile, isPending: restorePending } = useRestoreCostProfile();
  const archiveGate = useTodayImpactGate({ orgId, storeId });
  const { run: runArchiveGate } = archiveGate;
  const restoreGate = useTodayImpactGate({ orgId, storeId });
  const { run: runRestoreGate } = restoreGate;
  const { links: restoreLinks, setLinks, readLinks, reset: resetLinks } = useRestoreLinksChoice();
  // Read by a close handler, never rendered. Each action marks the flow it belongs to.
  const lastFlowRef = React.useRef<CostProfileRowFlowResult | null>(null);

  // A failed archive is not caught: its confirm stays open and the global toast names it.
  const startArchive = React.useCallback(
    (profile: CostProfile): void => {
      const flow: CostProfileRowFlowResult = { profileId: profile.id, rowLeft: false };
      lastFlowRef.current = flow;
      void runArchiveGate({
        change: { kind: 'COST_PROFILE_ARCHIVE', profileId: profile.id },
        policy: 'ALWAYS',
        action: async () => {
          await archiveProfile({ orgId, profileId: profile.id });
          flow.rowLeft = true;
        },
      });
    },
    [orgId, runArchiveGate, archiveProfile],
  );

  // A refusal that a retry cannot change closes the confirm and the global toast names it. When
  // the row was stale (another tab already restored or deleted the profile) the mutation hook
  // reads the list again, so the row leaves it; any other such refusal (the write permission was
  // lost while the confirm was open) keeps the row. A busy, rate-limited or unanswered write
  // rejects and the confirm stays open for a retry.
  const startRestore = React.useCallback(
    (profile: CostProfile): void => {
      const flow: CostProfileRowFlowResult = { profileId: profile.id, rowLeft: false };
      lastFlowRef.current = flow;
      // Before every run: a choice from an earlier dialog must never reach this one, where the
      // choice may not even be offered.
      resetLinks();
      void runRestoreGate({
        change: { kind: 'COST_PROFILE_RESTORE', profileId: profile.id },
        policy: 'ALWAYS',
        action: async () => {
          // Read here, not when the flow started: the seller chooses inside the dialog.
          const links = readLinks();
          let restored: RestoreCostProfileResponse;
          try {
            restored = await restoreProfile({ orgId, profileId: profile.id, links });
          } catch (error) {
            if (!isFinalCostWriteRefusal(error)) throw error;
            flow.rowLeft = isStaleCostProfileRefusal(error);
            return;
          }
          flow.rowLeft = true;
          // The server's count, not the preview's: links can change between the two.
          toast.success(
            tRestore(RESTORE_TOAST_KEY[links], { count: restored.changedVariantCount }),
          );
        },
      });
    },
    [orgId, runRestoreGate, restoreProfile, resetLinks, readLinks, tRestore],
  );

  const readLastFlow = React.useCallback(
    (): CostProfileRowFlowResult | null => lastFlowRef.current,
    [],
  );

  return {
    archiveGate,
    restoreGate,
    restoreLinks,
    setRestoreLinks: setLinks,
    restorePending,
    startArchive,
    startRestore,
    readLastFlow,
  };
}
