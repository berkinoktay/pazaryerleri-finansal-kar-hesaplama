'use client';

import * as React from 'react';

import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export interface CostLinkQuantityFieldProps {
  label: string;
  hint: string;
  /** The message under the field; null while there is nothing to refuse. */
  error: string | null;
  /** The raw text, as typed. */
  value: string;
  onChange: (text: string) => void;
  autoFocus?: boolean;
}

/**
 * The field for how many units of a purchase cost profile a product contains. It only shows and
 * reports the raw text: the owner reads it with `parseLinkQuantity`, and one whose quantity is
 * optional tells an empty text from a refused one.
 *
 * A text input, never `type="number"`: a number input reports `''` for a text it cannot parse
 * ("10e", "1.000"), so a refused entry would look like an empty field and be saved as 1, and the
 * mouse wheel would step its value inside a scrolling panel. The text is never cut or reformatted
 * for the same reason.
 */
export function CostLinkQuantityField({
  label,
  hint,
  error,
  value,
  onChange,
  autoFocus = false,
}: CostLinkQuantityFieldProps): React.ReactElement {
  const inputId = React.useId();
  const hintId = React.useId();
  const errorId = React.useId();

  return (
    <div className="gap-xs flex min-w-0 flex-col">
      <Label htmlFor={inputId} className="text-muted-foreground text-xs">
        {label}
      </Label>
      <Input
        id={inputId}
        type="text"
        inputMode="numeric"
        autoComplete="off"
        autoFocus={autoFocus}
        value={value}
        onChange={(event) => onChange(event.target.value)}
        // The current text is selected, so typing replaces it instead of appending to it.
        onFocus={(event) => event.currentTarget.select()}
        invalid={error !== null}
        aria-describedby={error !== null ? `${errorId} ${hintId}` : hintId}
        className="pointer-coarse:h-11"
      />
      {error !== null ? (
        <p id={errorId} role="alert" className="text-destructive text-xs">
          {error}
        </p>
      ) : null}
      <p id={hintId} className="text-muted-foreground text-xs">
        {hint}
      </p>
    </div>
  );
}
