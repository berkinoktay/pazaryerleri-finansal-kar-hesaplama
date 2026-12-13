'use client';

import Decimal from 'decimal.js';
import * as React from 'react';

import { Input, type InputProps } from '@/components/ui/input';
import {
  formatTrDecimal,
  formatTrDecimalFixed,
  hasWellFormedGrouping,
  parseTrDecimal,
  rewriteDotDecimal,
} from '@/lib/parse-tr-decimal';
import { cn } from '@/lib/utils';

/**
 * Turkish Lira monetary input. Displays the currency symbol as a
 * leading slot and parses tr-TR numeric strings ("1.234,50") into a
 * `Decimal` for type-safe money math throughout the product. Pairs
 * with the `Currency` display pattern — same value contract, so a
 * value entered here renders identically when read back via
 * `<Currency value={...} />`.
 *
 * The input maintains its own display-string buffer so in-progress
 * typing (e.g. "1," before the user types the decimal) survives parent-
 * driven re-renders. The buffer is overwritten only when the parent's
 * `value` no longer matches what the buffer would parse to — so a
 * programmatic reset works, but a controlled re-render with the same
 * Decimal does not clobber typing.
 *
 * For percentage entry use the future PercentageInput; for raw integer
 * entry without currency formatting use Input `type="number"`.
 *
 * @useWhen accepting a TRY monetary value as form input (use PercentageInput for %, Input type="number" for raw integers, Currency for read-only display)
 */

/** One dot right after the last digit: a separator the user is still typing. */
const TRAILING_TYPED_DOT = /[0-9]\.$/;

const DECIMAL_COMMA = ',';

/**
 * Parse a tr-TR money or percent string into a Decimal: "12.50" -> 12.5,
 * "1.250" -> 1250, "12.345" -> 12345, "1.234,50" -> 1234.5, "1234" -> 1234,
 * "-12,5" -> -12.5, "" or "abc" -> null. A dot followed by one or two digits
 * is the decimal separator (`rewriteDotDecimal`); every other dot must sit in a
 * well-formed thousands grouping (`hasWellFormedGrouping`), so a malformed
 * grouping such as "0.125", "1.2345" or "1,250.50" gives null instead of a
 * guessed amount. One trailing dot after a whole number is a separator still
 * being typed and is left out: "12." reads as 12 on its way to "12.50" or
 * "12.500", the amount so far either way, as "12," does, and "1.250." reads as
 * 1250. After a decimal part it cannot be a separator, so "1.25." and "12,5."
 * give null. The text then goes to the shared `parseTrDecimal`
 * (`@/lib/parse-tr-decimal`) in grouping mode, where '.' is a thousands
 * separator and ',' the decimal separator.
 *
 * Returns `null` for empty / unparseable input so callers can distinguish
 * "user cleared the field" from "user typed 0".
 */
export function parseTrMoney(input: string): Decimal | null {
  // Trimmed first: the dot-decimal pattern is anchored, and PercentageInput passes the raw text.
  const text = input.trim();
  if (TRAILING_TYPED_DOT.test(text)) {
    // The text before the dot must already read as a whole number, with no decimal rewrite.
    const wholeNumber = text.slice(0, -1);
    if (wholeNumber.includes(DECIMAL_COMMA) || !hasWellFormedGrouping(wholeNumber)) return null;
    return parseTrDecimal(wholeNumber, { grouping: true });
  }
  const normalized = rewriteDotDecimal(text);
  if (!hasWellFormedGrouping(normalized)) return null;
  return parseTrDecimal(normalized, { grouping: true });
}

/**
 * Format a Decimal as a tr-TR display string (no thousand separators, no
 * symbol). Thousand separators are left out while editing because they jitter
 * under the caret; read-only Currency display is where grouping belongs.
 * Delegates to the shared `formatTrDecimal`; `scale` is the max fraction digits.
 */
export function formatTrMoney(value: Decimal, scale = 2): string {
  return formatTrDecimal(value, scale);
}

/**
 * Format a Decimal as a tr-TR editing string with exactly `scale` fraction digits, the way the
 * Currency display shows an amount: "90" -> "90,00", "12.5" -> "12,50". No thousand separators.
 * Delegates to the shared `formatTrDecimalFixed`.
 */
export function formatTrMoneyFixed(value: Decimal, scale = 2): string {
  return formatTrDecimalFixed(value, scale);
}

/** The text a seeded or parent-reset value shows: trailing zeros dropped, or kept to `scale`. */
function formatMoneyText(value: Decimal, scale: number, fixedFraction: boolean): string {
  return fixedFraction ? formatTrMoneyFixed(value, scale) : formatTrMoney(value, scale);
}

export interface MoneyInputProps extends Omit<
  InputProps,
  'value' | 'defaultValue' | 'onChange' | 'type' | 'leading' | 'leadingIcon' | 'inputMode' | 'max'
> {
  /** Controlled value. `null` represents an empty field. */
  value?: Decimal | null;
  /** Uncontrolled initial value. */
  defaultValue?: Decimal | null;
  /**
   * Fires on every accepted keystroke with the parsed Decimal (or null when empty/invalid) and
   * the field text after this keystroke (non-numeric characters stripped).
   */
  onChange?: (next: Decimal | null, text: string) => void;
  /** Max decimal places to display (default 2 for currency; 0 for whole TRY). */
  scale?: number;
  /**
   * The seeded or parent-reset text keeps exactly `scale` fraction digits ('90' -> '90,00'), as
   * the Currency display shows it. Typed text is never reformatted. Off by default.
   */
  fixedFraction?: boolean;
  /** When true, negative input is auto-flipped to positive on emit. */
  nonNegative?: boolean;
  /**
   * Numeric ceiling. A keystroke that would push the parsed value above `max`
   * is REJECTED (the field simply stops accepting digits, like `maxLength` but
   * decimal-aware — `maxLength` can't tell `9999999,99` from `9999999999`).
   */
  max?: Decimal;
  /** Override the leading currency symbol. Defaults to ₺. */
  symbol?: string;
}

export const MoneyInput = React.forwardRef<HTMLInputElement, MoneyInputProps>(function MoneyInput(
  {
    value,
    defaultValue,
    onChange,
    scale = 2,
    fixedFraction = false,
    nonNegative = false,
    max,
    symbol = '₺',
    ...inputProps
  },
  ref,
) {
  const [displayString, setDisplayString] = React.useState<string>(() => {
    const initial = defaultValue ?? value ?? null;
    return initial !== null && initial !== undefined
      ? formatMoneyText(initial, scale, fixedFraction)
      : '';
  });

  // Controlled-mode sync: only overwrite the display when the parent's
  // value diverges from what the current buffer would parse to. This
  // preserves in-progress strings like "1," (parses to Decimal(1) which
  // matches a parent value of Decimal(1)) while still honoring real
  // parent-driven resets.
  React.useEffect(() => {
    if (value === undefined) return; // uncontrolled — never sync from prop
    const parsed = parseTrMoney(displayString);
    const matches =
      (value === null && parsed === null) ||
      (value !== null && parsed !== null && parsed.eq(value));
    if (!matches) {
      setDisplayString(value !== null ? formatMoneyText(value, scale, fixedFraction) : '');
    }
  }, [value, scale, fixedFraction, displayString]);

  const handleChange = (event: React.ChangeEvent<HTMLInputElement>): void => {
    // Numeric-only: strip anything that isn't a digit, a tr-TR separator, or a
    // sign, so letters/symbols never land in a money field (keyboard or paste).
    const raw = event.target.value.replace(/[^0-9.,-]/g, '');
    const parsed = parseTrMoney(raw);
    if (parsed === null) {
      setDisplayString(raw);
      onChange?.(null, raw);
      return;
    }
    const next = nonNegative && parsed.isNegative() ? parsed.abs() : parsed;
    // Over the ceiling → refuse the keystroke: buffer and value both stay put.
    if (max !== undefined && next.greaterThan(max)) return;
    setDisplayString(raw);
    onChange?.(next, raw);
  };

  return (
    <Input
      ref={ref}
      {...inputProps}
      value={displayString}
      onChange={handleChange}
      leading={<span className="text-muted-foreground text-sm">{symbol}</span>}
      inputMode="decimal"
      className={cn('tabular-nums', inputProps.className)}
    />
  );
});
