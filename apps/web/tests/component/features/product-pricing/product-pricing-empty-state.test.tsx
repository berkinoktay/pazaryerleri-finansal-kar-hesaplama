import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n/navigation', () => ({
  Link: ({
    href,
    children,
    ...rest
  }: {
    href: string;
    children: React.ReactNode;
    [k: string]: unknown;
  }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { ProductPricingEmptyState } from '@/features/product-pricing/components/product-pricing-empty-state';

import en from '../../../../messages/en.json';
import trMessages from '../../../../messages/tr.json';
import { render, screen } from '../../../helpers/render';

const EMPTY_TR = trMessages.features.productPricing.empty;
const NO_MATCHES_EN = en.features.productPricing.empty.noMatches.description;

function sentences(text: string): string[] {
  return text.trim().split(/\.\s+/);
}

describe('ProductPricingEmptyState', () => {
  it('the no-matches state says that products missing a cost or desi are not listed', () => {
    render(<ProductPricingEmptyState variant="no-matches" onClearFilters={vi.fn()} />);

    expect(screen.getByText(EMPTY_TR.noMatches.description)).toBeInTheDocument();
    expect(NO_MATCHES_EN).toMatch(/missing a cost or desi are not listed here/i);
    // The explanation is the middle of three sentences in both languages.
    expect(sentences(NO_MATCHES_EN)).toHaveLength(3);
    const trSentences = sentences(EMPTY_TR.noMatches.description);
    expect(trSentences).toHaveLength(3);
    expect(trSentences[1]).toMatch(/desi/i);
  });

  it('the reset button clears the filters', async () => {
    const onClearFilters = vi.fn();
    const { user } = render(
      <ProductPricingEmptyState variant="no-matches" onClearFilters={onClearFilters} />,
    );

    await user.click(screen.getByRole('button', { name: EMPTY_TR.noMatches.action }));

    expect(onClearFilters).toHaveBeenCalledTimes(1);
  });

  it('shows no reset button without a clear handler', () => {
    render(<ProductPricingEmptyState variant="no-matches" />);

    expect(screen.getByText(EMPTY_TR.noMatches.description)).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('the no-products state keeps its own copy', () => {
    render(<ProductPricingEmptyState variant="no-products" />);

    expect(screen.getByText(EMPTY_TR.noProducts.title)).toBeInTheDocument();
    expect(screen.getByText(EMPTY_TR.noProducts.description)).toBeInTheDocument();
    expect(screen.queryByText(EMPTY_TR.noMatches.description)).not.toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
