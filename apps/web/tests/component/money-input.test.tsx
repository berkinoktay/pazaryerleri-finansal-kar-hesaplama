import Decimal from 'decimal.js';
import { type ReactElement, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { MoneyInput, formatTrMoney, parseTrMoney } from '@/components/patterns/money-input';

import { render, screen } from '../helpers/render';

describe('parseTrMoney (helper)', () => {
  it.each([
    ['1234,50', '1234.5'],
    ['1.234,50', '1234.5'],
    ['1234', '1234'],
    ['-12,5', '-12.5'],
  ])('parses %s to %s', (input, expected) => {
    expect(parseTrMoney(input)?.toString()).toBe(expected);
  });

  it.each(['', '   ', '-', ',', '-,', 'abc'])('returns null for unparseable input %s', (input) => {
    expect(parseTrMoney(input)).toBeNull();
  });
});

describe('formatTrMoney (helper)', () => {
  it('formats a Decimal with the requested scale and tr-TR decimal separator', () => {
    expect(formatTrMoney(new Decimal('1234.5'), 2)).toBe('1234,5');
    expect(formatTrMoney(new Decimal('1234'), 0)).toBe('1234');
  });
});

describe('<MoneyInput>', () => {
  it('renders the ₺ symbol as a leading slot by default', () => {
    render(<MoneyInput defaultValue={new Decimal('100')} />);
    expect(screen.getByText('₺')).toBeInTheDocument();
  });

  it('honours a custom symbol', () => {
    render(<MoneyInput defaultValue={new Decimal('100')} symbol="$" />);
    expect(screen.getByText('$')).toBeInTheDocument();
  });

  it('renders the formatted display string for a Decimal default value', () => {
    const { container } = render(<MoneyInput defaultValue={new Decimal('1234.50')} />);
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('1234,5');
  });

  it('renders an empty string when defaultValue is null', () => {
    const { container } = render(<MoneyInput defaultValue={null} />);
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input.value).toBe('');
  });

  it('emits a parsed Decimal via onChange when the user types tr-TR input', async () => {
    const onChange = vi.fn();
    const { user, container } = render(<MoneyInput onChange={onChange} />);
    const input = container.querySelector('input') as HTMLInputElement;
    await user.type(input, '12,5');
    // Multiple onChange firings during type — assert the last one carries 12.5.
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1]?.[0] as Decimal | null;
    expect(lastCall?.toString()).toBe('12.5');
  });

  it('strips non-numeric characters as the user types', async () => {
    const { user, container } = render(<MoneyInput />);
    const input = container.querySelector('input') as HTMLInputElement;
    await user.type(input, '12a3b,5x');
    // Letters never land in a money field — only digits + the tr-TR separator.
    expect(input.value).toBe('123,5');
  });

  it('emits null via onChange when the input becomes empty / unparseable', async () => {
    const onChange = vi.fn();
    const { user, container } = render(
      <MoneyInput defaultValue={new Decimal('5')} onChange={onChange} />,
    );
    const input = container.querySelector('input') as HTMLInputElement;
    await user.clear(input);
    expect(onChange).toHaveBeenLastCalledWith(null, '');
  });

  it('passes the field text after each keystroke with the parsed value', async () => {
    const onChange = vi.fn<(next: Decimal | null, text: string) => void>();
    const { user } = render(<MoneyInput onChange={onChange} />);

    // The text is what the field shows; the value reads the dot before two digits as the decimal.
    await user.type(screen.getByRole('textbox'), '12.50');

    expect(onChange.mock.lastCall?.[1]).toBe('12.50');
    expect(onChange.mock.lastCall?.[0]?.toString()).toBe('12.5');
  });

  it('passes the field text without the stripped characters', async () => {
    const onChange = vi.fn<(next: Decimal | null, text: string) => void>();
    const { user } = render(<MoneyInput onChange={onChange} />);

    await user.type(screen.getByRole('textbox'), '12a');

    expect(onChange.mock.lastCall?.[1]).toBe('12');
  });

  it('emits nothing new for a keystroke refused by max', async () => {
    const onChange = vi.fn<(next: Decimal | null, text: string) => void>();
    const { user } = render(<MoneyInput max={new Decimal('999.99')} onChange={onChange} />);
    const input = screen.getByRole('textbox');

    await user.type(input, '999');
    const callsBefore = onChange.mock.calls.length;
    await user.type(input, '9');

    expect(onChange).toHaveBeenCalledTimes(callsBefore);
    expect(onChange.mock.lastCall?.[0]?.toString()).toBe('999');
    expect(onChange.mock.lastCall?.[1]).toBe('999');
  });

  it('flips negative input to positive on emit when nonNegative is true', async () => {
    const onChange = vi.fn();
    const { user, container } = render(<MoneyInput nonNegative onChange={onChange} />);
    const input = container.querySelector('input') as HTMLInputElement;
    await user.type(input, '-12,5');
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1]?.[0] as Decimal | null;
    expect(lastCall?.isNegative()).toBe(false);
    expect(lastCall?.toString()).toBe('12.5');
  });

  it('uses inputMode=decimal for mobile-friendly numeric keypad', () => {
    const { container } = render(<MoneyInput />);
    const input = container.querySelector('input') as HTMLInputElement;
    expect(input.getAttribute('inputmode')).toBe('decimal');
  });

  it('rejects keystrokes that would push the value above max (buffer + emit stay put)', async () => {
    const onChange = vi.fn();
    const { user, container } = render(
      <MoneyInput max={new Decimal('999.99')} onChange={onChange} />,
    );
    const input = container.querySelector('input') as HTMLInputElement;
    await user.type(input, '99999');
    // The 4th digit would make 9999 > 999.99 — refused; display holds at "999".
    expect(input.value).toBe('999');
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1]?.[0] as Decimal | null;
    expect(lastCall?.toString()).toBe('999');
  });

  it('still allows decimals under max after the integer part hits the ceiling', async () => {
    const onChange = vi.fn();
    const { user, container } = render(
      <MoneyInput max={new Decimal('999.99')} onChange={onChange} />,
    );
    const input = container.querySelector('input') as HTMLInputElement;
    await user.type(input, '999,5');
    expect(input.value).toBe('999,5');
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1]?.[0] as Decimal | null;
    expect(lastCall?.toString()).toBe('999.5');
  });

  it('accepts "999.5" under a max of 999.99', async () => {
    const onChange = vi.fn<(next: Decimal | null, text: string) => void>();
    const { user } = render(<MoneyInput max={new Decimal('999.99')} onChange={onChange} />);
    const input = screen.getByRole('textbox');

    await user.type(input, '999.5');

    expect(input).toHaveValue('999.5');
    expect(onChange.mock.lastCall?.[0]?.toString()).toBe('999.5');
  });

  it('a controlled input keeps the typed "12.5" instead of rewriting it', async () => {
    const onValue = vi.fn<(next: Decimal | null) => void>();
    function ControlledField(): ReactElement {
      const [value, setValue] = useState<Decimal | null>(null);
      return (
        <MoneyInput
          value={value}
          onChange={(next) => {
            onValue(next);
            setValue(next);
          }}
        />
      );
    }
    const { user } = render(<ControlledField />);
    const input = screen.getByRole('textbox');

    await user.type(input, '12.5');

    expect(input).toHaveValue('12.5');
    expect(onValue.mock.lastCall?.[0]?.toString()).toBe('12.5');
  });

  it('reads a malformed grouping "0.125" as no amount, never as 125', async () => {
    const onValue = vi.fn<(next: Decimal | null) => void>();
    function ControlledField(): ReactElement {
      const [value, setValue] = useState<Decimal | null>(null);
      return (
        <MoneyInput
          value={value}
          onChange={(next) => {
            onValue(next);
            setValue(next);
          }}
        />
      );
    }
    const { user } = render(<ControlledField />);
    const input = screen.getByRole('textbox');

    await user.type(input, '0.125');

    expect(input).toHaveValue('0.125');
    expect(onValue.mock.lastCall?.[0]).toBeNull();
    const emitted = onValue.mock.calls.map(([next]) => next?.toString() ?? null);
    expect(emitted).not.toContain('125');
  });
});

describe('<MoneyInput fixedFraction>', () => {
  it('seeds a whole amount with two decimals', () => {
    render(<MoneyInput defaultValue={new Decimal('90')} fixedFraction />);

    expect(screen.getByRole('textbox')).toHaveValue('90,00');
  });

  it('drops the trailing zeros of the seed without the prop', () => {
    render(<MoneyInput defaultValue={new Decimal('90')} />);

    expect(screen.getByRole('textbox')).toHaveValue('90');
  });

  it('never reformats typed text, also when the parent holds the typed value', async () => {
    function ControlledField(): ReactElement {
      const [value, setValue] = useState<Decimal | null>(new Decimal('90'));
      return <MoneyInput value={value} onChange={(next) => setValue(next)} fixedFraction />;
    }
    const { user } = render(<ControlledField />);
    const input = screen.getByRole('textbox');
    expect(input).toHaveValue('90,00');

    await user.clear(input);
    await user.type(input, '12,5');

    expect(input).toHaveValue('12,5');
  });

  it('shows a new controlled value with two decimals', () => {
    const { rerender } = render(<MoneyInput value={new Decimal('90')} fixedFraction />);
    expect(screen.getByRole('textbox')).toHaveValue('90,00');

    rerender(<MoneyInput value={new Decimal('12.5')} fixedFraction />);

    expect(screen.getByRole('textbox')).toHaveValue('12,50');
  });
});
