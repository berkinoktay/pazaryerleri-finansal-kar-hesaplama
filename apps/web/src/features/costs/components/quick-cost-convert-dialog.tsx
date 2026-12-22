'use client';

import { zodResolver } from '@hookform/resolvers/zod';
import { COST_PROFILE_NAME_MAX_LENGTH, formatCurrency } from '@pazarsync/utils';
import { useTranslations } from 'next-intl';
import * as React from 'react';
import { useForm } from 'react-hook-form';
import { toast } from 'sonner';
import { z } from 'zod';

import { OfflineSendNote } from '@/components/patterns/offline-send-note';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from '@/components/ui/form';
import { Input } from '@/components/ui/input';
import {
  CostProfileFormServerError,
  SERVER_ERROR,
} from '@/features/costs/components/cost-profile-form';
import { useConvertQuickCost } from '@/features/costs/hooks/use-convert-quick-cost';
import {
  isCostProfileValidationError,
  readCostProfileFieldIssues,
} from '@/features/costs/lib/cost-profile-field-error';
import type { QuickAmount } from '@/features/costs/types/cost-profile.types';
import {
  NAME_TOO_LONG_ERROR_CODE,
  costProfileNameSchema,
} from '@/features/costs/validation/cost-profile.schema';
import { useIsOnline } from '@/lib/use-is-online';

export interface QuickCostConvertDialogProps {
  orgId: string;
  /** The variant whose quick amount becomes a profile. */
  variantId: string;
  /** The saved quick amount, named in the description. */
  quickAmount: QuickAmount;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * Called after the convert succeeds, never on error. Fires even if the owner unmounts
   * before the request settles.
   */
  onChanged?: () => void;
  /**
   * Passed to the dialog content: where the focus goes when the dialog closes. The popover
   * that opened it is already shut, so the popover's trigger takes it.
   */
  onCloseAutoFocus?: (event: Event) => void;
}

/**
 * Asks for the name that turns a variant's quick amount into a named cost profile. The
 * amount, its price history and the variant's link to it stay; only the name is new.
 *
 * On success it closes and a toast names the profile. While the write runs, Escape and the
 * close button do nothing: a refusal needs the dialog to be shown in. A refused convert keeps
 * the dialog open with the typed name focused: the global toast tells why (a name already in
 * use, a busy store), and a `VALIDATION_ERROR`, which that toast leaves to the form, shows
 * under the field, or as a form-level message when it is not about the name.
 */
export function QuickCostConvertDialog({
  orgId,
  variantId,
  quickAmount,
  open,
  onOpenChange,
  onChanged,
  onCloseAutoFocus,
}: QuickCostConvertDialogProps): React.ReactElement {
  const t = useTranslations('costs.convertDialog');
  const convertMutation = useConvertQuickCost();

  function handleOpenChange(next: boolean): void {
    if (!next && convertMutation.isPending) return;
    onOpenChange(next);
  }

  // Awaited rather than passed as mutate callbacks, which React Query drops when the owner
  // unmounts before the answer.
  async function convert(name: string): Promise<void> {
    const converted = await convertMutation.mutateAsync({ orgId, variantId, name });
    toast.success(t('success', { name: converted.name }));
    onOpenChange(false);
    onChanged?.();
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>
            {t('description', {
              amount: formatCurrency(quickAmount.amountGross),
              rate: quickAmount.vatRate,
            })}
          </DialogDescription>
        </DialogHeader>

        {/* Mounted with the content, so every opening starts with an empty name. */}
        <QuickCostConvertForm
          onConvert={convert}
          onCancel={() => handleOpenChange(false)}
          isPending={convertMutation.isPending}
        />
      </DialogContent>
    </Dialog>
  );
}

// --- Parts ---

const convertFormSchema = z.object({ name: costProfileNameSchema });

type ConvertFormValues = z.output<typeof convertFormSchema>;

interface QuickCostConvertFormProps {
  /** Rejects with the API's refusal. */
  onConvert: (name: string) => Promise<void>;
  onCancel: () => void;
  isPending: boolean;
}

function QuickCostConvertForm({
  onConvert,
  onCancel,
  isPending,
}: QuickCostConvertFormProps): React.ReactElement {
  const t = useTranslations('costs.convertDialog');
  const tValidation = useTranslations('costs.form.validation');
  const tCommon = useTranslations('common');
  // Offline the submit button is disabled and the note says why.
  const isOnline = useIsOnline();
  const form = useForm<ConvertFormValues>({
    resolver: zodResolver(convertFormSchema),
    defaultValues: { name: '' },
  });

  // The profile form's messages for the same rule.
  function nameErrorMessage(code: string): string {
    if (code === NAME_TOO_LONG_ERROR_CODE) {
      return tValidation('nameTooLong', { max: COST_PROFILE_NAME_MAX_LENGTH });
    }
    return code === 'nameRequired' ? tValidation('nameRequired') : tValidation('invalidField');
  }

  async function submitValid({ name }: ConvertFormValues): Promise<void> {
    if (isPending || !isOnline) return;
    try {
      await onConvert(name);
    } catch (error) {
      const nameIssue = readCostProfileFieldIssues(error).find((issue) => issue.field === 'name');
      if (nameIssue !== undefined) {
        form.setError('name', { type: 'server', message: nameIssue.message });
      } else if (isCostProfileValidationError(error)) {
        form.setError(SERVER_ERROR, { type: 'server' });
      }
      form.setFocus('name');
    }
  }

  return (
    <Form {...form}>
      <form
        onSubmit={(event) => void form.handleSubmit(submitValid)(event)}
        noValidate
        className="gap-md flex flex-col"
      >
        <FormField
          control={form.control}
          name="name"
          render={({ field }) => (
            <FormItem>
              <FormLabel>{t('nameLabel')}</FormLabel>
              <FormControl>
                <Input
                  placeholder={t('namePlaceholder')}
                  autoComplete="off"
                  readOnly={isPending}
                  {...field}
                />
              </FormControl>
              <FormMessage render={nameErrorMessage} />
            </FormItem>
          )}
        />

        <CostProfileFormServerError />

        <OfflineSendNote />

        <DialogFooter>
          <Button type="button" variant="ghost" onClick={onCancel} disabled={isPending}>
            {tCommon('cancel')}
          </Button>
          <Button type="submit" loading={isPending} disabled={!isOnline}>
            {t('confirm')}
          </Button>
        </DialogFooter>
      </form>
    </Form>
  );
}
