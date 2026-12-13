import type * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

// The no-store variant links to the store settings through the locale-aware
// Link, which needs the Next router; a plain anchor stands in for it here.
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import { ProductsEmptyState } from '@/features/products/components/products-empty-state';

import trMessages from '../../../../messages/tr.json';
import { render, screen } from '../../../helpers/render';

// Turkish copy comes from the catalog so this file stays ASCII.
const empty = trMessages.products.empty;

describe('ProductsEmptyState', () => {
  it.each([
    ['missing-cost-none', empty.missingCostNone],
    ['missing-desi-none', empty.missingDesiNone],
  ] as const)('renders the all-clear copy for %s', (variant, title) => {
    render(<ProductsEmptyState variant={variant} />);
    expect(screen.getByText(title)).toBeInTheDocument();
  });

  it('the no-products state asks a reader who can sync to run the first sync', () => {
    render(<ProductsEmptyState variant="no-products" />);

    expect(screen.getByText(empty.noProducts.title)).toBeInTheDocument();
    expect(screen.getByText(empty.noProducts.description)).toBeInTheDocument();
    expect(screen.queryByText(empty.noProducts.descriptionReadOnly)).toBeNull();
  });

  it('the no-products state tells a reader who cannot sync that products appear after a sync', () => {
    render(<ProductsEmptyState variant="no-products" canSync={false} />);

    expect(screen.getByText(empty.noProducts.title)).toBeInTheDocument();
    expect(screen.getByText(empty.noProducts.descriptionReadOnly)).toBeInTheDocument();
    expect(screen.queryByText(empty.noProducts.description)).toBeNull();
  });
});
