import { describe, expect, it } from 'vitest';

import { formatCurrency } from '@pazarsync/utils';

import { Currency } from '@/components/patterns/currency';

import { render, screen } from '../../helpers/render';

describe('Currency', () => {
  // The browser may break a line after a leading minus: the sign then stands alone above the
  // amount and reads like an em dash.
  it('keeps the sign and the amount on one line', () => {
    render(<Currency value="-133.19" />);

    expect(screen.getByText(formatCurrency('-133.19'))).toHaveClass('whitespace-nowrap');
  });

  it('keeps an animated amount on one line while it still counts', () => {
    // The text runs up to the amount, so the element is found by its id, not by its text.
    render(<Currency value="-133.19" animate data-testid="amount" />);

    expect(screen.getByTestId('amount')).toHaveClass('whitespace-nowrap');
  });
});
