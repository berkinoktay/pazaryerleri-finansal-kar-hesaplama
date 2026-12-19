'use client';

import { PlusSignIcon } from 'hugeicons-react';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { EM_DASH } from '@/lib/format-percent';
import { formatTrDecimal } from '@/lib/parse-tr-decimal';
import { cn } from '@/lib/utils';

import type { VariantSummary } from '../api/list-products.api';

/** The classes of the "Desi gir" call to action, shared by DesiAddButton and DesiCell. */
export const DESI_ADD_BUTTON_CLASS =
  'text-muted-foreground hover:text-primary hover:bg-primary/5 duration-fast gap-2xs inline-flex h-7 cursor-pointer items-center rounded-sm px-2 text-xs transition-colors';

/** The icon and label of the "Desi gir" call to action, shared by DesiAddButton and DesiCell. */
function DesiAddContent(): React.ReactElement {
  const t = useTranslations('products.desiCell');
  return (
    <>
      <PlusSignIcon className="size-icon-xs" />
      {t('addDesi')}
    </>
  );
}

/**
 * The "Desi gir" call to action: the variant cell's missing-desi state and
 * the parent row's popover trigger when no variant of a product has a desi.
 * Same look as the cost cell's "Maliyet ekle". Takes button props and a ref
 * (React 19 passes `ref` as a prop) so a Radix trigger can render it directly:
 * aria-expanded lands on the button and focus returns to it on close.
 */
export function DesiAddButton({
  className,
  ...props
}: React.ComponentPropsWithRef<'button'>): React.ReactElement {
  return (
    <button type="button" {...props} className={cn(DESI_ADD_BUTTON_CLASS, className)}>
      <DesiAddContent />
    </button>
  );
}

/**
 * Button props and a ref (React 19 passes `ref` as a prop), so the desi popover's
 * trigger renders the cell directly: aria-expanded lands on the button and the
 * focus returns to it when the popover or its clear confirmation closes.
 */
export interface DesiCellProps extends React.ComponentPropsWithRef<'button'> {
  variant: VariantSummary;
}

/**
 * Desi (dimensional weight) cell for a product variant row in the products table.
 *
 * Three visual states:
 *   - Missing desi (the backend's `isDimensionalWeightMissing`: no override
 *     and Trendyol sent no desi, so the wire value is null): the "Desi gir"
 *     call to action, mirroring the cost cell's empty affordance. The rule
 *     lives in the backend only; this cell reads the flag and never
 *     re-derives it from the values.
 *   - A desi, no user override: the number in Turkish format ("1,5") with
 *       `tabular-nums`. A stored desi of 0 is still a value and renders "0".
 *   - A desi, user override: the number tinted in `text-primary` with a
 *       small leading dot. The dot sits before the number, away from the
 *       right-aligned column edge, so overridden and plain digits end on
 *       one line. The override is the load-bearing UX signal, so
 *       it gets a semantic color, not an alpha shortcut. A seller desi is at
 *       least 1, but a stored override of 0 still renders "0" here, not the
 *       call to action.
 *
 * The 32px height (`h-7`) matches the cost cell to keep dense-table rhythm.
 *
 * Both faces are one host `<button>`, so a desi cleared to "Desi gir" (or set
 * from it) keeps the same DOM node, and the focus on it, when the value changes.
 */
export function DesiCell({ variant, className, ...props }: DesiCellProps): React.ReactElement {
  const t = useTranslations('products.desiCell');

  // An empty desi the backend does not flag (a digital variant needs none)
  // still has no value to show, so the call to action is the honest rendering.
  if (variant.isDimensionalWeightMissing || variant.dimensionalWeight === null) {
    return (
      <button type="button" {...props} className={cn(DESI_ADD_BUTTON_CLASS, className)}>
        <DesiAddContent />
      </button>
    );
  }

  const overridden = variant.isDimensionalWeightOverridden;

  return (
    <button
      type="button"
      aria-label={overridden ? t('overrideAria') : undefined}
      {...props}
      className={cn(
        'gap-2xs hover:bg-muted/60 duration-fast inline-flex h-7 cursor-pointer items-center rounded-sm px-2 text-sm tabular-nums transition-colors',
        overridden ? 'text-primary font-medium' : 'text-foreground',
        className,
      )}
    >
      {overridden ? (
        <span aria-hidden className="text-primary text-2xs">
          ●
        </span>
      ) : null}
      {formatTrDecimal(variant.dimensionalWeight)}
    </button>
  );
}

/**
 * The desi of a variant for a member who cannot write: plain text, no button,
 * like the cost cell's read-only face.
 *   - Missing desi (the backend's `isDimensionalWeightMissing`): one muted "no desi" line.
 *   - An empty desi the backend does not flag (a digital variant needs none): a dash.
 *   - A desi: the number in Turkish format, tinted with the leading dot when overridden.
 *     A stored 0 is a value and renders "0".
 *
 * The writer's override label says "you set this", which is wrong for a viewer, so the
 * marker is announced with a neutral "set manually" line instead.
 */
export function ReadOnlyDesi({ variant }: { variant: VariantSummary }): React.ReactElement {
  const t = useTranslations('products.desiCell');

  if (variant.isDimensionalWeightMissing) {
    return (
      <span className="text-muted-foreground text-xs whitespace-nowrap">
        {t('missingReadOnly')}
      </span>
    );
  }
  if (variant.dimensionalWeight === null) {
    return <span className="text-muted-foreground">{EM_DASH}</span>;
  }

  const overridden = variant.isDimensionalWeightOverridden;

  return (
    <span
      className={cn(
        'gap-2xs inline-flex items-center text-sm tabular-nums',
        overridden ? 'text-primary font-medium' : 'text-foreground',
      )}
    >
      {overridden ? (
        <>
          <span aria-hidden className="text-primary text-2xs">
            ●
          </span>
          <span className="sr-only">{t('overrideReadOnly')}</span>
        </>
      ) : null}
      {formatTrDecimal(variant.dimensionalWeight)}
    </span>
  );
}
