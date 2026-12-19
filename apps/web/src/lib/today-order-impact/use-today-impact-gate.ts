'use client';

import { useQueryClient } from '@tanstack/react-query';
import * as React from 'react';

import { WRITE_NETWORK_MODE } from '@/lib/write-network-mode';

import {
  previewTodayOrderImpact,
  type TodayOrderImpact,
  type TodayOrderImpactChange,
} from './today-order-impact.api';
import { TODAY_IMPACT_QUERY_META, todayImpactKeys } from './today-order-impact-keys';

/**
 * When the gate asks before running the action:
 * - `ALWAYS`: the dialog opens at once (archive, which had a confirm before).
 * - `WHEN_SHARED`: the edit reaches another product (amount / VAT / type edit).
 * - `WHEN_UNCALCULABLE`: some of today's orders become not calculable (detach, desi clear).
 */
export const TODAY_IMPACT_POLICIES = ['ALWAYS', 'WHEN_SHARED', 'WHEN_UNCALCULABLE'] as const;
export type TodayImpactPolicy = (typeof TODAY_IMPACT_POLICIES)[number];

export type TodayImpactPreview =
  | { status: 'loading' }
  | { status: 'ready'; impact: TodayOrderImpact }
  | { status: 'failed' };

export interface TodayImpactPending {
  change: TodayOrderImpactChange;
  preview: TodayImpactPreview;
}

export type TodayImpactAction = () => void | Promise<void>;

export interface TodayImpactRunArgs {
  change: TodayOrderImpactChange;
  policy: TodayImpactPolicy;
  action: TodayImpactAction;
}

/**
 * How a `run` ended. A rejecting action run at once rejects `run` instead (no result).
 * - `RAN`: nothing to ask; the action ran here and resolved.
 * - `ASKED`: the dialog holds the landed (or failed) preview; the action waits for confirm.
 *   With ALWAYS this resolves once the preview lands, not when the loading dialog opened.
 * - `DROPPED`: a cancel, a newer run or the owner's unmount came first, before the preview
 *   landed. Nothing ran and no dialog is open for this run.
 */
export type TodayImpactRunResult = 'RAN' | 'ASKED' | 'DROPPED';

export interface TodayImpactGate {
  /**
   * Loads a fresh preview, then runs `action` at once or opens the dialog
   * (policy). Resolves how it ended (`TodayImpactRunResult`); rejects only when
   * an action run at once rejects.
   */
  run: (args: TodayImpactRunArgs) => Promise<TodayImpactRunResult>;
  /** What the dialog renders; null = closed. */
  pending: TodayImpactPending | null;
  /** True between `run` and its decision when no dialog is open yet. */
  isChecking: boolean;
  /**
   * Runs the stored action. Closes the dialog when it resolves; when it rejects
   * the rejection propagates and the dialog stays open (ConfirmDialog keeps
   * itself open on a rejected `onConfirm`).
   */
  confirm: () => Promise<void>;
  /** Closes the dialog, drops the stored action and any preview still in flight. */
  cancel: () => void;
}

/**
 * The gate's decision for a landed (or failed) preview. An unknown impact
 * (loading or failed) always asks: a failed preview never blocks the seller and
 * never lets a destructive action through without asking.
 */
export function shouldAskBeforeAction(
  policy: TodayImpactPolicy,
  preview: TodayImpactPreview,
): boolean {
  if (preview.status !== 'ready') return true;
  switch (policy) {
    case 'ALWAYS':
      return true;
    case 'WHEN_SHARED':
      return preview.impact.sharedAcrossProducts;
    case 'WHEN_UNCALCULABLE':
      return preview.impact.uncalculableOrderCount > 0;
    default: {
      const _exhaustive: never = policy;
      throw new Error(`Unhandled today impact policy: ${_exhaustive}`);
    }
  }
}

/**
 * Imperative gate in front of a cost or desi write: `run` loads a fresh preview
 * of today's orders the change reaches, then either runs the action at once or
 * opens the dialog (`TodayImpactConfirm` renders `pending`). No effect: every
 * step starts from a user event.
 */
export function useTodayImpactGate(scope: { orgId: string; storeId: string }): TodayImpactGate {
  const { orgId, storeId } = scope;
  const queryClient = useQueryClient();
  const [pending, setPending] = React.useState<TodayImpactPending | null>(null);
  const [isChecking, setIsChecking] = React.useState(false);
  // The action waiting for confirm. A ref, not state: it is never rendered, and
  // a function handed to a state setter would be called as an updater. Set only
  // once the preview has landed, so confirm is a no-op while it loads.
  const actionRef = React.useRef<TodayImpactAction | null>(null);
  // Bumped by every run and every cancel: a preview that lands after its run
  // was cancelled or superseded is dropped (no reopened dialog, no action).
  const runIdRef = React.useRef(0);

  // A run still checking when its owner unmounts (a bulk desi form inside a
  // closing dialog or popover) is dropped: the seller closed the surface, so the
  // action must not fire once the preview lands. Unmount cleanup of a ref only,
  // no state is set.
  React.useEffect(
    () => () => {
      runIdRef.current += 1;
      actionRef.current = null;
    },
    [],
  );

  const loadPreview = React.useCallback(
    async (change: TodayOrderImpactChange): Promise<TodayImpactPreview> => {
      try {
        const impact = await queryClient.fetchQuery({
          queryKey: todayImpactKeys.preview(orgId, storeId, change),
          queryFn: () => previewTodayOrderImpact({ orgId, storeId, change }),
          staleTime: 0,
          // The preview stands in front of a write and follows its network mode: offline it
          // fails after its one retry (about a second) and the dialog asks with the load-error
          // line, instead of pausing until the connection is back and then running the write
          // behind the seller. The note's query on this entry uses the same mode.
          networkMode: WRITE_NETWORK_MODE,
          meta: TODAY_IMPACT_QUERY_META,
        });
        return { status: 'ready', impact };
      } catch {
        // Surfaced, not swallowed: the dialog opens with the load-error line
        // and an enabled confirm ("unknown impact = ask").
        return { status: 'failed' };
      }
    },
    [queryClient, orgId, storeId],
  );

  const run = React.useCallback(
    async ({ change, policy, action }: TodayImpactRunArgs): Promise<TodayImpactRunResult> => {
      runIdRef.current += 1;
      const runId = runIdRef.current;
      actionRef.current = null;
      if (policy === 'ALWAYS') {
        setPending({ change, preview: { status: 'loading' } });
      } else {
        setPending(null);
        setIsChecking(true);
      }

      const preview = await loadPreview(change);
      if (runIdRef.current !== runId) return 'DROPPED';
      setIsChecking(false);

      if (!shouldAskBeforeAction(policy, preview)) {
        await action();
        return 'RAN';
      }
      actionRef.current = action;
      setPending({ change, preview });
      return 'ASKED';
    },
    [loadPreview],
  );

  const confirm = React.useCallback(async (): Promise<void> => {
    const action = actionRef.current;
    if (action === null) return;
    await action();
    actionRef.current = null;
    setPending(null);
  }, []);

  const cancel = React.useCallback((): void => {
    runIdRef.current += 1;
    actionRef.current = null;
    setPending(null);
    setIsChecking(false);
  }, []);

  return { run, pending, isChecking, confirm, cancel };
}
