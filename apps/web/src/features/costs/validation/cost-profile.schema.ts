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

import { CostChargeBasis, CostProfileType } from '@pazarsync/db/enums';
import {
  COST_PROFILE_NAME_MAX_LENGTH,
  COST_PROFILE_NOTE_MAX_LENGTH,
  COST_VAT_RATE_MAX,
} from '@pazarsync/utils';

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

/**
 * Message code for a name longer than the shared name limit
 * (`costs.form.validation.nameTooLong`, which names the limit).
 */
export const NAME_TOO_LONG_ERROR_CODE = 'nameTooLong';

/**
 * Message code for a note longer than the shared note limit
 * (`costs.form.validation.noteTooLong`, which names the limit).
 */
export const NOTE_TOO_LONG_ERROR_CODE = 'noteTooLong';

/**
 * Message code for a field the API refused with a code the form has no message of its
 * own for (`costs.form.validation.invalidField`).
 */
export const INVALID_FIELD_ERROR_CODE = 'invalidField';

/** Message code for a profile saved without a VAT rate (`products.costCell.popover.vatRequired`). */
export const VAT_RATE_REQUIRED_ERROR_CODE = 'vatRateRequired';

/** The message code of each reason the amount reader refuses a text. */
const AMOUNT_REFUSAL_CODES = {
  empty: 'amountRequired',
  invalid: AMOUNT_INVALID_ERROR_CODE,
  negative: 'amountNegative',
  tooLarge: AMOUNT_TOO_LARGE_ERROR_CODE,
} as const satisfies Record<AmountRefusal, string>;

/**
 * A profile's name, for every form that asks for one. Measured without the surrounding
 * whitespace, as the API trims before its own limits. A blank name is refused as missing; the
 * two conditions exclude each other, so a name gets at most one message.
 */
export const costProfileNameSchema = z
  .string()
  .refine((name) => name.trim().length > 0, { message: 'nameRequired' })
  .refine((name) => name.trim().length <= COST_PROFILE_NAME_MAX_LENGTH, {
    message: NAME_TOO_LONG_ERROR_CODE,
  });

export const costProfileFormSchema = z.object({
  name: costProfileNameSchema,
  // The profile's role; it follows the enum, as the API's schema does.
  type: z.enum(CostProfileType),
  // How an extra expense is charged. A product cost has no such field, but the form keeps the
  // basis picked before the role was switched, so it is valid here and left out of the request.
  chargeBasis: z.enum(CostChargeBasis),
  // The field holds the text the seller typed. It is read the way every cost amount field
  // reads it, and a refused text gets exactly one message naming why: never rounded or
  // corrected, so the seller sees the amount that is saved.
  amountGross: z.string().superRefine((text, ctx) => {
    const draft = readAmountDraft(text);
    if (!draft.ok) ctx.addIssue({ code: 'custom', message: AMOUNT_REFUSAL_CODES[draft.reason] });
  }),
  // The picked rate; null until one is picked (a new profile assumes no rate). Any whole rate the
  // API accepts is valid: the form offers the current rates, and an edit also offers the stored one.
  vatRate: z
    .number()
    .int()
    .min(0)
    .max(COST_VAT_RATE_MAX)
    .nullable()
    .transform((rate, ctx) => {
      if (rate !== null) return rate;
      ctx.issues.push({ code: 'custom', message: VAT_RATE_REQUIRED_ERROR_CODE, input: rate });
      return z.NEVER;
    }),
  // Measured without the surrounding whitespace, as the API trims before its own limit.
  note: z
    .string()
    .refine((note) => note.trim().length <= COST_PROFILE_NOTE_MAX_LENGTH, {
      message: NOTE_TOO_LONG_ERROR_CODE,
    })
    .nullable(),
});

/** What the form's fields hold: the VAT rate may still be unpicked. */
export type CostProfileFormInput = z.input<typeof costProfileFormSchema>;
/** What a valid submit produces: the VAT rate picked. */
export type CostProfileFormValues = z.output<typeof costProfileFormSchema>;
