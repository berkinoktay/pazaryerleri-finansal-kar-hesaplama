'use client';

import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { EM_DASH } from '@/lib/format-percent';
import { cn } from '@/lib/utils';

import type { ProductWithVariants, VariantSummary } from '../api/list-products.api';
import { useBulkUpdateVariantDimensionalWeight } from '../hooks/use-bulk-update-variant-dimensional-weight';
import { desiRange, type DesiRange } from '../lib/format-product';

import { BulkDesiForm } from './bulk-desi-form';
import { DesiAddButton } from './desi-cell';

export interface ParentRowDesiCellProps {
  orgId: string;
  storeId: string;
  product: ProductWithVariants;
  /** DATA_WRITE: the "Desi gir" call to action and its popover. Without it the desi is text only. */
  canWrite: boolean;
  /** Extra classes for the call to action (the table's numeric-cell alignment). */
  ctaClassName?: string;
}

/**
 * Desi column of a multi-variant product's collapsed row, like
 * ParentRowCostCell for cost:
 *   - Some variant has a known desi: the range of the known values ("1,5 – 3",
 *     or one value when they match). Variants that miss desi are left out of
 *     the range and show their own "Desi gir" once the row is expanded.
 *   - No variant has a known desi: "+ Desi gir", opening a popover that
 *     applies one value to every variant the row carries through the bulk
 *     desi endpoint. On the missing-desi tab the row carries only its missing
 *     variants, so only those are written.
 *
 * A member who cannot write (decision K3) gets the same range as text, or the
 * muted "no desi" line when a variant misses desi, or a dash, and never mounts
 * the bulk desi mutation (UX only; the backend refuses the write).
 */
export function ParentRowDesiCell({
  canWrite,
  ...props
}: ParentRowDesiCellProps): React.ReactElement {
  return canWrite ? (
    <WritableParentDesi {...props} />
  ) : (
    <ReadOnlyParentDesi variants={props.product.variants} />
  );
}

/** The range of the known desi values: one value when they match, tinted when overridden. */
function DesiRangeText({ range }: { range: DesiRange }): React.ReactElement {
  if (range.isSingle) {
    return (
      <span
        className={cn(
          'text-sm tabular-nums',
          range.anyOverridden ? 'text-primary font-medium' : 'text-foreground',
        )}
      >
        {range.min}
      </span>
    );
  }
  return (
    <span className="text-foreground text-sm tabular-nums">
      {range.min} – {range.max}
    </span>
  );
}

function ReadOnlyParentDesi({ variants }: { variants: VariantSummary[] }): React.ReactElement {
  const t = useTranslations('products.desiCell');
  const range = desiRange(variants);

  if (range !== null) {
    return <DesiRangeText range={range} />;
  }
  if (variants.some((v) => v.isDimensionalWeightMissing)) {
    return (
      <span className="text-muted-foreground text-xs whitespace-nowrap">
        {t('missingReadOnly')}
      </span>
    );
  }
  return <span className="text-muted-foreground">{EM_DASH}</span>;
}

/**
 * The writer's cell, owning the popover and the mutation for both states: the
 * optimistic update fills in the range the moment "apply" is pressed, so the
 * call to action and its popover stay while the popover is open or the save
 * is pending; the save's toast, inline error and close are not cut short.
 */
function WritableParentDesi({
  orgId,
  storeId,
  product,
  ctaClassName,
}: Omit<ParentRowDesiCellProps, 'canWrite'>): React.ReactElement {
  const t = useTranslations('products.parentDesi');
  const [open, setOpen] = React.useState(false);
  const mutation = useBulkUpdateVariantDimensionalWeight();
  const range = desiRange(product.variants);

  if (range !== null && !open && !mutation.isPending) {
    return <DesiRangeText range={range} />;
  }

  const variantIds = product.variants.map((v) => v.id);

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <DesiAddButton className={ctaClassName} />
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={6} className="p-md gap-sm flex w-80 flex-col">
        <div className="gap-3xs flex flex-col">
          <p className="text-foreground text-sm font-semibold">{t('title')}</p>
          <p className="text-muted-foreground text-xs">
            {t('description', { count: variantIds.length })}
          </p>
        </div>
        <BulkDesiForm
          orgId={orgId}
          storeId={storeId}
          variantIds={variantIds}
          mutation={mutation}
          inputId={`parent-desi-${product.id}`}
          allowClearAll={false}
          showHelp={false}
          tooManyMessage={(limit) => t('tooManyVariants', limit)}
          onDone={() => setOpen(false)}
          onCancel={() => setOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}
