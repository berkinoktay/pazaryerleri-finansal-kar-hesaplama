'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { COST_PROFILE_NAME_MAX_LENGTH, COST_PROFILE_NOTE_MAX_LENGTH } from '@pazarsync/utils';
import Decimal from 'decimal.js';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { useForm, useFormContext, useFormState, useWatch } from 'react-hook-form';

import { MoneyInput, formatTrMoneyFixed } from '@/components/patterns/money-input';
import { TodayImpactNote } from '@/components/patterns/today-impact-note';
import { Button } from '@/components/ui/button';
import {
  Form,
  FormControl,
  FormDescription,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { RadioGroup, RadioGroupItem } from '@/components/ui/radio-group';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Textarea } from '@/components/ui/textarea';

import { isPerOrderExpense } from '../lib/charge-basis';
import {
  isCostProfileValidationError,
  readCostProfileFieldIssues,
} from '../lib/cost-profile-field-error';
import { pricedFieldsChanged } from '../lib/priced-fields-changed';
import { quickVatRateLabel, quickVatRateOptions, readAmountDraft } from '../lib/quick-amount-draft';
import {
  CostChargeBasis,
  CostProfileType,
  isCostChargeBasis,
  isCostProfileType,
  isPurchaseProfile,
} from '../types/cost-profile.types';
import type { CostProfile } from '../types/cost-profile.types';
import {
  AMOUNT_INVALID_ERROR_CODE,
  AMOUNT_TOO_LARGE_ERROR_CODE,
  INVALID_FIELD_ERROR_CODE,
  NAME_TOO_LONG_ERROR_CODE,
  NOTE_TOO_LONG_ERROR_CODE,
  VAT_RATE_REQUIRED_ERROR_CODE,
  costProfileFormSchema,
  type CostProfileFormInput,
  type CostProfileFormValues,
} from '../validation/cost-profile.schema';

import { CostProfileTypeBadge } from './cost-profile-type-badge';

// Validation codes the schema (or a server field issue) sets as `message`, each
// an argument-free key under `costs.form.validation.*` in next-intl. A code whose
// message takes an argument (the name and note limits) has its own branch in
// `renderValidation` instead. Anything not in this set is a genuine zod-internal
// message (e.g. "Invalid enum value") and should pass through untranslated.
const VALIDATION_CODES = [
  'nameRequired',
  'amountRequired',
  'amountNegative',
  INVALID_FIELD_ERROR_CODE,
] as const;

type ValidationCode = (typeof VALIDATION_CODES)[number];

function knownValidationCode(value: string | undefined): ValidationCode | undefined {
  return VALIDATION_CODES.find((code) => code === value);
}

/**
 * The form-level server error, read back as `errors.root.server`: a `422 VALIDATION_ERROR`
 * with no issue on a field the form shows (e.g. one on the store). RHF clears it on the
 * next submit.
 */
export const SERVER_ERROR = 'root.server';

/** What a submit handler may do with the form it was called from. */
export interface CostProfileFormSubmitHelpers {
  /**
   * Shows a save's `422 VALIDATION_ERROR` in the form, since the global error toast leaves
   * that code to it: each issue on a field the form shows goes under that field, and the
   * first one is focused. When no issue is on such a field (one on the store, or none at
   * all), the form shows a form-level message instead. True for a `VALIDATION_ERROR`; false
   * for any other error, which the global error pipeline handles.
   */
  showServerFieldErrors: (error: unknown) => boolean;
}

interface CostProfileFormProps {
  /** When editing an existing profile, supply it for pre-filling. */
  initialValues?: Partial<CostProfileFormValues>;
  /**
   * Receives the valid values; `amountGross` is the amount as a dot decimal with exactly two
   * fraction digits ('1.250,5' typed is '1250.50'). `helpers` shows the save's server
   * field errors in the form, from the mutation's own error callback.
   */
  onSubmit: (values: CostProfileFormValues, helpers: CostProfileFormSubmitHelpers) => void;
  onCancel: () => void;
  isSubmitting?: boolean;
  /** Rendered above the button row, e.g. the today's-orders note of an edit. */
  footerNote?: React.ReactNode;
  /**
   * Rendered between `footerNote` and the button row, inside the form: an optional section
   * that belongs to the profile but not to its fields (the price history of the edited one).
   */
  beforeActions?: React.ReactNode;
  /**
   * Fixes the profile's role and hides the role field: the seller writes name,
   * amount and VAT, and picks how an extra expense is charged (a profile created
   * from a cost popover section).
   */
  lockedType?: CostProfileType;
  /**
   * The saved role of the profile being edited (edit only). A role is fixed when the
   * profile is created, so the field is read-only: it shows the role and says why it
   * cannot change. The update request has no type field.
   */
  savedType?: CostProfileType;
  /**
   * The submit button: a confirm the save opened (a priced edit of a shared profile) hands
   * the focus back to it when it closes.
   */
  submitRef?: React.Ref<HTMLButtonElement>;
}

/**
 * Shared form for creating and editing cost profiles.
 *
 * Used by `CostProfileCreateDialog`, for both flows.
 * Fields: name, role, charge basis, amount, vatRate, note. The role is a two-option
 * choice on a create, read-only on an edit (`savedType`) and hidden when `lockedType`
 * is set. The charge basis is a two-option choice shown for an extra expense only, in
 * all three cases.
 * A new profile's VAT starts unpicked; an edit offers the stored rate too.
 */
export function CostProfileForm({
  initialValues,
  onSubmit,
  onCancel,
  isSubmitting = false,
  footerNote,
  beforeActions,
  lockedType,
  savedType,
  submitRef,
}: CostProfileFormProps): React.ReactElement {
  const t = useTranslations('costs.form');
  const tTypes = useTranslations('costs.types');
  const tChargeBasis = useTranslations('costs.chargeBasis');
  const tValidation = useTranslations('costs.form.validation');
  const tAmountEditor = useTranslations('products.costCell.popover');
  const tQuickCostErrors = useTranslations('costs.quickCost.errors');
  const tVatRates = useTranslations('costs.vatRates');

  // Translate the schema's error code (costs.form.validation.<code>) for the
  // canonical FormMessage; unknown codes pass through (zod-internal messages).
  // An invalid amount and an unpicked VAT rate show the in-place cost editor's
  // message, a too-large amount the quick cost entry's; a too-long name or note names the
  // limit.
  const renderValidation = (code: string): string => {
    if (code === AMOUNT_INVALID_ERROR_CODE) return tAmountEditor('amountInvalid');
    if (code === VAT_RATE_REQUIRED_ERROR_CODE) return tAmountEditor('vatRequired');
    if (code === AMOUNT_TOO_LARGE_ERROR_CODE) return tQuickCostErrors('AMOUNT_TOO_LARGE');
    if (code === NAME_TOO_LONG_ERROR_CODE) {
      return tValidation('nameTooLong', { max: COST_PROFILE_NAME_MAX_LENGTH });
    }
    if (code === NOTE_TOO_LONG_ERROR_CODE) {
      return tValidation('noteTooLong', { max: COST_PROFILE_NOTE_MAX_LENGTH });
    }
    const known = knownValidationCode(code);
    return known !== undefined ? tValidation(known) : code;
  };

  const initialAmountGross = initialValues?.amountGross ?? '';
  // The field holds the amount input's text, so a saved amount is seeded the way the
  // input shows it ('10.00' is '10,00').
  const initialAmountText =
    initialAmountGross === '' ? '' : formatTrMoneyFixed(new Decimal(initialAmountGross));

  const form = useForm<CostProfileFormInput, unknown, CostProfileFormValues>({
    resolver: zodResolver(costProfileFormSchema),
    defaultValues: {
      name: initialValues?.name ?? '',
      type: lockedType ?? initialValues?.type ?? CostProfileType.COGS,
      chargeBasis: initialValues?.chargeBasis ?? CostChargeBasis.PER_UNIT,
      amountGross: initialAmountText,
      // A new profile assumes no rate: the seller picks one before the save.
      vatRate: initialValues?.vatRate ?? null,
      note: initialValues?.note ?? null,
    },
  });

  // The picked basis keeps its value when the role is switched to product cost, so the basis
  // counts only together with the role.
  const [type, chargeBasis] = useWatch({ control: form.control, name: ['type', 'chargeBasis'] });

  // The current rates; an edit of a stored rate outside them offers that rate too. Built
  // from the form's own default rate, not from `initialValues`: a parent may re-render the
  // form with fresh values after a refetch while the fields keep their first defaults, and
  // the select must still offer the rate its field holds.
  const vatOptions = quickVatRateOptions(form.formState.defaultValues?.vatRate ?? null);

  // A save the API refused as invalid: each issue under its field, the first one
  // focused, or the form-level message when no issue is on a field of this form.
  // Called from the submit handler's mutation callback, never from an effect, so a
  // reopened form never shows an earlier save's errors.
  const showServerFieldErrors = (error: unknown): boolean => {
    if (!isCostProfileValidationError(error)) return false;
    // With the role locked or read-only the field takes no input, so an issue on it has no
    // place: the form-level message shows it instead.
    const roleEditable = lockedType === undefined && savedType === undefined;
    const issues = readCostProfileFieldIssues(error).filter(
      (issue) => issue.field !== 'type' || roleEditable,
    );
    if (issues.length === 0) {
      form.setError(SERVER_ERROR, { type: 'server' });
      return true;
    }
    issues.forEach((issue, index) => {
      form.setError(
        issue.field,
        { type: 'server', message: issue.message },
        { shouldFocus: index === 0 },
      );
    });
    return true;
  };

  // The amount field holds the typed text, which the schema has already read and
  // accepted; reading it again gives the amount to send, a dot decimal with exactly
  // two digits ('30' -> '30.00', '12.5' -> '12.50'). The check only narrows the type.
  const submitValid = (values: CostProfileFormValues): void => {
    const amount = readAmountDraft(values.amountGross);
    if (!amount.ok) return;
    onSubmit({ ...values, amountGross: amount.amountGross }, { showServerFieldErrors });
  };

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(submitValid)} className="gap-md flex flex-col">
        {/* Name */}
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{t('fields.name')}</FormLabel>
              <FormControl>
                <Input placeholder={t('fields.namePlaceholder')} autoComplete="off" {...field} />
              </FormControl>
              <FormMessage render={renderValidation} />
            </FormItem>
          )}
        />

        {/* Role: hidden when the caller fixes it, read-only on an edit (a role is fixed when
            the profile is created), otherwise a choice between the two roles. */}
        {lockedType === undefined ? (
          <FormField
            control={form.control}
            name="type"
            render={({ field }) =>
              savedType !== undefined ? (
                // A plain label: no control carries the item's id in this state. The row stays
                // inside the field render, where the description finds its item.
                <FormItem>
                  <Label>{t('fields.type')}</Label>
                  <div>
                    <CostProfileTypeBadge type={savedType} />
                  </div>
                  <FormDescription>{t('fields.typeLocked')}</FormDescription>
                </FormItem>
              ) : (
                <FormItem>
                  <FormLabel>{t('fields.type')}</FormLabel>
                  {/* A label's `for` names no radio group, so the group carries its own name. */}
                  <FormControl>
                    <RadioGroup
                      value={field.value}
                      onValueChange={(next) => {
                        if (isCostProfileType(next)) field.onChange(next);
                      }}
                      aria-label={t('fields.type')}
                      className="gap-sm flex flex-col"
                    >
                      {Object.values(CostProfileType).map((role) => (
                        <RadioChoiceOption
                          key={role}
                          value={role}
                          label={tTypes(role)}
                          help={t(`typeHelp.${role}`)}
                        />
                      ))}
                    </RadioGroup>
                  </FormControl>
                  <FormMessage render={renderValidation} />
                </FormItem>
              )
            }
          />
        ) : null}

        {/* How an extra expense is charged; a product cost has no choice. */}
        {isPurchaseProfile({ type }) ? null : (
          <FormField
            control={form.control}
            name="chargeBasis"
            render={({ field }) => (
              <FormItem>
                <FormLabel>{t('fields.chargeBasis')}</FormLabel>
                {/* A label's `for` names no radio group, so the group carries its own name. */}
                <FormControl>
                  <RadioGroup
                    value={field.value}
                    onValueChange={(next) => {
                      if (isCostChargeBasis(next)) field.onChange(next);
                    }}
                    aria-label={t('fields.chargeBasis')}
                    className="gap-sm flex flex-col"
                  >
                    {Object.values(CostChargeBasis).map((basis) => (
                      <RadioChoiceOption
                        key={basis}
                        value={basis}
                        label={tChargeBasis(basis)}
                        help={t(`chargeBasisHelp.${basis}`)}
                      />
                    ))}
                  </RadioGroup>
                </FormControl>
              </FormItem>
            )}
          />
        )}

        {/* Amount */}
        <FormField
          control={form.control}
          name="amountGross"
          render={({ field, fieldState }) => (
            <FormItem>
              {/* The amount is entered with VAT included, which the label and the help text say:
                  the amount on the supplier invoice, or, for an expense charged once per
                  order, what one order costs on average. */}
              <FormLabel>{t('fields.amountGross')}</FormLabel>
              {/* The field keeps the text the seller typed ('1.250,50', '12.50'); the
                  schema reads it and the submit sends the amount it reads. MoneyInput
                  reads its initial value once and shows it with two decimals ('10.00'
                  is '10,00'), the same text the form value is seeded with. */}
              <FormControl>
                <MoneyInput
                  ref={field.ref}
                  name={field.name}
                  onBlur={field.onBlur}
                  // The seed is selected, so typing replaces it instead of appending to it.
                  onFocus={(event) => event.currentTarget.select()}
                  defaultValue={initialAmountGross === '' ? null : new Decimal(initialAmountGross)}
                  fixedFraction
                  onChange={(_next, text) => field.onChange(text)}
                  autoComplete="off"
                  invalid={fieldState.invalid}
                />
              </FormControl>
              <FormDescription>
                {isPerOrderExpense({ type, chargeBasis })
                  ? t('fields.amountGrossPerOrderHelp')
                  : t('fields.amountGrossHelp')}
              </FormDescription>
              <FormMessage render={renderValidation} />
            </FormItem>
          )}
        />

        {/* VAT rate: empty (the placeholder) until a rate is picked. The picked value is
            looked up among the offered rates, never read with Number(): Number('') is 0,
            a silent 0% rate. */}
        <FormField
          control={form.control}
          name="vatRate"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{t('fields.vatRate')}</FormLabel>
              <Select
                value={field.value === null ? '' : String(field.value)}
                onValueChange={(next) =>
                  field.onChange(vatOptions.find((rate) => String(rate) === next) ?? null)
                }
              >
                <FormControl>
                  <SelectTrigger ref={field.ref} aria-required>
                    <SelectValue placeholder={t('fields.vatRatePlaceholder')} />
                  </SelectTrigger>
                </FormControl>
                <SelectContent>
                  {vatOptions.map((rate) => (
                    <SelectItem key={rate} value={String(rate)}>
                      {quickVatRateLabel(rate, tVatRates, tAmountEditor)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FormMessage render={renderValidation} />
            </FormItem>
          )}
        />

        {/* Note */}
        <FormField
          control={form.control}
          name="note"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{t('fields.note')}</FormLabel>
              <FormControl>
                <Textarea
                  ref={field.ref}
                  name={field.name}
                  onBlur={field.onBlur}
                  placeholder={t('fields.notePlaceholder')}
                  rows={3}
                  value={field.value ?? ''}
                  onChange={(e) => field.onChange(e.target.value || null)}
                />
              </FormControl>
              <FormMessage render={renderValidation} />
            </FormItem>
          )}
        />

        <CostProfileFormServerError />

        {footerNote}

        {beforeActions}

        {/* Actions */}
        <div className="gap-sm flex justify-end">
          <Button type="button" variant="ghost" onClick={onCancel} disabled={isSubmitting}>
            {t('cancel')}
          </Button>
          <Button ref={submitRef} type="submit" disabled={isSubmitting}>
            {isSubmitting ? '…' : t('submit')}
          </Button>
        </div>
      </form>
    </Form>
  );
}

interface RadioChoiceOptionProps {
  value: string;
  label: string;
  /** What the option means, read out as the radio's description. */
  help: string;
}

/**
 * One option of the form's radio choices (the role, how an extra expense is charged): the
 * radio, its label and its help text stacked under the label. The label carries the 44px
 * touch target on a coarse pointer; the radio's top margin keeps it level with the label's
 * first line in both sizes.
 */
function RadioChoiceOption({ value, label, help }: RadioChoiceOptionProps): React.ReactElement {
  const itemId = React.useId();
  const helpId = React.useId();
  return (
    <div className="gap-sm flex min-w-0 items-start">
      <RadioGroupItem
        value={value}
        id={itemId}
        aria-describedby={helpId}
        className="mt-0.5 pointer-coarse:mt-3"
      />
      <div className="gap-3xs flex min-w-0 flex-col">
        <Label
          htmlFor={itemId}
          className="cursor-pointer leading-snug pointer-coarse:flex pointer-coarse:min-h-11 pointer-coarse:items-center"
        >
          {label}
        </Label>
        <p id={helpId} className="text-2xs text-muted-foreground">
          {help}
        </p>
      </div>
    </div>
  );
}

/**
 * The form-level message of a save the API refused as invalid with no issue on a field
 * the form shows. Without it that save would fail silently, since the global error toast
 * leaves `VALIDATION_ERROR` to the form. Reads the enclosing form's state, whichever cost
 * profile form that is.
 */
export function CostProfileFormServerError(): React.ReactElement | null {
  const tErrors = useTranslations('common.errors');
  const { errors } = useFormState<CostProfileFormInput>();
  if (errors.root?.server === undefined) return null;
  return (
    <p role="alert" aria-atomic="true" className="text-2xs text-destructive font-medium">
      {tErrors('VALIDATION_ERROR')}
    </p>
  );
}

interface CostProfileEditImpactNoteProps {
  orgId: string;
  /** The saved profile the form edits; its store scopes the preview. */
  profile: CostProfile;
}

/**
 * The edit form's note on how many of today's orders the save recalculates,
 * shown only while the amount, the VAT rate or the charge basis differs from the
 * saved profile: a name- or note-only save recalculates nothing, so it shows no
 * line and asks for no preview. Reads the values of the enclosing `CostProfileForm`
 * (its form context), so it is rendered as that form's `footerNote`. Watches only
 * the priced fields, so typing a name does not re-render it.
 */
export function CostProfileEditImpactNote({
  orgId,
  profile,
}: CostProfileEditImpactNoteProps): React.ReactElement | null {
  const { control } = useFormContext<CostProfileFormInput>();
  const [vatRate, amountGross, chargeBasis] = useWatch({
    control,
    name: ['vatRate', 'amountGross', 'chargeBasis'],
  });
  // Name, note and role never count as a priced change, so the saved ones stand in.
  const values = {
    name: profile.name,
    note: profile.note,
    type: profile.type,
    chargeBasis,
    vatRate,
    amountGross,
  };
  if (!pricedFieldsChanged(profile, values)) return null;
  return (
    <TodayImpactNote
      orgId={orgId}
      storeId={profile.storeId}
      change={{ kind: 'COST_PROFILE_EDIT', profileId: profile.id }}
    />
  );
}

/**
 * Converts a CostProfile response from the API into CostProfileFormValues
 * for pre-filling the edit form.
 */
export function profileToFormValues(profile: CostProfile): CostProfileFormValues {
  return {
    name: profile.name,
    type: profile.type,
    chargeBasis: profile.chargeBasis,
    amountGross: profile.amountGross,
    vatRate: profile.vatRate,
    note: profile.note,
  };
}
