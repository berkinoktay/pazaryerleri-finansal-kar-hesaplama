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

import { QuickAccessPanel } from '@/features/dashboard/components/quick-access-panel';

import { render, screen } from '../../../helpers/render';

describe('QuickAccessPanel', () => {
  it('renders three links with the exact targets', () => {
    render(<QuickAccessPanel />);
    const links = screen.getAllByRole('link');
    expect(links).toHaveLength(3);
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      '/orders?status=PENDING',
      '/products?overrideMissing=cost',
      '/returns?status=open',
    ]);
  });

  it('renders no count', () => {
    render(<QuickAccessPanel />);
    for (const link of screen.getAllByRole('link')) {
      expect(link).not.toHaveTextContent(/\d/);
    }
  });
});
