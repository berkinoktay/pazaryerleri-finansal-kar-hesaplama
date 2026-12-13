'use client';

import * as React from 'react';

import {
  useTodayImpactGate,
  type TodayImpactGate,
} from '@/lib/today-order-impact/use-today-impact-gate';

import type { QuickCostTarget } from '../api/set-quick-cost.api';
import {
  readQuickCostConflict,
  readQuickCostFieldIssue,
  type QuickCostConflict,
  type QuickCostFieldCode,
} from '../lib/quick-cost-error';

import { useClearQuickCost } from './use-clear-quick-cost';
import { useSetQuickCost } from './use-set-quick-cost';
import { useUpdateCostProfile } from './use-update-cost-profile';

/**
 * Which surface writes the quick amount. It names the flow (dialog copy, the
 * "update the profile" rule), never the request target: every mode sends a
 * VARIANTS target with the given ids.
 */
export type QuickCostEntryMode = 'SINGLE' | 'PRODUCT' | 'BULK';

export interface QuickCostEntryArgs {
  orgId: string;
  storeId: string;
  mode: QuickCostEntryMode;
  /** The variants written (VARIANTS target, in every mode) and whose caches are patched. */
  variantIds: readonly string[];
  /**
   * Runs after a successful quick amount set (never after a clear or a profile
   * update) with the server's count of targets that changed. It runs from the
   * mutation's own options, so it fires even if the caller unmounts before the
   * request settles, and it runs before `onChanged`.
   */
  onSet?: (changedVariantCount: number) => void;
  onChanged?: () => void;
}

export interface QuickCostSubmitInput {
  amountGross: string;
  vatRate?: number;
}

export interface QuickCostSubmitOptions {
  /** Set when the seller already answered "only these products": sends detachPurchaseProfiles true. */
  detachedProfileIds?: readonly string[];
}

export type QuickCostSubmitResult =
  | { status: 'SAVED'; changedVariantCount: number }
  | { status: 'CONFLICT' }
  | { status: 'VAT_REQUIRED'; detachedProfileIds: string[] | null }
  | { status: 'INVALID'; code: QuickCostFieldCode }
  | { status: 'FAILED' };

export interface QuickCostConflictState {
  conflict: QuickCostConflict;
  input: QuickCostSubmitInput;
  /** The exact target and cache ids that raised the 409; the retry reuses them even if the list refetched. */
  target: QuickCostTarget;
  cacheVariantIds: string[];
  /** SINGLE: one profile id. PRODUCT: one profile id and both counts present and equal. BULK: never. */
  canUpdateProfile: boolean;
}

export interface QuickCostEntry {
  submit: (
    input: QuickCostSubmitInput,
    options?: QuickCostSubmitOptions,
  ) => Promise<QuickCostSubmitResult>;
  /** Clears the quick amount behind the today-impact gate (asks every time). */
  clear: () => Promise<void>;
  isBusy: boolean;
  conflictState: QuickCostConflictState | null;
  /** Retries the stored input on the stored target with detachPurchaseProfiles true. */
  resolveWithOnlyTheseProducts: () => Promise<QuickCostSubmitResult>;
  /**
   * PATCHes the single profile with { amountGross } only, then onChanged. True once the
   * profile is updated and the conflict closed; false when nothing was sent or the update
   * failed (the global toast has fired and the conflict stays).
   */
  resolveWithProfileUpdate: () => Promise<boolean>;
  dismissConflict: () => void;
  clearGate: TodayImpactGate;
}

/** One quick-cost write: the input, where it goes, and the detach answer it carries. */
interface QuickCostWrite {
  input: QuickCostSubmitInput;
  target: QuickCostTarget;
  cacheVariantIds: string[];
  /** Present only when the seller chose to detach these purchase cost profiles. */
  detachedProfileIds?: string[];
}

const VAT_RATE_REQUIRED: QuickCostFieldCode = 'QUICK_COST_VAT_RATE_REQUIRED';

/**
 * Whether the conflict dialog may offer "update the profile": only when every
 * target is on the one profile, so a profile edit means the same thing as the
 * typed amount. Every link has quantity 1 until link quantities ship; that
 * later change must add the "linked with quantity 1" condition here.
 */
function canUpdateProfileFor(mode: QuickCostEntryMode, conflict: QuickCostConflict): boolean {
  const oneProfile = conflict.profileIds.length === 1;
  switch (mode) {
    case 'SINGLE':
      return oneProfile;
    case 'PRODUCT':
      return (
        oneProfile &&
        conflict.conflictingVariantCount !== null &&
        conflict.targetVariantCount !== null &&
        conflict.conflictingVariantCount === conflict.targetVariantCount
      );
    case 'BULK':
      return false;
    default: {
      const _exhaustive: never = mode;
      throw new Error(`Unhandled quick cost entry mode: ${_exhaustive}`);
    }
  }
}

/**
 * The controller behind every quick purchase cost entry (row cell, popover,
 * parent row, bulk dialog). It writes through the set and clear hooks, turns
 * every answer into a result the caller can branch on (it never rethrows and
 * never toasts: busy, forbidden and server errors keep the global toast), and
 * holds the purchase-profile conflict the dialog renders.
 *
 * The callbacks read `args` of the current render; the conflict keeps the exact
 * target that raised it, so a list refetch never changes what the retry writes.
 */
export function useQuickCostEntry(args: QuickCostEntryArgs): QuickCostEntry {
  const { orgId, storeId, mode, variantIds, onSet, onChanged } = args;
  const setMutation = useSetQuickCost({
    onSuccess: (data) => {
      onSet?.(data.changedVariantCount);
      onChanged?.();
    },
  });
  const clearMutation = useClearQuickCost({ onSuccess: onChanged });
  const updateMutation = useUpdateCostProfile();
  const clearGate = useTodayImpactGate({ orgId, storeId });
  const [conflictState, setConflictState] = React.useState<QuickCostConflictState | null>(null);
  // Set while a write this controller started is in flight. `isBusy` is render
  // state, so two calls in the same tick would both pass it; this ref is written
  // only inside the callbacks, never during render.
  const writingRef = React.useRef(false);

  const isBusy =
    setMutation.isPending ||
    clearMutation.isPending ||
    updateMutation.isPending ||
    clearGate.isChecking ||
    clearGate.pending !== null;

  async function write(request: QuickCostWrite): Promise<QuickCostSubmitResult> {
    writingRef.current = true;
    try {
      const response = await setMutation.mutateAsync({
        orgId,
        target: request.target,
        amountGross: request.input.amountGross,
        ...(request.input.vatRate === undefined ? {} : { vatRate: request.input.vatRate }),
        detachPurchaseProfiles: request.detachedProfileIds !== undefined,
        cacheVariantIds: request.cacheVariantIds,
        ...(request.detachedProfileIds === undefined
          ? {}
          : { detachedProfileIds: request.detachedProfileIds }),
      });
      return { status: 'SAVED', changedVariantCount: response.changedVariantCount };
    } catch (error) {
      // Every refusal becomes a result: the conflict opens the dialog, a field
      // issue is shown by the form, and anything else has been toasted by the
      // global MutationCache onError.
      const conflict = readQuickCostConflict(error);
      if (conflict !== null) {
        setConflictState({
          conflict,
          input: request.input,
          target: request.target,
          cacheVariantIds: request.cacheVariantIds,
          canUpdateProfile: canUpdateProfileFor(mode, conflict),
        });
        return { status: 'CONFLICT' };
      }
      const issue = readQuickCostFieldIssue(error);
      if (issue === null) return { status: 'FAILED' };
      if (issue.code === VAT_RATE_REQUIRED) {
        return {
          status: 'VAT_REQUIRED',
          detachedProfileIds: request.detachedProfileIds ?? null,
        };
      }
      return { status: 'INVALID', code: issue.code };
    } finally {
      writingRef.current = false;
    }
  }

  async function submit(
    input: QuickCostSubmitInput,
    options?: QuickCostSubmitOptions,
  ): Promise<QuickCostSubmitResult> {
    if (isBusy || writingRef.current) return { status: 'FAILED' };
    const ids = [...variantIds];
    const detachedProfileIds = options?.detachedProfileIds;
    return write({
      input,
      target: { kind: 'VARIANTS', variantIds: ids },
      cacheVariantIds: [...ids],
      ...(detachedProfileIds === undefined ? {} : { detachedProfileIds: [...detachedProfileIds] }),
    });
  }

  async function resolveWithOnlyTheseProducts(): Promise<QuickCostSubmitResult> {
    const state = conflictState;
    if (state === null || isBusy || writingRef.current) return { status: 'FAILED' };
    const result = await write({
      input: state.input,
      target: state.target,
      cacheVariantIds: state.cacheVariantIds,
      detachedProfileIds: [...state.conflict.profileIds],
    });
    // The server checks VAT after the conflict, so a VAT refusal here already
    // carries the detach answer: the caller's VAT form resubmits with it and the
    // seller is never asked the detach question twice.
    if (result.status === 'SAVED' || result.status === 'VAT_REQUIRED') setConflictState(null);
    return result;
  }

  async function resolveWithProfileUpdate(): Promise<boolean> {
    const state = conflictState;
    if (state === null || !state.canUpdateProfile || isBusy || writingRef.current) return false;
    const profileId = state.conflict.profileIds[0];
    if (profileId === undefined) return false;
    writingRef.current = true;
    try {
      // Amount only: the profile keeps its VAT rate, and the dialog says so.
      await updateMutation.mutateAsync({
        orgId,
        profileId,
        body: { amountGross: state.input.amountGross },
      });
    } catch {
      // The global MutationCache onError has toasted the failure; the dialog
      // stays open for another try.
      return false;
    } finally {
      writingRef.current = false;
    }
    setConflictState(null);
    onChanged?.();
    return true;
  }

  async function clear(): Promise<void> {
    if (isBusy || writingRef.current) return;
    const ids = [...variantIds];
    await clearGate.run({
      change: { kind: 'QUICK_COST_CLEAR', variantIds: ids },
      policy: 'ALWAYS',
      // Rejects on failure so the confirm dialog stays open (the global
      // MutationCache onError has toasted it).
      action: async () => {
        await clearMutation.mutateAsync({ orgId, variantIds: ids });
      },
    });
  }

  function dismissConflict(): void {
    setConflictState(null);
  }

  return {
    submit,
    clear,
    isBusy,
    conflictState,
    resolveWithOnlyTheseProducts,
    resolveWithProfileUpdate,
    dismissConflict,
    clearGate,
  };
}
