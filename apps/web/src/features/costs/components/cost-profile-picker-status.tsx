'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Button } from '@/components/ui/button';
import { CommandEmpty } from '@/components/ui/command';
import { Skeleton } from '@/components/ui/skeleton';

export type CostProfilePickerState = 'loading' | 'error' | 'ready';

/**
 * The picker state of a cost profile list query. A failed background refetch
 * that still has cached data stays 'ready': the cached list is shown. A query
 * paused while offline is pending without fetching, and it reads as 'loading'
 * too, not as an empty list.
 */
export function pickerStateOf(query: {
  isPending: boolean;
  isError: boolean;
  data: unknown;
}): CostProfilePickerState {
  if (query.isError && query.data === undefined) return 'error';
  if (query.isPending) return 'loading';
  return 'ready';
}

export interface CostProfilePickerStatusProps {
  state: CostProfilePickerState;
  /** The "no matching profile" text of the picker, shown only once the list loaded. */
  emptyLabel: string;
  /** Rows are listed below: loading then adds no skeletons, which would push those rows down. */
  hasRows: boolean;
}

/**
 * The non-option rows of a cost profile picker's CommandList: skeleton rows while
 * the first list loads (a search over listed rows is told to assistive tech only) and the empty text (CommandEmpty) once it loaded. A failed list
 * renders nothing here: its alert lives outside the listbox, in
 * CostProfilePickerLoadError.
 */
export function CostProfilePickerStatus({
  state,
  emptyLabel,
  hasRows,
}: CostProfilePickerStatusProps): React.ReactElement | null {
  const tCommon = useTranslations('common');

  switch (state) {
    case 'loading':
      if (hasRows) {
        return <div role="status" aria-busy aria-label={tCommon('loading')} className="sr-only" />;
      }
      return (
        // Loading is NOT an empty catalog: skeleton option rows keep
        // CommandEmpty ("no results") for genuinely empty responses.
        <div
          role="status"
          aria-busy
          aria-label={tCommon('loading')}
          className="p-xs gap-3xs flex flex-col"
        >
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-8 w-4/5" />
          <Skeleton className="h-8 w-full" />
        </div>
      );
    case 'error':
      // A failed list is NOT an empty catalog either: no CommandEmpty here.
      return null;
    case 'ready':
      return (
        <CommandEmpty className="text-muted-foreground px-md py-sm text-xs">
          {emptyLabel}
        </CommandEmpty>
      );
    default: {
      const exhaustive: never = state;
      throw new Error(`Unhandled cost profile picker state: ${String(exhaustive)}`);
    }
  }
}

export interface CostProfilePickerLoadErrorProps {
  onRetry: () => void;
}

/**
 * The load error of a cost profile picker, with a retry. Rendered between the
 * CommandInput and the CommandList: the list is a listbox, and an alert with a
 * button is not a valid child of it.
 */
export function CostProfilePickerLoadError({
  onRetry,
}: CostProfilePickerLoadErrorProps): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  const tCommon = useTranslations('common');

  return (
    <div role="alert" className="px-md py-sm gap-sm flex items-center justify-between text-xs">
      <span className="text-muted-foreground">{t('profilesLoadError')}</span>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        className="text-primary"
        // cmdk handles Enter on its root (it selects the active option and
        // prevents the default), which would swallow the button's own Enter.
        onKeyDown={(event) => event.stopPropagation()}
        onClick={onRetry}
      >
        {tCommon('retry')}
      </Button>
    </div>
  );
}
