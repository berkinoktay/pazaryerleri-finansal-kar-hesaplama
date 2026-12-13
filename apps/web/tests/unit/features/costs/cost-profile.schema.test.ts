import { describe, expect, it } from 'vitest';

import { COST_PROFILE_NOTE_MAX_LENGTH } from '@pazarsync/utils';

import { CostProfileType } from '@/features/costs/types/cost-profile.types';
import {
  costProfileFormSchema,
  type CostProfileFormInput,
} from '@/features/costs/validation/cost-profile.schema';

const VALID_VALUES: CostProfileFormInput = {
  name: 'Packaging cost',
  type: CostProfileType.PACKAGING,
  amountGross: '10',
  vatRate: 20,
  note: null,
};

/** The messages of the issues the schema reports on the amount field. */
function amountMessages(amountGross: string): string[] {
  const result = costProfileFormSchema.safeParse({ ...VALID_VALUES, amountGross });
  if (result.success) return [];
  return result.error.issues
    .filter((issue) => issue.path.length === 1 && issue.path[0] === 'amountGross')
    .map((issue) => issue.message);
}

describe('costProfileFormSchema amountGross', () => {
  it('refuses a text with exactly one message naming why', () => {
    expect(amountMessages('')).toEqual(['amountRequired']);
    expect(amountMessages('12,505')).toEqual(['amountInvalid']);
    expect(amountMessages('1.25.0')).toEqual(['amountInvalid']);
    expect(amountMessages('abc')).toEqual(['amountInvalid']);
    expect(amountMessages('-5')).toEqual(['amountNegative']);
    expect(amountMessages('10000000000')).toEqual(['amountTooLarge']);
    // A pasted barcode.
    expect(amountMessages('8690000000017')).toEqual(['amountTooLarge']);
  });

  it('accepts the text the seller typed in either decimal notation', () => {
    const texts = ['12.50', '12,5', '1.250', '1.250,50', '0'];
    const refused = texts.filter((text) => amountMessages(text).length > 0);
    expect(refused).toEqual([]);
  });
});

describe('costProfileFormSchema vatRate', () => {
  it('refuses a rate not yet picked with exactly the vatRateRequired code on the vatRate path', () => {
    const result = costProfileFormSchema.safeParse({ ...VALID_VALUES, vatRate: null });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.message)).toEqual(['vatRateRequired']);
    expect(result.error?.issues.map((issue) => issue.path)).toEqual([['vatRate']]);
  });

  // The current rates, and the former 8 and 18 a stored profile may still carry.
  it.each([0, 1, 10, 20, 8, 18])('accepts the whole rate %i and keeps it', (vatRate) => {
    const result = costProfileFormSchema.safeParse({ ...VALID_VALUES, vatRate });
    expect(result.success).toBe(true);
    expect(result.data?.vatRate).toBe(vatRate);
  });

  it.each([1.5, -1, 101])('refuses the rate %s the API would refuse', (vatRate) => {
    expect(costProfileFormSchema.safeParse({ ...VALID_VALUES, vatRate }).success).toBe(false);
  });
});

describe('costProfileFormSchema note', () => {
  it('refuses a note longer than the shared limit and accepts one at the limit', () => {
    const tooLong = costProfileFormSchema.safeParse({
      ...VALID_VALUES,
      note: 'x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH + 1),
    });
    expect(tooLong.error?.issues.map((issue) => issue.message)).toEqual(['noteTooLong']);

    const atLimit = costProfileFormSchema.safeParse({
      ...VALID_VALUES,
      note: 'x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH),
    });
    expect(atLimit.success).toBe(true);
  });

  it('measures the note without its surrounding whitespace, as the API does', () => {
    const padded = costProfileFormSchema.safeParse({
      ...VALID_VALUES,
      note: `  ${'x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH)}\n`,
    });
    expect(padded.success).toBe(true);
  });
});
