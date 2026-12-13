import { createTranslator } from 'next-intl';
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
// The no-store variant reads `useCan`, so its renders mount `TestScope` (the real
// `CurrentScopeProvider`), which imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

import { CommissionRatesEmptyState } from '@/features/commission-rates/components/commission-rates-empty-state';

import trMessages from '../../../../messages/tr.json';
import { TestScope } from '../../../helpers/current-scope';
import { render, screen } from '../../../helpers/render';

// Copy for the no-store cases comes from the catalog so those cases stay ASCII.
const tEmpty = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'features.commissionRates.empty',
});
const tNoAccess = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'dashboard.noStoreAccess',
});

describe('CommissionRatesEmptyState', () => {
  it('renders the no-store variant with a CTA link to /settings/stores for a role that can connect', () => {
    render(
      <TestScope role="OWNER">
        <CommissionRatesEmptyState variant="no-store" />
      </TestScope>,
    );
    expect(screen.getByText(tEmpty('noStore.title'))).toBeInTheDocument();
    expect(screen.getByRole('link', { name: tEmpty('noStore.cta') })).toHaveAttribute(
      'href',
      expect.stringContaining('/settings/stores'),
    );
  });

  it('renders the no-store variant without a link for a role that cannot connect', () => {
    render(
      <TestScope role="VIEWER">
        <CommissionRatesEmptyState variant="no-store" />
      </TestScope>,
    );
    expect(screen.getByText(tNoAccess('title'))).toBeInTheDocument();
    expect(screen.queryByText(tEmpty('noStore.title'))).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('renders the no-rates variant without an action', () => {
    render(<CommissionRatesEmptyState variant="no-rates" />);
    expect(screen.getByText('Komisyon tarifesi henüz yüklenmedi')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('renders the no-matches variant with a Filtreyi temizle action', async () => {
    const onClear = vi.fn();
    const { user } = render(
      <CommissionRatesEmptyState variant="no-matches" onClearFilters={onClear} />,
    );
    expect(screen.getByText('Filtreyle eşleşen oran bulunamadı')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Filtreyi temizle' }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });
});
