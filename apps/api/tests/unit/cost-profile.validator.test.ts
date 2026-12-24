import { describe, expect, it } from 'vitest';

import { CostChargeBasis } from '@pazarsync/db/enums';
import { COST_PROFILE_NAME_MAX_LENGTH, COST_PROFILE_NOTE_MAX_LENGTH } from '@pazarsync/utils';

import {
  createCostProfileSchema,
  listCostProfilesQuerySchema,
  updateCostProfileSchema,
} from '@/validators/cost-profile.validator';

// A cost profile is store-scoped: both schemas require a storeId.
const STORE_ID = '00000000-0000-4000-8000-000000000000';

// The ceiling of the Decimal(12,2) amount column, and the first amount above it.
const AMOUNT_CEILING = '9999999999.99';
const AMOUNT_ABOVE_CEILING = '10000000000.00';

interface ParseOutcome {
  error?: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> };
}

/** The issue codes a parse reports on one field, in order (none when it passed). */
function issueCodes(result: ParseOutcome, field: string): string[] {
  return (result.error?.issues ?? [])
    .filter((issue) => issue.path.includes(field))
    .map((issue) => issue.message);
}

// ─── createCostProfileSchema ──────────────────────────────────────────────────

describe('createCostProfileSchema', () => {
  const base = {
    storeId: STORE_ID,
    name: 'Flag 100x150',
    type: 'COGS' as const,
    amountGross: '25.50',
    vatRate: 18,
  };

  it('accepts a valid profile', () => {
    const result = createCostProfileSchema.safeParse(base);
    expect(result.success).toBe(true);
  });

  it('rejects an empty name', () => {
    const result = createCostProfileSchema.safeParse({ ...base, name: '' });
    expect(result.success).toBe(false);
    if (!result.success) {
      const hasNameIssue = result.error.issues.some((issue) => issue.path.includes('name'));
      expect(hasNameIssue).toBe(true);
    }
  });

  it('accepts a name at the shared limit and refuses one character more with NAME_TOO_LONG', () => {
    const atLimit = createCostProfileSchema.safeParse({
      ...base,
      name: 'x'.repeat(COST_PROFILE_NAME_MAX_LENGTH),
    });
    expect(atLimit.success).toBe(true);

    const tooLong = createCostProfileSchema.safeParse({
      ...base,
      name: 'x'.repeat(COST_PROFILE_NAME_MAX_LENGTH + 1),
    });
    expect(tooLong.success).toBe(false);
    expect(issueCodes(tooLong, 'name')).toEqual(['NAME_TOO_LONG']);
  });

  it('rejects amountGross with more than 2 decimal places', () => {
    const result = createCostProfileSchema.safeParse({ ...base, amountGross: '25.123' });
    expect(result.success).toBe(false);
  });

  it('rejects vatRate above 100', () => {
    const result = createCostProfileSchema.safeParse({ ...base, vatRate: 101 });
    expect(result.success).toBe(false);
  });

  it('refuses an amount above the column ceiling with the single issue AMOUNT_TOO_LARGE', () => {
    const result = createCostProfileSchema.safeParse({
      ...base,
      amountGross: AMOUNT_ABOVE_CEILING,
    });
    expect(result.success).toBe(false);
    expect(issueCodes(result, 'amountGross')).toEqual(['AMOUNT_TOO_LARGE']);
  });

  it('accepts the column ceiling itself', () => {
    const result = createCostProfileSchema.safeParse({ ...base, amountGross: AMOUNT_CEILING });
    expect(result.success).toBe(true);
  });

  it.each(['abc', '1.234'])(
    'refuses the malformed amount %s with AMOUNT_INVALID_FORMAT only, without throwing',
    (amountGross) => {
      const result = createCostProfileSchema.safeParse({ ...base, amountGross });
      expect(result.success).toBe(false);
      expect(issueCodes(result, 'amountGross')).toEqual(['AMOUNT_INVALID_FORMAT']);
    },
  );

  it('refuses a note longer than the limit with NOTE_TOO_LONG and accepts one at the limit', () => {
    const tooLong = createCostProfileSchema.safeParse({
      ...base,
      note: 'x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH + 1),
    });
    expect(tooLong.success).toBe(false);
    expect(issueCodes(tooLong, 'note')).toEqual(['NOTE_TOO_LONG']);

    const atLimit = createCostProfileSchema.safeParse({
      ...base,
      note: 'x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH),
    });
    expect(atLimit.success).toBe(true);
  });

  it('refuses a null note: a new profile without a note leaves the field out', () => {
    const result = createCostProfileSchema.safeParse({ ...base, note: null });
    expect(result.success).toBe(false);
    expect(issueCodes(result, 'note')).toHaveLength(1);
  });

  it('applies defaults: vatRate 0', () => {
    const minimal = {
      storeId: STORE_ID,
      name: 'Minimal',
      type: 'OTHER' as const,
      amountGross: '10.00',
    };
    const result = createCostProfileSchema.safeParse(minimal);
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.vatRate).toBe(0);
    }
  });

  it('refuses a retired type with one issue on type', () => {
    const result = createCostProfileSchema.safeParse({ ...base, type: 'PACKAGING' });
    expect(result.success).toBe(false);
    expect(issueCodes(result, 'type')).toHaveLength(1);
    expect(result.error?.issues).toHaveLength(1);
  });

  it('leaves an omitted chargeBasis undefined: the service picks the basis, not the schema', () => {
    const result = createCostProfileSchema.safeParse({ ...base, type: 'OTHER' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.chargeBasis).toBeUndefined();
    }
  });

  it.each(Object.values(CostChargeBasis))('accepts the basis %s', (chargeBasis) => {
    const result = createCostProfileSchema.safeParse({ ...base, type: 'OTHER', chargeBasis });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.chargeBasis).toBe(chargeBasis);
    }
  });

  it.each(['PER_PACKAGE', null])('refuses the unknown basis %s', (chargeBasis) => {
    const result = createCostProfileSchema.safeParse({ ...base, type: 'OTHER', chargeBasis });
    expect(result.success).toBe(false);
    expect(issueCodes(result, 'chargeBasis')).toHaveLength(1);
    expect(result.error?.issues).toHaveLength(1);
  });
});

// ─── updateCostProfileSchema ──────────────────────────────────────────────────

describe('updateCostProfileSchema', () => {
  it('leaves an omitted field undefined: a PATCH changes only the fields it sends', () => {
    const amountOnly = updateCostProfileSchema.safeParse({ amountGross: '30.00' });
    expect(amountOnly.success).toBe(true);
    if (amountOnly.success) {
      expect(amountOnly.data).toEqual({ amountGross: '30.00' });
      expect(amountOnly.data.vatRate).toBeUndefined();
    }

    const empty = updateCostProfileSchema.safeParse({});
    expect(empty.success).toBe(true);
    if (empty.success) {
      expect(empty.data).toEqual({});
    }
  });

  it('strips type: a role is fixed at creation and is not part of a PATCH', () => {
    const withAmount = updateCostProfileSchema.safeParse({ type: 'OTHER', amountGross: '30.00' });
    expect(withAmount.success).toBe(true);
    if (withAmount.success) {
      expect(withAmount.data).toEqual({ amountGross: '30.00' });
    }

    const typeOnly = updateCostProfileSchema.safeParse({ type: 'COGS' });
    expect(typeOnly.success).toBe(true);
    if (typeOnly.success) {
      expect(typeOnly.data).toEqual({});
    }
  });

  it('accepts a name at the shared limit and refuses one character more with NAME_TOO_LONG', () => {
    const atLimit = updateCostProfileSchema.safeParse({
      name: 'x'.repeat(COST_PROFILE_NAME_MAX_LENGTH),
    });
    expect(atLimit.success).toBe(true);

    const tooLong = updateCostProfileSchema.safeParse({
      name: 'x'.repeat(COST_PROFILE_NAME_MAX_LENGTH + 1),
    });
    expect(tooLong.success).toBe(false);
    expect(issueCodes(tooLong, 'name')).toEqual(['NAME_TOO_LONG']);
  });

  it('refuses an amount above the column ceiling with the single issue AMOUNT_TOO_LARGE', () => {
    const result = updateCostProfileSchema.safeParse({ amountGross: AMOUNT_ABOVE_CEILING });
    expect(result.success).toBe(false);
    expect(issueCodes(result, 'amountGross')).toEqual(['AMOUNT_TOO_LARGE']);
  });

  it('accepts the column ceiling itself', () => {
    const result = updateCostProfileSchema.safeParse({ amountGross: AMOUNT_CEILING });
    expect(result.success).toBe(true);
  });

  it.each(['abc', '1.234'])(
    'refuses the malformed amount %s with AMOUNT_INVALID_FORMAT only, without throwing',
    (amountGross) => {
      const result = updateCostProfileSchema.safeParse({ amountGross });
      expect(result.success).toBe(false);
      expect(issueCodes(result, 'amountGross')).toEqual(['AMOUNT_INVALID_FORMAT']);
    },
  );

  it('refuses a note longer than the limit with NOTE_TOO_LONG and accepts one at the limit', () => {
    const tooLong = updateCostProfileSchema.safeParse({
      note: 'x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH + 1),
    });
    expect(tooLong.success).toBe(false);
    expect(issueCodes(tooLong, 'note')).toEqual(['NOTE_TOO_LONG']);

    const atLimit = updateCostProfileSchema.safeParse({
      note: 'x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH),
    });
    expect(atLimit.success).toBe(true);
  });

  it('accepts a null note, which clears the saved one', () => {
    const result = updateCostProfileSchema.safeParse({ note: null });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.note).toBeNull();
    }
  });

  it('leaves an omitted chargeBasis undefined: a PATCH without it cannot reset the saved basis', () => {
    const result = updateCostProfileSchema.safeParse({ amountGross: '30.00' });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.chargeBasis).toBeUndefined();
    }
  });

  it.each(Object.values(CostChargeBasis))(
    'accepts a PATCH of the basis %s alone',
    (chargeBasis) => {
      const result = updateCostProfileSchema.safeParse({ chargeBasis });
      expect(result.success).toBe(true);
      if (result.success) {
        expect(result.data).toEqual({ chargeBasis });
      }
    },
  );

  it.each(['PER_PACKAGE', null])('refuses the unknown basis %s', (chargeBasis) => {
    const result = updateCostProfileSchema.safeParse({ chargeBasis });
    expect(result.success).toBe(false);
    expect(issueCodes(result, 'chargeBasis')).toHaveLength(1);
    expect(result.error?.issues).toHaveLength(1);
  });
});

// ─── listCostProfilesQuerySchema ─────────────────────────────────────────────

describe('listCostProfilesQuerySchema', () => {
  it('accepts the required storeId with defaults', () => {
    const result = listCostProfilesQuerySchema.safeParse({ storeId: STORE_ID });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.limit).toBe(25);
      expect(result.data.archived).toBeUndefined();
      expect(result.data.type).toBeUndefined();
    }
  });

  it('transforms archived string to boolean', () => {
    const trueResult = listCostProfilesQuerySchema.safeParse({
      storeId: STORE_ID,
      archived: 'true',
    });
    expect(trueResult.success).toBe(true);
    if (trueResult.success) expect(trueResult.data.archived).toBe(true);

    const falseResult = listCostProfilesQuerySchema.safeParse({
      storeId: STORE_ID,
      archived: 'false',
    });
    expect(falseResult.success).toBe(true);
    if (falseResult.success) expect(falseResult.data.archived).toBe(false);
  });

  it('rejects an invalid CostProfileType', () => {
    const result = listCostProfilesQuerySchema.safeParse({
      storeId: STORE_ID,
      type: 'INVALID_TYPE',
    });
    expect(result.success).toBe(false);
  });

  it('coerces limit from string and rejects out-of-range values', () => {
    const validResult = listCostProfilesQuerySchema.safeParse({ storeId: STORE_ID, limit: '50' });
    expect(validResult.success).toBe(true);
    if (validResult.success) expect(validResult.data.limit).toBe(50);

    const tooLargeResult = listCostProfilesQuerySchema.safeParse({
      storeId: STORE_ID,
      limit: '101',
    });
    expect(tooLargeResult.success).toBe(false);
  });
});
