'use client';

import { MAX_COST_LINK_QUANTITY } from '@pazarsync/utils';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { Button } from '@/components/ui/button';

import { parseLinkQuantity } from '../lib/link-quantity';
import type { VariantCostProfile } from '../types/cost-profile.types';

import { CostLinkQuantityField } from './cost-link-quantity-field';
import { scrollRowIntoView } from './cost-profile-amount-editor';
import { CostProfileTypeIconSquare } from './cost-profile-glyphs';

export interface CostLinkQuantityEditorProps {
  /** The linked row: the profile and the quantity of its link to this product. */
  profile: VariantCostProfile;
  /** True while the save, or another write of the panel, runs. */
  isPending: boolean;
  /** Called with a valid quantity that differs from the one shown at first and the current one. */
  onSave: (quantity: number) => void;
  onCancel: () => void;
}

/**
 * An attached purchase row while its quantity is edited: how many units of the profile this
 * product contains, a hint on what the save changes, Save and Cancel. Enter saves; blur never
 * commits. A text that is not a whole number in range shows an inline message and sends nothing,
 * and an unchanged quantity leaves edit mode without a request, also when a newer one arrived
 * while the editor was open. Renders an `li`: it takes the row's place in its list.
 */
export function CostLinkQuantityEditor({
  profile,
  isPending,
  onSave,
  onCancel,
}: CostLinkQuantityEditorProps): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  // Seeded once: a save that fails keeps what was typed.
  const [seedQuantity] = React.useState(profile.linkQuantity);
  const [text, setText] = React.useState(() => String(seedQuantity));
  const [refused, setRefused] = React.useState(false);

  function handleSubmit(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (isPending) return;
    const quantity = parseLinkQuantity(text);
    setRefused(quantity === null);
    if (quantity === null) return;
    // The row may have changed since the field was filled (another session, a refetch): a field
    // left as it was filled is no edit, and sending it would undo that change.
    if (quantity === seedQuantity || quantity === profile.linkQuantity) {
      onCancel();
      return;
    }
    onSave(quantity);
  }

  return (
    <li ref={scrollRowIntoView} className="px-2 py-1.5">
      <form onSubmit={handleSubmit} noValidate className="gap-xs flex min-w-0 flex-col">
        <div className="gap-sm flex min-w-0 items-center">
          <CostProfileTypeIconSquare type={profile.type} />
          <span className="text-foreground min-w-0 flex-1 truncate text-sm">{profile.name}</span>
        </div>
        <CostLinkQuantityField
          label={t('quantity.label')}
          hint={t('quantity.hint')}
          error={refused ? t('quantity.invalid', { max: MAX_COST_LINK_QUANTITY }) : null}
          value={text}
          onChange={(next) => {
            setText(next);
            setRefused(false);
          }}
          autoFocus
        />
        <div className="gap-xs flex flex-wrap items-center justify-end">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {t('cancelEdit')}
          </Button>
          <Button type="submit" size="sm" disabled={isPending}>
            {t('saveAmount')}
          </Button>
        </div>
      </form>
    </li>
  );
}
