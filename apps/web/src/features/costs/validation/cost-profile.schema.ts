/**
 * Frontend Zod validation schema for the cost profile form.
 *
 * Mirrors the backend `createCostProfileSchema`
 * (apps/api/src/validators/cost-profile.validator.ts).
 *
 * Enum values come from @pazarsync/db/enums — no string literals per
 * feedback_no_string_literal_enum_duplicates.
 */

import Decimal from 'decimal.js';
import { z } from 'zod';

import { CostProfileType } from '@pazarsync/db/enums';

const VAT_RATES = [0, 1, 8, 10, 18, 20] as const;

/** The API takes the amount with at most two fraction digits. */
export const AMOUNT_MAX_FRACTION_DIGITS = 2;

/**
 * Message code for an amount that is not a valid amount: unparsable text
 * ('1,2,3') or more than two fraction digits. It is not a
 * `costs.form.validation.*` key: the form shows the in-place cost editor's
 * message for the same refusal (`products.costCell.popover.amountInvalid`).
 */
export const AMOUNT_INVALID_ERROR_CODE = 'amountInvalid';

function parseAmount(value: string): Decimal | null {
  try {
    return new Decimal(value);
  } catch {
    return null;
  }
}

export const costProfileFormSchema = z.object({
  name: z.string().min(1, { message: 'nameRequired' }).max(100, { message: 'nameTooLong' }),
  type: z.enum([
    CostProfileType.COGS,
    CostProfileType.PACKAGING,
    CostProfileType.SHIPPING,
    CostProfileType.SOFTWARE,
    CostProfileType.MARKETING,
    CostProfileType.OTHER,
  ]),
  amountGross: z
    .string()
    .min(1, { message: 'amountRequired' })
    // Text that is not an amount (the field holds what was typed when it does
    // not parse) and a third fraction digit are refused, never rounded: the
    // seller sees the amount that is saved.
    .refine(
      (v) => {
        const amount = parseAmount(v);
        return amount !== null && amount.decimalPlaces() <= AMOUNT_MAX_FRACTION_DIGITS;
      },
      { message: AMOUNT_INVALID_ERROR_CODE },
    )
    .refine(
      (v) => {
        const amount = parseAmount(v);
        // Not an amount: reported by the refine above.
        return amount === null || amount.gte(0);
      },
      { message: 'amountNegative' },
    ),
  vatRate: z
    .number()
    .int()
    .refine((v) => (VAT_RATES as readonly number[]).includes(v)),
  note: z.string().max(2000).nullable(),
});

export type CostProfileFormValues = z.infer<typeof costProfileFormSchema>;

export const VAT_RATE_OPTIONS = VAT_RATES;
