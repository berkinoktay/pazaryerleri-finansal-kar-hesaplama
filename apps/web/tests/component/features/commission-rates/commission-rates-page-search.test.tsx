import { createTranslator } from 'next-intl';
import type { OnUrlUpdateFunction } from 'nuqs/adapters/testing';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

// The empty state renders next-intl's <Link>, which pulls in `next/navigation`; stubbed the
// same way as cost-profiles-panel.test.tsx.
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  usePathname: () => '/',
}));

vi.mock('@/i18n/navigation', () => ({
  Link: ({ href, children, ...props }: { href: unknown; children: React.ReactNode }) => (
    <a href={typeof href === 'string' ? href : '#'} {...props}>
      {children}
    </a>
  ),
}));

import { CommissionRatesPageClient } from '@/features/commission-rates/components/commission-rates-page-client';

import trMessages from '../../../../messages/tr.json';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { NuqsTestHarness } from '../../../helpers/nuqs';
import { render, screen, waitFor } from '../../../helpers/render';

// Expected copy comes from the catalog so this test stays ASCII.
const tToolbar = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'features.commissionRates.toolbar',
});

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const LIST_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/commission-rates`;

// Longer than the page's 250ms search debounce.
const PAST_DEBOUNCE_MS = 400;

const ROW = {
  id: 'r-1',
  ruleKind: 'CATEGORY',
  platform: 'TRENDYOL',
  categoryId: '411',
  brandId: null,
  categoryName: 'Casual shoes',
  parentCategoryName: 'Shoes',
  brandName: null,
  baseRate: '5.00',
  paymentTermDays: 14,
  segmentOverrides: {},
  productCount: 0,
  fetchedAt: '2026-05-12T08:23:01.000Z',
};

function waitPastDebounce(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, PAST_DEBOUNCE_MS));
}

describe('CommissionRatesPageClient search', () => {
  it('shows the URL search in the box after a Back navigation', async () => {
    server.use(
      http.get(LIST_URL, () =>
        HttpResponse.json({
          data: [ROW],
          pagination: { page: 1, perPage: 50, total: 1, totalPages: 1 },
        }),
      ),
    );
    const searchWrites: (string | null)[] = [];
    const onUrlUpdate: OnUrlUpdateFunction = ({ searchParams }) => {
      searchWrites.push(searchParams.get('q'));
    };
    const tree = (searchParams: string): React.ReactElement => (
      <NuqsTestHarness initialSearchParams={searchParams} onUrlUpdate={onUrlUpdate}>
        <CommissionRatesPageClient
          orgId={ORG_ID}
          storeId={STORE_ID}
          pageTitle="Commission rates"
          pageIntent="Rates per category"
        />
      </NuqsTestHarness>
    );
    const { rerender } = render(tree('?q=casual'));
    await screen.findByText(ROW.categoryName);
    const searchBox = screen.getByRole('textbox', { name: tToolbar('searchPlaceholder') });
    expect(searchBox).toHaveValue('casual');

    // Back: the URL drops the search without the page writing it.
    rerender(tree(''));

    await waitFor(() => expect(searchBox).toHaveValue(''));
    await waitPastDebounce();
    expect(searchBox).toHaveValue('');
    expect(searchWrites).not.toContain('casual');
  });
});
