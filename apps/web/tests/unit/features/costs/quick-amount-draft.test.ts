import { describe, expect, it } from 'vitest';

import { COST_WRITE_MAX_VARIANT_IDS } from '@pazarsync/utils';

import {
  EACH_OWN_VAT,
  quickCostTargetIds,
  quickVatRateLabel,
  quickVatRateOptions,
  readAmountDraft,
  readVatChoice,
  sameAmount,
  type VatRateLabelKey,
} from '@/features/costs/lib/quick-amount-draft';
import { VAT_RATE_OPTIONS } from '@/features/costs/validation/cost-profile.schema';

describe('readAmountDraft', () => {
  it.each([
    ['12,50', '12.50'],
    ['0', '0.00'],
    ['1.250,5', '1250.50'],
    ['1.250', '1250.00'],
    ['12.500', '12500.00'],
    ['1.250.000,50', '1250000.50'],
    ['150', '150.00'],
    ['12,5', '12.50'],
    ['9999999999,99', '9999999999.99'],
    ['  150  ', '150.00'],
  ])('accepts %j as %j', (raw, amountGross) => {
    expect(readAmountDraft(raw)).toEqual({ ok: true, amountGross });
  });

  it.each([
    // A dot is accepted only in a well-formed thousands grouping of the integer part:
    // one to three leading digits (not starting with 0), then groups of exactly three digits.
    '12.50',
    '1.2',
    '.500',
    '0.500',
    '1250.000',
    '1.2345',
    '1.25.000',
    // More than two digits after the comma is refused, never rounded.
    '12,505',
    // Counted in the text: '12,500' parses to 12.5 but still holds three fraction digits.
    '12,500',
    // Empty.
    '',
    '  ',
    // Any sign.
    '-150',
    '150-',
    '+150',
    // Not a number.
    'abc',
    '1,2,3',
    // Above the Decimal(12,2) ceiling.
    '10000000000',
    // A 13-digit barcode pasted into the field.
    '8690000000017',
  ])('refuses %j', (raw) => {
    expect(readAmountDraft(raw)).toEqual({ ok: false });
  });
});

describe('sameAmount', () => {
  it('compares two amount strings as decimals', () => {
    expect(sameAmount('150', '150.00')).toBe(true);
    expect(sameAmount('150.00', '150.01')).toBe(false);
  });
});

describe('quickVatRateOptions', () => {
  it('is the six rates when no rate is stored', () => {
    expect(quickVatRateOptions(null)).toEqual([...VAT_RATE_OPTIONS]);
  });

  it('adds a stored rate outside the list in ascending order', () => {
    expect(quickVatRateOptions(9)).toEqual([0, 1, 8, 9, 10, 18, 20]);
  });

  it('does not repeat a stored rate that is already listed', () => {
    expect(quickVatRateOptions(20)).toEqual([...VAT_RATE_OPTIONS]);
  });
});

describe('quickVatRateLabel', () => {
  // Fake translators whose output names the key they were asked for: the real catalogs
  // render "18%" through both keys, so only the key tells which label was chosen.
  const tVatRates = (key: VatRateLabelKey): string => `costs.vatRates.${key}`;
  const tPopover = (key: 'vatOption', values: { rate: number }): string =>
    `products.costCell.popover.${key}:${values.rate.toString()}`;

  it.each([...VAT_RATE_OPTIONS])(
    'labels the standard rate %d with its costs.vatRates key',
    (rate) => {
      expect(quickVatRateLabel(rate, tVatRates, tPopover)).toBe(
        `costs.vatRates.${rate.toString()}`,
      );
    },
  );

  it('labels a stored rate outside the list with vatOption', () => {
    expect(quickVatRateLabel(9, tVatRates, tPopover)).toBe('products.costCell.popover.vatOption:9');
  });
});

describe('readVatChoice', () => {
  const options = quickVatRateOptions(null);

  it("reads each one's own rate as no rate to send", () => {
    expect(readVatChoice(EACH_OWN_VAT, options)).toEqual({ ok: true, vatRate: undefined });
  });

  it.each([...VAT_RATE_OPTIONS])('reads the listed rate %d as that rate', (rate) => {
    expect(readVatChoice(String(rate), options)).toEqual({ ok: true, vatRate: rate });
  });

  it('reads a stored rate outside the standard list when it is offered', () => {
    expect(readVatChoice('9', quickVatRateOptions(9))).toEqual({ ok: true, vatRate: 9 });
  });

  it.each(['', '9', '18.0', 'each', ' 18'])('refuses %j (empty or not offered)', (value) => {
    expect(readVatChoice(value, options)).toEqual({ ok: false });
  });
});

function variantIds(count: number): string[] {
  return Array.from({ length: count }, (_, index) => `variant-${index.toString()}`);
}

describe('quickCostTargetIds', () => {
  it('dedupes before counting against the cap', () => {
    // 501 ids, one of them a repeat of 'variant-0'.
    const result = quickCostTargetIds([...variantIds(COST_WRITE_MAX_VARIANT_IDS), 'variant-0']);
    expect(result.ids).toHaveLength(COST_WRITE_MAX_VARIANT_IDS);
    expect(result.overLimit).toBe(false);
  });

  it('is over the limit with one distinct id more than the cap', () => {
    const result = quickCostTargetIds(variantIds(COST_WRITE_MAX_VARIANT_IDS + 1));
    expect(result.ids).toHaveLength(COST_WRITE_MAX_VARIANT_IDS + 1);
    expect(result.overLimit).toBe(true);
  });

  it('lower-cases the ids and dedupes them case-insensitively', () => {
    expect(quickCostTargetIds(['ABC-1', 'abc-1', 'Def-2'])).toEqual({
      ids: ['abc-1', 'def-2'],
      overLimit: false,
    });
  });
});
