/**
 * Frontend Zod validation schema for the cost profile form.
 *
 * Mirrors the backend `createCostProfileSchema`
 * (apps/api/src/validators/cost-profile.validator.ts).
 *
 * Enum values come from @pazarsync/db/enums — no string literals per
 * feedback_no_string_literal_enum_duplicates.
 */

import { z } from 'zod';

import { CostProfileType } from '@pazarsync/db/enums';

import { VAT_RATE_OPTIONS } from '../lib/cost-amount-constants';
import { readAmountDraft, type AmountRefusal } from '../lib/quick-amount-draft';

/**
 * Message code for an amount that is not a valid amount: unparsable text
 * ('1,2,3') or more than two fraction digits. It is not a
 * `costs.form.validation.*` key: the form shows the in-place cost editor's
 * message for the same refusal (`products.costCell.popover.amountInvalid`).
 */
export const AMOUNT_INVALID_ERROR_CODE = 'amountInvalid';

/**
 * Message code for an amount above the ceiling of the amount columns. It is not a
 * `costs.form.validation.*` key: the form shows the quick cost entry's message for the
 * same refusal (`costs.quickCost.errors.AMOUNT_TOO_LARGE`).
 */
export const AMOUNT_TOO_LARGE_ERROR_CODE = 'amountTooLarge';

/** The message code of each reason the amount reader refuses a text. */
const AMOUNT_REFUSAL_CODES = {
  empty: 'amountRequired',
  invalid: AMOUNT_INVALID_ERROR_CODE,
  negative: 'amountNegative',
  tooLarge: AMOUNT_TOO_LARGE_ERROR_CODE,
} as const satisfies Record<AmountRefusal, string>;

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
  // The field holds the text the seller typed. It is read the way every cost amount field
  // reads it, and a refused text gets exactly one message naming why: never rounded or
  // corrected, so the seller sees the amount that is saved.
  amountGross: z.string().superRefine((text, ctx) => {
    const draft = readAmountDraft(text);
    if (!draft.ok) ctx.addIssue({ code: 'custom', message: AMOUNT_REFUSAL_CODES[draft.reason] });
  }),
  vatRate: z
    .number()
    .int()
    .refine((v) => VAT_RATE_OPTIONS.some((rate) => rate === v)),
  note: z.string().max(2000).nullable(),
});

export type CostProfileFormValues = z.infer<typeof costProfileFormSchema>;
