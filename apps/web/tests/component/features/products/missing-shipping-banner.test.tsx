import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

// The banner links to the shipping settings through the locale-aware Link,
// which needs the Next.js router; a plain anchor is enough here.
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
// ProductsMissingShippingBanner reads `useCan`, so its renders mount `TestScope` (the real
// `CurrentScopeProvider`), which imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

import {
  MissingShippingBanner,
  ProductsMissingShippingBanner,
} from '@/features/products/components/missing-shipping-banner';
import { aggregateMissingShipping } from '@/features/products/lib/aggregate-missing-shipping';

import trMessages from '../../../../messages/tr.json';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import {
  makeProductWithVariants,
  makeVariantSummary as makeVariant,
} from '../../../helpers/product-fixtures';
import { render, screen } from '../../../helpers/render';

const banner = trMessages.shipping.products.banner;

function withCount(template: string, count: number): string {
  return template.replace('{count}', String(count));
}

describe('MissingShippingBanner', () => {
  it('renders nothing when the page has nothing to report', () => {
    const { container } = render(
      <MissingShippingBanner
        canOpenShippingSettings
        counts={{ total: 0, noDesi: 0, noCarrier: 0, ownTariffMissing: 0, overflow: 0 }}
      />,
    );
    expect(container.firstChild).toBeNull();
  });

  it('names the missing store shipping setup and links to the shipping settings', () => {
    render(
      <MissingShippingBanner
        canOpenShippingSettings
        counts={{ total: 28, noDesi: 0, noCarrier: 28, ownTariffMissing: 0, overflow: 0 }}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(banner.storeSetup.title);
    expect(alert).toHaveTextContent(banner.storeSetup.description);
    // A store-level setting affects every variant of the store, so the banner
    // does not present the page's count as if it were the whole store.
    expect(alert).not.toHaveTextContent('28');
    expect(screen.getByRole('link', { name: banner.storeSetup.cta })).toHaveAttribute(
      'href',
      expect.stringContaining('/settings/stores/shipping'),
    );
  });

  it('counts per-variant desi problems on this page and offers no action', () => {
    render(
      <MissingShippingBanner
        canOpenShippingSettings
        counts={{ total: 15, noDesi: 12, noCarrier: 0, ownTariffMissing: 0, overflow: 3 }}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(withCount(banner.title, 15));
    expect(alert).toHaveTextContent(withCount(banner.reasonNoDesi, 12));
    expect(alert).toHaveTextContent(withCount(banner.reasonOverflow, 3));
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
    expect(screen.queryByRole('link')).not.toBeInTheDocument();
  });

  it('lists only the reasons that actually occur (zero counts are noise)', () => {
    render(
      <MissingShippingBanner
        canOpenShippingSettings
        counts={{ total: 1, noDesi: 1, noCarrier: 0, ownTariffMissing: 0, overflow: 0 }}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(withCount(banner.reasonNoDesi, 1));
    expect(alert).not.toHaveTextContent(withCount(banner.reasonOverflow, 0));
    expect(alert).not.toHaveTextContent(withCount(banner.reasonOwnTariffMissing, 0));
  });

  it('a partly filled own tariff: counts the variant missing a price and links to the tariff, with no store setup banner', () => {
    // One variant's desi tier has no row in the store's own tariff; the others are priced.
    const counts = aggregateMissingShipping([
      makeProductWithVariants({
        variants: [
          makeVariant({ shippingEstimateStatus: 'OK' }),
          makeVariant({ shippingEstimateStatus: 'OWN_CONTRACT_EMPTY' }),
        ],
      }),
      makeProductWithVariants({ variants: [makeVariant({ shippingEstimateStatus: 'OK' })] }),
    ]);

    render(<MissingShippingBanner counts={counts} canOpenShippingSettings />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(withCount(banner.title, 1));
    expect(alert).toHaveTextContent(withCount(banner.reasonOwnTariffMissing, 1));
    expect(alert).not.toHaveTextContent(banner.storeSetup.title);
    expect(alert).not.toHaveTextContent(banner.storeSetup.description);
    expect(screen.getByRole('link', { name: banner.ownTariffCta })).toHaveAttribute(
      'href',
      expect.stringContaining('/settings/stores/shipping'),
    );
    expect(screen.queryByRole('link', { name: banner.storeSetup.cta })).not.toBeInTheDocument();
  });

  it('counts all three per-variant reasons in the title', () => {
    render(
      <MissingShippingBanner
        canOpenShippingSettings
        counts={{ total: 6, noDesi: 1, noCarrier: 0, ownTariffMissing: 3, overflow: 2 }}
      />,
    );
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(withCount(banner.title, 6));
    expect(alert).toHaveTextContent(withCount(banner.reasonNoDesi, 1));
    expect(alert).toHaveTextContent(withCount(banner.reasonOverflow, 2));
    expect(alert).toHaveTextContent(withCount(banner.reasonOwnTariffMissing, 3));
  });

  it('still shows the store setup banner for a NO_CARRIER variant, without the own tariff link', () => {
    const counts = aggregateMissingShipping([
      makeProductWithVariants({
        variants: [
          makeVariant({ shippingEstimateStatus: 'NO_CARRIER' }),
          makeVariant({ shippingEstimateStatus: 'NO_CARRIER' }),
        ],
      }),
    ]);

    render(<MissingShippingBanner counts={counts} canOpenShippingSettings />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(banner.storeSetup.title);
    expect(alert).toHaveTextContent(banner.storeSetup.description);
    expect(screen.getByRole('link', { name: banner.storeSetup.cta })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: banner.ownTariffCta })).not.toBeInTheDocument();
  });

  // Only a role with STORES_CONFIGURE can change the shipping settings, so any other role
  // keeps the explanation without a link to them.
  it.each([
    {
      reason: 'noCarrier',
      counts: { total: 2, noDesi: 0, noCarrier: 2, ownTariffMissing: 0, overflow: 0 },
      title: banner.storeSetup.title,
      description: banner.storeSetup.description,
    },
    {
      reason: 'ownTariffMissing',
      counts: { total: 2, noDesi: 0, noCarrier: 0, ownTariffMissing: 2, overflow: 0 },
      title: withCount(banner.title, 2),
      description: withCount(banner.reasonOwnTariffMissing, 2),
    },
  ])(
    'without canOpenShippingSettings a $reason banner keeps its text, says who can fix it and has no link',
    ({ counts, title, description }) => {
      render(<MissingShippingBanner counts={counts} canOpenShippingSettings={false} />);

      const alert = screen.getByRole('alert');
      expect(alert).toHaveTextContent(title);
      expect(alert).toHaveTextContent(description);
      expect(alert).toHaveTextContent(banner.settingsAdminOnly);
      expect(screen.queryByRole('link')).toBeNull();
    },
  );

  it('a role that cannot open the settings gets no admin line for a missing desi alone', () => {
    render(
      <MissingShippingBanner
        counts={{ total: 2, noDesi: 2, noCarrier: 0, ownTariffMissing: 0, overflow: 0 }}
        canOpenShippingSettings={false}
      />,
    );

    expect(screen.getByRole('alert')).not.toHaveTextContent(banner.settingsAdminOnly);
  });

  it('a role that can open the settings gets the link and no admin line', () => {
    render(
      <MissingShippingBanner
        counts={{ total: 2, noDesi: 0, noCarrier: 2, ownTariffMissing: 0, overflow: 0 }}
        canOpenShippingSettings
      />,
    );

    expect(screen.getByRole('alert')).not.toHaveTextContent(banner.settingsAdminOnly);
  });
});

describe('ProductsMissingShippingBanner', () => {
  const NO_CARRIER_COUNTS = { total: 2, noDesi: 0, noCarrier: 2, ownTariffMissing: 0, overflow: 0 };

  // The link follows STORES_CONFIGURE (ADMIN and OWNER), not DATA_WRITE: a MEMBER can
  // write costs and desi but not the shipping settings the link leads to.
  it.each<{ role: NonNullable<TestScopeProps['role']>; hasLink: boolean }>([
    { role: 'VIEWER', hasLink: false },
    { role: 'MEMBER', hasLink: false },
    { role: 'ADMIN', hasLink: true },
    { role: 'OWNER', hasLink: true },
  ])('a $role gets the shipping settings link: $hasLink', ({ role, hasLink }) => {
    render(
      <TestScope role={role}>
        <ProductsMissingShippingBanner counts={NO_CARRIER_COUNTS} />
      </TestScope>,
    );

    expect(screen.getByRole('alert')).toHaveTextContent(banner.storeSetup.title);
    expect(screen.queryAllByRole('link', { name: banner.storeSetup.cta })).toHaveLength(
      hasLink ? 1 : 0,
    );
  });
});
