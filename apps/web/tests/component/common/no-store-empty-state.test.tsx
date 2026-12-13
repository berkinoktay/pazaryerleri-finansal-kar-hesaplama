import { createTranslator } from 'next-intl';
import type * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

// The connect link goes through the locale-aware Link, which needs the Next router;
// a plain anchor stands in for it here.
vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
// NoStoreEmptyState reads `useCan`, so its renders mount `TestScope` (the real
// `CurrentScopeProvider`), which imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

import { NoStoreEmptyState } from '@/components/common/no-store-empty-state';

import trMessages from '../../../messages/tr.json';
import { TestScope } from '../../helpers/current-scope';
import { render, screen } from '../../helpers/render';

// Expected copy comes from the catalog so this file stays ASCII.
const tNoAccess = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'dashboard.noStoreAccess',
});

// The caller passes its own translated copy; plain stand-ins are enough to tell it apart.
const FEATURE_TITLE = 'feature no-store title';
const FEATURE_DESCRIPTION = 'feature no-store description';
const CTA_LABEL = 'connect a store';

describe('NoStoreEmptyState', () => {
  it.each(['OWNER', 'ADMIN'] as const)(
    'shows the feature copy and a link to the store settings to a %s',
    (role) => {
      render(
        <TestScope role={role}>
          <NoStoreEmptyState
            title={FEATURE_TITLE}
            description={FEATURE_DESCRIPTION}
            ctaLabel={CTA_LABEL}
          />
        </TestScope>,
      );

      expect(screen.getByRole('heading', { name: FEATURE_TITLE })).toBeInTheDocument();
      expect(screen.getByText(FEATURE_DESCRIPTION)).toBeInTheDocument();
      expect(screen.getByRole('link', { name: CTA_LABEL })).toHaveAttribute(
        'href',
        '/settings/stores',
      );
      expect(screen.queryByText(tNoAccess('title'))).toBeNull();
    },
  );

  it.each(['MEMBER', 'VIEWER'] as const)(
    'shows the no-store-access copy and no link or button to a %s',
    (role) => {
      render(
        <TestScope role={role}>
          <NoStoreEmptyState
            title={FEATURE_TITLE}
            description={FEATURE_DESCRIPTION}
            ctaLabel={CTA_LABEL}
          />
        </TestScope>,
      );

      expect(screen.getByRole('heading', { name: tNoAccess('title') })).toBeInTheDocument();
      expect(screen.getByText(tNoAccess('description'))).toBeInTheDocument();
      expect(screen.queryByText(FEATURE_TITLE)).toBeNull();
      expect(screen.queryByRole('link')).toBeNull();
      expect(screen.queryByRole('button')).toBeNull();
    },
  );

  it('shows no link to a role that can connect when the caller passes no link label', () => {
    render(
      <TestScope role="OWNER">
        <NoStoreEmptyState title={FEATURE_TITLE} description={FEATURE_DESCRIPTION} />
      </TestScope>,
    );

    expect(screen.getByRole('heading', { name: FEATURE_TITLE })).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
  });
});
