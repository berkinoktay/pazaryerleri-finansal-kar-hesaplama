import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { ProductsBulkCostActionBar } from '@/features/products/components/products-bulk-cost-action-bar';
import type { ProductRow } from '@/features/products/components/products-bulk-cost-action-bar.types';

import trMessages from '../../../../messages/tr.json';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { makeProductWithVariants, makeVariantSummary } from '../../../helpers/product-fixtures';
import { render, screen, waitFor, within } from '../../../helpers/render';

// The sibling products-bulk-cost-action-bar.test.tsx mocks the cost hooks for
// the whole file; these tests need the real hooks so MSW can count requests.

const toastSuccess = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: toastSuccess, error: vi.fn() } }));

// Expected copy comes from the catalog so these tests stay ASCII.
const tBulk = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.bulkCost',
});
const tDetach = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.detachConfirm',
});
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILE_ID = '00000000-0000-0000-0000-0000000000c1';
const VARIANT_IDS = [
  '00000000-0000-0000-0000-0000000000b1',
  '00000000-0000-0000-0000-0000000000b2',
];
const API = 'http://localhost:3001/v1';
const DETACH_URL = `${API}/organizations/${ORG_ID}/cost-profile-attachments/detach`;
const IMPACT_URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

const PROFILE = {
  id: PROFILE_ID,
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Packaging cost',
  type: 'PACKAGING',
  amountGross: '10.00',
  vatRate: 20,
  note: null,
  archivedAt: null,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-05-01T00:00:00Z',
  updatedAt: '2026-05-01T00:00:00Z',
};

// Two selected products, one variant each.
const SELECTED_ROWS: ProductRow[] = VARIANT_IDS.map((variantId, index) => ({
  kind: 'parent',
  product: makeProductWithVariants({
    id: `00000000-0000-0000-0000-0000000000d${index}`,
    variants: [makeVariantSummary({ id: variantId })],
  }),
}));

// Serves the store's profiles and records every detach body.
function serveProfilesCapturingDetaches(): unknown[] {
  const bodies: unknown[] = [];
  server.use(
    http.get(`${API}/organizations/${ORG_ID}/cost-profiles`, () =>
      HttpResponse.json({ data: [PROFILE], meta: { nextCursor: null, hasMore: false } }),
    ),
    http.post(DETACH_URL, async ({ request }) => {
      const body: unknown = await request.json();
      bodies.push(body);
      return HttpResponse.json({ detached: VARIANT_IDS.length });
    }),
  );
  return bodies;
}

// Removing the cost from the selection leaves four of today's orders without one.
function serveBareImpact(): void {
  server.use(
    http.post(IMPACT_URL, () =>
      HttpResponse.json({
        businessDate: '2026-01-01',
        changedOrderCount: 4,
        uncalculableOrderCount: 4,
        linkedProductCount: 0,
        otherProductCount: 0,
        sharedAcrossProducts: false,
        otherProducts: [],
      }),
    ),
  );
}

// Opens the bulk detach picker and picks the profile.
async function pickProfileToDetach(): Promise<{
  user: ReturnType<typeof render>['user'];
  onClearSelection: ReturnType<typeof vi.fn>;
}> {
  const onClearSelection = vi.fn();
  const { user } = render(
    <ProductsBulkCostActionBar
      orgId={ORG_ID}
      storeId={STORE_ID}
      selectedRows={SELECTED_ROWS}
      onClearSelection={onClearSelection}
    />,
  );
  await user.click(screen.getByRole('button', { name: tBulk('detach') }));
  await user.click(
    await screen.findByRole('button', { name: new RegExp(tBulk('detachDialog.placeholder')) }),
  );
  await user.click(await screen.findByText(PROFILE.name));
  return { user, onClearSelection };
}

describe('ProductsBulkCostActionBar bulk detach', () => {
  it("bulk detach asks first when today's orders become not calculable", async () => {
    const bodies = serveProfilesCapturingDetaches();
    serveBareImpact();
    const { user, onClearSelection } = await pickProfileToDetach();

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tDetach('title'))).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('uncalculableCost', { count: 4 }))).toBeInTheDocument();
    expect(bodies).toEqual([]);

    await user.click(within(dialog).getByRole('button', { name: tDetach('confirm') }));

    await waitFor(() =>
      expect(bodies).toEqual([{ profileIds: [PROFILE_ID], variantIds: VARIANT_IDS }]),
    );
    await waitFor(() => expect(onClearSelection).toHaveBeenCalledTimes(1));
  });

  it('cancel sends no bulk detach request', async () => {
    const bodies = serveProfilesCapturingDetaches();
    serveBareImpact();
    const { user, onClearSelection } = await pickProfileToDetach();

    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(bodies).toEqual([]);
    expect(onClearSelection).not.toHaveBeenCalled();
  });
});
