import Decimal from 'decimal.js';
import { describe, expect, it } from 'vitest';

import { COST_WRITE_MAX_VARIANT_IDS } from '@pazarsync/utils';

import { formatTrMoneyFixed } from '@/components/patterns/money-input';
import {
  EACH_OWN_VAT,
  quickAmountRefusalMessage,
  quickAmountUnchanged,
  quickCostTargetIds,
  quickVatRateLabel,
  quickVatRateOptions,
  readAmountDraft,
  readVatChoice,
  sameAmount,
  type VatRateLabelKey,
} from '@/features/costs/lib/quick-amount-draft';
import { VAT_RATE_OPTIONS } from '@/features/costs/lib/cost-amount-constants';

/** Every accepted raw text with the amount it reads as. */
const ACCEPTED: ReadonlyArray<readonly [string, string]> = [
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
  // A dot followed by one or two digits is the decimal separator.
  ['12.50', '12.50'],
  ['12.5', '12.50'],
  ['1.2', '1.20'],
  ['.5', '0.50'],
  ['.50', '0.50'],
  ['0.5', '0.50'],
  ['1250.5', '1250.50'],
  ['  12.50  ', '12.50'],
  ['9999999999.99', '9999999999.99'],
  // Three digits after a dot stay a thousands group.
  ['12.505', '12505.00'],
  ['1.250,50', '1250.50'],
  ['9.999.999.999,99', '9999999999.99'],
];

describe('readAmountDraft', () => {
  it.each(ACCEPTED)('accepts %j as %j', (raw, amountGross) => {
    expect(readAmountDraft(raw)).toEqual({ ok: true, amountGross });
  });

  it.each([
    // A dot is the decimal only before one or two digits; any other dot must sit in a
    // well-formed thousands grouping: one to three leading digits (not starting with 0),
    // then groups of exactly three digits.
    '1.25.0',
    '1.250.50',
    '12.',
    '.500',
    '0.500',
    '1250.000',
    '1.2345',
    '1.25.000',
    // A dot after the decimal comma.
    '1,250.50',
    // More than two digits after the comma is refused, never rounded.
    '12,505',
    // Counted in the text: '12,500' parses to 12.5 but still holds three fraction digits.
    '12,500',
    // An inner space.
    '12 .50',
    // A plus sign, or a minus sign anywhere but in front.
    '150-',
    '+150',
    '+12.50',
    // Not a number.
    'abc',
    '1,2,3',
    '.',
    ',',
    // A minus sign before text that is not an amount.
    '--5',
    '-',
  ])('refuses %j as invalid', (raw) => {
    expect(readAmountDraft(raw)).toEqual({ ok: false, reason: 'invalid' });
  });

  it.each(['', '   '])('refuses %j as empty', (raw) => {
    expect(readAmountDraft(raw)).toEqual({ ok: false, reason: 'empty' });
  });

  it.each(['-150', '-12,50', '-12.50', '-0'])('refuses %j as negative', (raw) => {
    expect(readAmountDraft(raw)).toEqual({ ok: false, reason: 'negative' });
  });

  it.each([
    // Above the Decimal(12,2) ceiling.
    '10000000000',
    '10000000000.00',
    '10.000.000.000',
    // A 13-digit barcode pasted into the field.
    '8690000000017',
  ])('refuses %j as too large', (raw) => {
    expect(readAmountDraft(raw)).toEqual({ ok: false, reason: 'tooLarge' });
  });

  it.each(ACCEPTED)('reads its own output back to the same amount (%j)', (raw) => {
    const first = readAmountDraft(raw);
    if (!first.ok) throw new Error(`expected ${raw} to be accepted`);
    expect(readAmountDraft(first.amountGross)).toEqual({
      ok: true,
      amountGross: first.amountGross,
    });
  });

  it.each(['0.00', '90.00', '12.50'])(
    'reads a two-decimal seed of %j back to the same amount',
    (amountGross) => {
      expect(readAmountDraft(formatTrMoneyFixed(new Decimal(amountGross)))).toEqual({
        ok: true,
        amountGross,
      });
    },
  );
});

describe('quickAmountRefusalMessage', () => {
  const tPopover = (key: 'amountInvalid'): string => `products.costCell.popover.${key}`;
  const tQuickCostErrors = (key: 'AMOUNT_TOO_LARGE'): string => `costs.quickCost.errors.${key}`;

  it.each(['empty', 'invalid', 'negative'] as const)(
    'shows the invalid-amount message for a %s refusal',
    (reason) => {
      expect(quickAmountRefusalMessage(reason, tPopover, tQuickCostErrors)).toBe(
        'products.costCell.popover.amountInvalid',
      );
    },
  );

  it('shows the too-large message for a too-large refusal', () => {
    expect(quickAmountRefusalMessage('tooLarge', tPopover, tQuickCostErrors)).toBe(
      'costs.quickCost.errors.AMOUNT_TOO_LARGE',
    );
  });
});

describe('sameAmount', () => {
  it('compares two amount strings as decimals', () => {
    expect(sameAmount('150', '150.00')).toBe(true);
    expect(sameAmount('150.00', '150.01')).toBe(false);
  });
});

describe('quickAmountUnchanged', () => {
  const saved = { amountGross: '150.00', vatRate: 20 };

  it('is false without a saved quick amount', () => {
    expect(quickAmountUnchanged(null, '150.00')).toBe(false);
  });

  it('compares the amount by value', () => {
    expect(quickAmountUnchanged(saved, '150')).toBe(true);
    expect(quickAmountUnchanged(saved, '150.01')).toBe(false);
  });

  it('keeps the saved rate when no rate is sent, and compares a sent rate', () => {
    expect(quickAmountUnchanged(saved, '150.00')).toBe(true);
    expect(quickAmountUnchanged(saved, '150.00', 20)).toBe(true);
    expect(quickAmountUnchanged(saved, '150.00', 10)).toBe(false);
  });
});

describe('quickVatRateOptions', () => {
  it('is the four current rates when no rate is stored', () => {
    expect(quickVatRateOptions(null)).toEqual([0, 1, 10, 20]);
  });

  it('adds a stored rate outside the list in ascending order', () => {
    expect(quickVatRateOptions(9)).toEqual([0, 1, 9, 10, 20]);
    expect(quickVatRateOptions(18)).toEqual([0, 1, 10, 18, 20]);
    expect(quickVatRateOptions(8)).toEqual([0, 1, 8, 10, 20]);
  });

  it('does not repeat a stored rate that is already listed', () => {
    expect(quickVatRateOptions(20)).toEqual([...VAT_RATE_OPTIONS]);
  });
});

describe('quickVatRateLabel', () => {
  // Fake translators whose output names the key they were asked for: the real catalogs
  // render "20%" through both keys, so only the key tells which label was chosen.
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

  it('labels a stored 18 with vatOption', () => {
    expect(quickVatRateLabel(18, tVatRates, tPopover)).toBe(
      'products.costCell.popover.vatOption:18',
    );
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

  it('refuses a former 18 unless it is the stored rate', () => {
    expect(readVatChoice('18', quickVatRateOptions(null))).toEqual({ ok: false });
    expect(readVatChoice('18', quickVatRateOptions(18))).toEqual({ ok: true, vatRate: 18 });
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
