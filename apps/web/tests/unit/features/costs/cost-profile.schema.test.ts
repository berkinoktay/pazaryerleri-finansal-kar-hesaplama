import { describe, expect, it } from 'vitest';

import { COST_PROFILE_NAME_MAX_LENGTH, COST_PROFILE_NOTE_MAX_LENGTH } from '@pazarsync/utils';

import { CostChargeBasis, CostProfileType } from '@/features/costs/types/cost-profile.types';
import {
  costProfileFormSchema,
  type CostProfileFormInput,
} from '@/features/costs/validation/cost-profile.schema';

const VALID_VALUES: CostProfileFormInput = {
  name: 'Packaging cost',
  type: CostProfileType.OTHER,
  chargeBasis: CostChargeBasis.PER_UNIT,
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

/** The messages of the issues the schema reports on the name field. */
function nameMessages(name: string): string[] {
  const result = costProfileFormSchema.safeParse({ ...VALID_VALUES, name });
  if (result.success) return [];
  return result.error.issues
    .filter((issue) => issue.path.length === 1 && issue.path[0] === 'name')
    .map((issue) => issue.message);
}

describe('costProfileFormSchema name', () => {
  it('accepts a name at the shared limit, which is the 120 the API allows', () => {
    expect(COST_PROFILE_NAME_MAX_LENGTH).toBe(120);
    expect(nameMessages('x'.repeat(COST_PROFILE_NAME_MAX_LENGTH))).toEqual([]);
  });

  it('refuses a name one character over the limit with exactly the nameTooLong code', () => {
    expect(nameMessages('x'.repeat(COST_PROFILE_NAME_MAX_LENGTH + 1))).toEqual(['nameTooLong']);
  });

  it('measures the name without its surrounding whitespace, as the API does', () => {
    expect(nameMessages(`  ${'x'.repeat(COST_PROFILE_NAME_MAX_LENGTH)}\n`)).toEqual([]);
  });

  it('refuses a name of only whitespace with exactly the nameRequired code', () => {
    expect(nameMessages('   ')).toEqual(['nameRequired']);
    expect(nameMessages('')).toEqual(['nameRequired']);
  });
});

describe('costProfileFormSchema type', () => {
  it("accepts exactly the enum's values and refuses 'PACKAGING'", () => {
    const accepted = Object.values(CostProfileType).filter(
      (type) => costProfileFormSchema.safeParse({ ...VALID_VALUES, type }).success,
    );
    expect(accepted).toEqual(Object.values(CostProfileType));

    const retired = costProfileFormSchema.safeParse({ ...VALID_VALUES, type: 'PACKAGING' });
    expect(retired.success).toBe(false);
    expect(retired.error?.issues.map((issue) => issue.path)).toEqual([['type']]);
  });
});

describe('costProfileFormSchema chargeBasis', () => {
  it("accepts exactly the enum's values and refuses any other", () => {
    const accepted = Object.values(CostChargeBasis).filter(
      (chargeBasis) => costProfileFormSchema.safeParse({ ...VALID_VALUES, chargeBasis }).success,
    );
    expect(accepted).toEqual(Object.values(CostChargeBasis));

    const unknown = costProfileFormSchema.safeParse({ ...VALID_VALUES, chargeBasis: 'PER_PARCEL' });
    expect(unknown.error?.issues.map((issue) => issue.path)).toEqual([['chargeBasis']]);
  });

  it('a product cost with a basis left over from the other role is valid: the save leaves it out', () => {
    const result = costProfileFormSchema.safeParse({
      ...VALID_VALUES,
      type: CostProfileType.COGS,
      chargeBasis: CostChargeBasis.PER_ORDER,
    });
    expect(result.success).toBe(true);
  });
});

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
