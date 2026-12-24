'use client';

import Decimal from 'decimal.js';
import { useTranslations } from 'next-intl';
import * as React from 'react';

import { MoneyInput } from '@/components/patterns/money-input';
import { TodayImpactNote } from '@/components/patterns/today-impact-note';
import { Button } from '@/components/ui/button';

import {
  quickAmountRefusalMessage,
  readAmountDraft,
  sameAmount,
  type AmountRefusal,
} from '../lib/quick-amount-draft';
import type { CostProfile } from '../types/cost-profile.types';

import { CostProfileTypeIconSquare } from './cost-profile-glyphs';

export interface CostProfileAmountEditorProps {
  orgId: string;
  storeId: string;
  /**
   * The variant a cost popover edits from: its product is never counted as another product.
   * Omitted when the edit starts from the profile itself (the profiles panel), where every
   * linked product counts.
   */
  originVariantId?: string;
  profile: CostProfile;
  /** True while the save is checked, asks or is sent. */
  isPending: boolean;
  /** Called with a valid two-decimal amount that differs from the saved one. */
  onSave: (amountGross: string) => void;
  onCancel: () => void;
  /**
   * The save button: a confirm the save opened hands the focus back to it when the seller
   * cancels and the editor is still on screen (the profiles panel; a cost popover closes when
   * its confirm opens).
   */
  submitRef?: React.Ref<HTMLButtonElement>;
}

// Outside the component, so a re-render (a keystroke) never scrolls again; 'nearest' leaves a
// row that is already visible where it is.
export function scrollRowIntoView(row: HTMLLIElement | null): void {
  row?.scrollIntoView({ block: 'nearest' });
}

/**
 * A profile's row in edit mode (a cost popover's attached row, a row of the profiles panel):
 * the amount (VAT included), the note on how many of today's orders the save recalculates,
 * Save and Cancel. Stacked as a column so it fits a 375 px panel. The amount is read from the
 * field's own text (`readAmountDraft`), so a dot followed by one or two digits is the
 * decimal ("12.50" is saved as 12.50, never as 1250) while "1.250" stays a
 * thousands group; an empty or refused amount shows an inline message (a
 * too-large amount has its own), and an unchanged amount leaves edit mode
 * without a request. Blur never commits. Renders an `li`: it takes the row's place in its list.
 */
export function CostProfileAmountEditor({
  orgId,
  storeId,
  originVariantId,
  profile,
  isPending,
  onSave,
  onCancel,
  submitRef,
}: CostProfileAmountEditorProps): React.ReactElement {
  const t = useTranslations('products.costCell.popover');
  const tErrors = useTranslations('costs.quickCost.errors');
  const inputId = React.useId();
  const errorId = React.useId();
  const inputRef = React.useRef<HTMLInputElement | null>(null);
  const [amountRefusal, setAmountRefusal] = React.useState<AmountRefusal | null>(null);

  function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (isPending) return;
    // Read from the text: the field reports only keystrokes, so an Enter without
    // typing reads the seeded amount, a dot before one or two digits is the decimal,
    // and a sign or a misplaced dot is refused.
    const draft = readAmountDraft(inputRef.current?.value ?? '');
    setAmountRefusal(draft.ok ? null : draft.reason);
    if (!draft.ok) return;
    if (sameAmount(draft.amountGross, profile.amountGross)) {
      onCancel();
      return;
    }
    onSave(draft.amountGross);
  }

  return (
    // The focused field alone would leave Save below the edge of a scrolling list. The margin
    // keeps room for the note, which arrives after the scroll and pushes the buttons down.
    <li ref={scrollRowIntoView} className="scroll-mb-2xl px-2 py-1.5">
      <form onSubmit={handleSubmit} noValidate className="gap-xs flex min-w-0 flex-col">
        <div className="gap-sm flex min-w-0 items-center">
          <CostProfileTypeIconSquare type={profile.type} />
          <span className="text-foreground min-w-0 flex-1 truncate text-sm">{profile.name}</span>
        </div>
        <label htmlFor={inputId} className="text-muted-foreground text-xs">
          {t('amountInputLabel')}
        </label>
        <MoneyInput
          ref={inputRef}
          id={inputId}
          defaultValue={new Decimal(profile.amountGross)}
          fixedFraction
          onChange={() => setAmountRefusal(null)}
          autoFocus
          // The seed is selected, so typing replaces it instead of appending to it.
          onFocus={(event) => event.currentTarget.select()}
          autoComplete="off"
          invalid={amountRefusal !== null}
          aria-describedby={amountRefusal !== null ? errorId : undefined}
        />
        {amountRefusal !== null ? (
          <p id={errorId} role="alert" className="text-destructive text-xs">
            {quickAmountRefusalMessage(amountRefusal, t, tErrors)}
          </p>
        ) : null}
        <TodayImpactNote
          orgId={orgId}
          storeId={storeId}
          change={{
            kind: 'COST_PROFILE_EDIT',
            profileId: profile.id,
            ...(originVariantId !== undefined ? { originVariantId } : {}),
          }}
        />
        <div className="gap-xs flex flex-wrap items-center justify-end">
          <Button type="button" variant="ghost" size="sm" onClick={onCancel}>
            {t('cancelEdit')}
          </Button>
          <Button ref={submitRef} type="submit" size="sm" disabled={isPending}>
            {t('saveAmount')}
          </Button>
        </div>
      </form>
    </li>
  );
}
