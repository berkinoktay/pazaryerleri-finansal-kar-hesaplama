// The breakdown modal on every campaign page explains a missing profit with the
// page's `reason.NO_COST` sentence. The seller enters a cost on the product; a
// cost profile is not the thing to ask for. The marketplace campaign page reads
// the discounts page's sentence, so five namespaces cover all six pages.

import { describe, expect, it } from 'vitest';

import en from '../../../../messages/en.json';
import tr from '../../../../messages/tr.json';

interface NoCostReasonCopy {
  page: string;
  tr: string;
  en: string;
}

const NO_COST_REASONS: readonly NoCostReasonCopy[] = [
  {
    page: 'commissionTariffsPage',
    tr: tr.commissionTariffsPage.reason.NO_COST,
    en: en.commissionTariffsPage.reason.NO_COST,
  },
  {
    page: 'plusCommissionTariffsPage',
    tr: tr.plusCommissionTariffsPage.reason.NO_COST,
    en: en.plusCommissionTariffsPage.reason.NO_COST,
  },
  {
    page: 'productLabelsPage',
    tr: tr.productLabelsPage.reason.NO_COST,
    en: en.productLabelsPage.reason.NO_COST,
  },
  {
    page: 'flashProductsPage',
    tr: tr.flashProductsPage.reason.NO_COST,
    en: en.flashProductsPage.reason.NO_COST,
  },
  {
    page: 'discountsPage',
    tr: tr.discountsPage.reason.NO_COST,
    en: en.discountsPage.reason.NO_COST,
  },
];

describe('NO_COST reason copy on campaign pages', () => {
  it.each(NO_COST_REASONS)(
    '$page: the NO_COST reason asks for a cost, not a cost profile',
    ({ tr: trSentence, en: enSentence }) => {
      expect(trSentence).not.toMatch(/profil/i);
      expect(enSentence).not.toMatch(/profile/i);
    },
  );

  it('every campaign page shows the same NO_COST sentence', () => {
    expect(new Set(NO_COST_REASONS.map((reason) => reason.tr)).size).toBe(1);
    expect(new Set(NO_COST_REASONS.map((reason) => reason.en)).size).toBe(1);
  });
});
