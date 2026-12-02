'use client';

import { useTranslations } from 'next-intl';

import {
  profitBlockerMessage,
  type ProfitBlocker,
  type ProfitBlockerAction,
} from '../lib/profit-blocker-message';

/** The localized reasons of a set of blockers and the one link that fixes them, if any. */
export interface ProfitBlockerReasons {
  reasons: string[];
  /**
   * The first fix link a blocker offers. The blockers that carry one share the same fix
   * (the outbound and the return leg both missing an own tariff price), so one is enough.
   */
  action: ProfitBlockerAction | null;
}

/**
 * The seller-facing sentence for each profit blocker, in the API's order. Two
 * blockers that read the same sentence (two missing fee definitions, say) show it
 * once; a blocker without a sentence (`profitBlockerMessage` returns null) is skipped.
 */
export function useProfitBlockerReasons(blockers: readonly ProfitBlocker[]): ProfitBlockerReasons {
  const t = useTranslations('profitBlockers');
  const unknownCarrier = t('unknownCarrier');

  const reasons: string[] = [];
  let action: ProfitBlockerAction | null = null;
  for (const blocker of blockers) {
    const message = profitBlockerMessage(blocker, unknownCarrier);
    if (message === null) continue;
    const text = t(message.key, message.values);
    if (!reasons.includes(text)) reasons.push(text);
    action ??= message.action ?? null;
  }
  return { reasons, action };
}
