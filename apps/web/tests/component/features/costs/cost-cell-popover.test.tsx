import { foldSearchText, formatCurrency } from '@pazarsync/utils';
import { onlineManager, type QueryClient } from '@tanstack/react-query';
import { type JsonBodyType } from 'msw';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import {
  CostCellPopover,
  type CostCellPopoverProps,
} from '@/features/costs/components/cost-cell-popover';
import { costsKeys } from '@/features/costs/hooks/costs-keys';
import {
  CostChargeBasis,
  CostProfileType,
  type CostProfile,
  type ListVariantCostProfilesResponse,
} from '@/features/costs/types/cost-profile.types';
import { EM_DASH } from '@/lib/format-percent';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

import trMessages from '../../../../messages/tr.json';
import { problemApiError, validationApiError } from '../../../helpers/api-error';
import { makeCostProfile, makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { pickFormVatRate } from '../../../helpers/cost-profile-form';
import { hold } from '../../../helpers/hold';
import { createTestQueryClient, render, screen, waitFor, within } from '../../../helpers/render';
import { server, http, HttpResponse } from '../../../helpers/msw';

// Turkish copy comes from the catalog so the new tests stay ASCII.
const removeLabel = (name: string): string =>
  trMessages.products.costCell.popover.removeLabel.replace('{name}', name);
const tDetach = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.detachConfirm',
});
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });
const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});
const tEditConfirm = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.editConfirm',
});
const tCostCell = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell',
});
const tVatRates = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.vatRates',
});
const tConflict = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickConflict',
});
const tClearConfirm = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickClearConfirm',
});
const tChargeBasis = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.chargeBasis',
});
const tCostForm = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.form' });
const tConvert = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.convertDialog',
});
const tQuickErrors = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickCost.errors',
});

// ─── Constants ───────────────────────────────────────────────────────────────

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const VARIANT_ID = 'variant-uuid-001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const TEST_API_BASE = 'http://localhost:3001';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const COGS_PROFILE = makeCostProfile({
  id: 'profile-uuid-001',
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'COGS Profil',
  type: CostProfileType.COGS,
  amountGross: '25.00',
  vatRate: 18,
});

const PACKAGING_PROFILE = makeCostProfile({
  id: 'profile-uuid-002',
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Paketleme',
  type: CostProfileType.OTHER,
  amountGross: '10.00',
  vatRate: 18,
});

const attachedProfilesResponse = makeVariantCostProfilesResponse({
  data: [COGS_PROFILE],
  currentCostTry: '25.00',
});

const allProfilesResponse = {
  data: [COGS_PROFILE, PACKAGING_PROFILE],
  meta: { nextCursor: null, hasMore: false },
};

const IMPACT_URL = `${TEST_API_BASE}/v1/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

// Serves the attached and store profiles, and counts detach requests.
function serveProfilesCountingDetaches(): { detachCalls: () => number } {
  let detachCalls = 0;
  server.use(
    http.get(
      `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
      () => HttpResponse.json(attachedProfilesResponse),
    ),
    http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
      HttpResponse.json(allProfilesResponse),
    ),
    http.post(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/detach`, () => {
      detachCalls += 1;
      return HttpResponse.json({ detached: 1, changedVariantCount: 1 });
    }),
  );
  return { detachCalls: () => detachCalls };
}

// Removing the only cost leaves two of today's orders without one.
function serveBareImpact(): void {
  server.use(
    http.post(IMPACT_URL, () =>
      HttpResponse.json({
        businessDate: '2026-01-01',
        changedOrderCount: 2,
        uncalculableOrderCount: 2,
        recalculatedOrderCount: 0,
        linkedProductCount: 0,
        otherProductCount: 0,
        sharedAcrossProducts: false,
        otherProducts: [],
        linkedNotOnSaleVariantCount: 0,
      }),
    ),
  );
}

const PROFILE_URL = `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles/profile-uuid-001`;

const ZERO_IMPACT: TodayOrderImpact = {
  businessDate: '2026-01-01',
  changedOrderCount: 0,
  uncalculableOrderCount: 0,
  recalculatedOrderCount: 0,
  linkedProductCount: 0,
  linkedVariantCount: 0,
  linkedNotOnSaleVariantCount: 0,
  otherProductCount: 0,
  sharedAcrossProducts: false,
  otherProducts: [],
};

// The profile is also used by another product; three of today's orders change.
const SHARED_IMPACT: TodayOrderImpact = {
  ...ZERO_IMPACT,
  changedOrderCount: 3,
  recalculatedOrderCount: 3,
  linkedProductCount: 2,
  linkedVariantCount: 2,
  otherProductCount: 1,
  sharedAcrossProducts: true,
  otherProducts: [{ productId: 'product-b', title: 'Blue shirt', imageUrl: null }],
};

// Serves the attached and store profiles, and keeps the PATCH bodies.
function serveProfilesCountingPatches(): { bodies: unknown[] } {
  const bodies: unknown[] = [];
  server.use(
    http.get(
      `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
      () => HttpResponse.json(attachedProfilesResponse),
    ),
    http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
      HttpResponse.json(allProfilesResponse),
    ),
    http.patch(PROFILE_URL, async ({ request }) => {
      const body: unknown = await request.json();
      bodies.push(body);
      return HttpResponse.json(COGS_PROFILE);
    }),
  );
  return { bodies };
}

// Serves the preview with the given impact and keeps the preview bodies.
function serveImpactKeepingBodies(impact: TodayOrderImpact): { bodies: unknown[] } {
  const bodies: unknown[] = [];
  server.use(
    http.post(IMPACT_URL, async ({ request }) => {
      const body: unknown = await request.json();
      bodies.push(body);
      return HttpResponse.json(impact);
    }),
  );
  return { bodies };
}

function serveFailedImpact(): void {
  server.use(
    http.post(IMPACT_URL, () =>
      HttpResponse.json(
        {
          type: 'about:blank',
          title: 'Internal Server Error',
          status: 500,
          code: 'INTERNAL_ERROR',
          detail: 'boom',
        },
        { status: 500, headers: { 'content-type': 'application/problem+json' } },
      ),
    ),
  );
}

// The form an input belongs to (the purchase form or a row's amount editor).
function formOf(input: HTMLElement): HTMLFormElement {
  const form = input.closest('form');
  if (form === null) throw new Error('The input is not inside a form');
  return form;
}

// Opens the popover and puts the attached profile row in edit mode.
async function openAmountEditor(
  onChanged?: () => void,
): Promise<{ user: ReturnType<typeof render>['user']; input: HTMLElement }> {
  const { user } = render(
    <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID} onChanged={onChanged}>
      <button type="button">Open</button>
    </CostCellPopover>,
  );
  await user.click(screen.getByRole('button', { name: 'Open' }));
  await user.click(
    await screen.findByRole('button', {
      name: tPopover('editAmountLabel', { name: 'COGS Profil' }),
    }),
  );
  const input = screen.getByLabelText(tPopover('amountInputLabel'));
  return { user, input };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('CostCellPopover', () => {
  it('renders attached profiles list when popover is open', async () => {
    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        () => HttpResponse.json(attachedProfilesResponse),
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(allProfilesResponse),
      ),
    );

    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));

    await waitFor(() => {
      expect(screen.getByText('COGS Profil')).toBeInTheDocument();
    });
  });

  it('attach combobox shows non-archived profiles (excluding already attached)', async () => {
    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        () => HttpResponse.json(attachedProfilesResponse),
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(allProfilesResponse),
      ),
    );

    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));

    await waitFor(() => {
      // The attached profile should appear in the list (not in the search results)
      expect(screen.getByText('COGS Profil')).toBeInTheDocument();
    });

    // The flat cmdk search input is always rendered inside the panel. Its
    // placeholder is products.costCell.popover.searchPlaceholder.
    const searchInput = screen.getByPlaceholderText('Profil ara veya seç…');
    await user.click(searchInput);

    await waitFor(() => {
      // Only the non-attached profile appears in the search results.
      expect(screen.getByText('Paketleme')).toBeInTheDocument();
    });
  });

  it('clicking the new purchase profile footer closes popover and opens create dialog', async () => {
    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        () => HttpResponse.json(makeVariantCostProfilesResponse()),
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json({ data: [], meta: { nextCursor: null, hasMore: false } }),
      ),
    );

    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));

    // The "+" is a PlusSignIcon; the footer label is products.costCell.popover.newPurchaseProfile.
    const footerButton = await screen.findByRole('button', {
      name: tPopover('newPurchaseProfile'),
    });

    await user.click(footerButton);

    // Create dialog should open, titled for a new product cost profile
    expect(
      await screen.findByRole('dialog', { name: trMessages.costs.createDialog.purchaseTitle }),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: tPopover('newPurchaseProfile') })).toBeNull();
  });

  it('remove button calls detach mutation when clicked', async () => {
    let detachCalled = false;

    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        () => HttpResponse.json(attachedProfilesResponse),
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(allProfilesResponse),
      ),
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/detach`,
        async ({ request }) => {
          const body = (await request.json()) as { profileIds: string[]; variantIds: string[] };
          if (
            body.profileIds.includes('profile-uuid-001') &&
            body.variantIds.includes(VARIANT_ID)
          ) {
            detachCalled = true;
          }
          return HttpResponse.json({ detached: 1, changedVariantCount: 1 });
        },
      ),
    );

    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));

    await waitFor(() => {
      expect(screen.getByText('COGS Profil')).toBeInTheDocument();
    });

    // The remove button's aria-label is products.costCell.popover.removeLabel
    // interpolated with the profile name: "{name} profilini kaldır".
    await user.click(screen.getByRole('button', { name: 'COGS Profil profilini kaldır' }));

    await waitFor(() => {
      expect(detachCalled).toBe(true);
    });
  });

  it('calls onChanged after attaching a profile', async () => {
    let attachCalls = 0;
    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        () => HttpResponse.json(attachedProfilesResponse),
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(allProfilesResponse),
      ),
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/attach`,
        () => {
          attachCalls += 1;
          return HttpResponse.json({ attached: 1, changedVariantCount: 1 });
        },
      ),
    );
    const onChanged = vi.fn();

    const { user } = render(
      <CostCellPopover
        orgId={ORG_ID}
        variantId={VARIANT_ID}
        storeId={STORE_ID}
        onChanged={onChanged}
      >
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('option', { name: /Paketleme/ }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(attachCalls).toBe(1);
  });

  it('does not call onChanged when attaching fails', async () => {
    let attachCalls = 0;
    let attachmentGets = 0;
    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        () => {
          attachmentGets += 1;
          return HttpResponse.json(attachedProfilesResponse);
        },
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(allProfilesResponse),
      ),
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/attach`,
        () => {
          attachCalls += 1;
          return HttpResponse.json(
            {
              type: 'about:blank',
              title: 'Internal Server Error',
              status: 500,
              code: 'INTERNAL_ERROR',
              detail: 'boom',
            },
            { status: 500, headers: { 'content-type': 'application/problem+json' } },
          );
        },
      ),
    );
    const onChanged = vi.fn();

    const { user } = render(
      <CostCellPopover
        orgId={ORG_ID}
        variantId={VARIANT_ID}
        storeId={STORE_ID}
        onChanged={onChanged}
      >
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('option', { name: /Paketleme/ }));

    // The hook's onSettled refetches the variant's attachments: the attach has settled.
    await waitFor(() => expect(attachmentGets).toBe(2));
    expect(attachCalls).toBe(1);
    expect(onChanged).not.toHaveBeenCalled();
  });

  it('calls onChanged after detaching a profile', async () => {
    let detachCalls = 0;
    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        () => HttpResponse.json(attachedProfilesResponse),
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(allProfilesResponse),
      ),
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/detach`,
        () => {
          detachCalls += 1;
          return HttpResponse.json({ detached: 1, changedVariantCount: 1 });
        },
      ),
    );
    const onChanged = vi.fn();

    const { user } = render(
      <CostCellPopover
        orgId={ORG_ID}
        variantId={VARIANT_ID}
        storeId={STORE_ID}
        onChanged={onChanged}
      >
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('button', { name: removeLabel('COGS Profil') }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(detachCalls).toBe(1);
  });

  it('detaching the last cost of a product with orders today asks first', async () => {
    const { detachCalls } = serveProfilesCountingDetaches();
    serveBareImpact();
    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('button', { name: removeLabel('COGS Profil') }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tDetach('title'))).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('uncalculableCost', { count: 2 }))).toBeInTheDocument();
    expect(detachCalls()).toBe(0);
    // The dialog replaces the popover.
    expect(screen.queryByRole('button', { name: removeLabel('COGS Profil') })).toBeNull();

    await user.click(within(dialog).getByRole('button', { name: tDetach('confirm') }));
    await waitFor(() => expect(detachCalls()).toBe(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it.each([
    ['confirmed', () => tDetach('confirm')],
    ['cancelled', () => tCommon('cancel')],
  ])('a detach confirm %s hands the focus to the popover trigger', async (_how, label) => {
    serveProfilesCountingDetaches();
    serveBareImpact();
    const { user } = renderPopover();

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('button', { name: removeLabel('COGS Profil') }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: label() }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus());
  });

  it('cancel sends no detach request', async () => {
    const { detachCalls } = serveProfilesCountingDetaches();
    serveBareImpact();
    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('button', { name: removeLabel('COGS Profil') }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(detachCalls()).toBe(0);
  });

  it('detaches at once when no order becomes not calculable', async () => {
    // The default impact handler answers zero: nothing to ask about.
    const { detachCalls } = serveProfilesCountingDetaches();
    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('button', { name: removeLabel('COGS Profil') }));

    await waitFor(() => expect(detachCalls()).toBe(1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('closing the popover while a detach is being checked sends nothing', async () => {
    // The detach preview is held, then answers "nothing to ask": without the
    // drop the detach would go through once it lands.
    const { detachCalls } = serveProfilesCountingDetaches();
    let releasePreview = (): void => {};
    const previewHeld = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    let previewCalls = 0;
    server.use(
      http.post(IMPACT_URL, async () => {
        previewCalls += 1;
        await previewHeld;
        return HttpResponse.json(ZERO_IMPACT);
      }),
    );
    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('button', { name: removeLabel('COGS Profil') }));
    await waitFor(() => expect(previewCalls).toBe(1));

    try {
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('button', { name: removeLabel('COGS Profil') })).toBeNull();
      // Reopened before the dropped preview lands: the late answer leaves it open.
      await user.click(screen.getByRole('button', { name: 'Open' }));
      await screen.findByRole('button', { name: removeLabel('COGS Profil') });
    } finally {
      releasePreview();
    }

    // Give the released preview time to land; nothing is detached.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(detachCalls()).toBe(0);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(screen.getByRole('button', { name: removeLabel('COGS Profil') })).toBeEnabled();
  });

  it('opening the create dialog while a detach is being checked sends nothing', async () => {
    // The footer closes the popover too, so it drops the held detach as well.
    const { detachCalls } = serveProfilesCountingDetaches();
    let releasePreview = (): void => {};
    const previewHeld = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    let previewCalls = 0;
    server.use(
      http.post(IMPACT_URL, async () => {
        previewCalls += 1;
        await previewHeld;
        return HttpResponse.json(ZERO_IMPACT);
      }),
    );
    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('button', { name: removeLabel('COGS Profil') }));
    await waitFor(() => expect(previewCalls).toBe(1));

    try {
      await user.click(screen.getByRole('button', { name: tPopover('newPurchaseProfile') }));
    } finally {
      releasePreview();
    }

    // Give the released preview time to land; nothing is detached.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(detachCalls()).toBe(0);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('a second detach cannot be previewed while the first one is written', async () => {
    // Two attached profiles; the first detach runs at once (nothing to ask)
    // and its write is held.
    const { bodies: previewBodies } = serveImpactKeepingBodies(ZERO_IMPACT);
    let releaseDetach = (): void => {};
    const detachHeld = new Promise<void>((resolve) => {
      releaseDetach = resolve;
    });
    let detachCalls = 0;
    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        () =>
          HttpResponse.json(
            makeVariantCostProfilesResponse({
              data: [COGS_PROFILE, PACKAGING_PROFILE],
              currentCostTry: '35.00',
            }),
          ),
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(allProfilesResponse),
      ),
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/detach`,
        async () => {
          detachCalls += 1;
          await detachHeld;
          return HttpResponse.json({ detached: 1, changedVariantCount: 1 });
        },
      ),
    );
    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));
    await user.click(await screen.findByRole('button', { name: removeLabel('COGS Profil') }));
    await waitFor(() => expect(detachCalls).toBe(1));

    try {
      // The other row stays locked until the first write settles.
      const secondRemove = screen.getByRole('button', { name: removeLabel('Paketleme') });
      expect(secondRemove).toBeDisabled();
      await user.click(secondRemove);
      expect(previewBodies).toHaveLength(1);
    } finally {
      releaseDetach();
    }

    await waitFor(() =>
      expect(screen.getByRole('button', { name: removeLabel('Paketleme') })).toBeEnabled(),
    );
    expect(detachCalls).toBe(1);
  });

  it('the panel is capped by the popover-available width token', async () => {
    serveProfilesCountingDetaches();
    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));

    // A named size token, not an arbitrary value (happy-dom does not compute
    // the width, so this pins the class the token is consumed through).
    const panel = await screen.findByRole('dialog');
    expect(panel).toHaveClass('max-w-popover-available');
    expect(panel.className).not.toContain('max-w-[');
  });

  it('the panel is capped by the popover-available height token and scrolls inside it', async () => {
    serveProfilesCountingDetaches();
    const { user } = render(
      <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID}>
        <button type="button">Open</button>
      </CostCellPopover>,
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));

    // With the keyboard open on a phone, Save and the total stay reachable.
    const panel = await screen.findByRole('dialog');
    expect(panel).toHaveClass('max-h-popover-available-height', 'overflow-y-auto');
    expect(panel.className).not.toContain('max-h-[');
  });

  it('edits the amount in place and sends a dot decimal', async () => {
    const { bodies } = serveProfilesCountingPatches();
    const onChanged = vi.fn();
    const { user, input } = await openAmountEditor(onChanged);

    await user.clear(input);
    await user.type(input, '12,50{Enter}');

    await waitFor(() => expect(bodies).toHaveLength(1));
    // Only the amount: the PATCH schema no longer defaults an omitted vatRate,
    // and the cached rate could undo a VAT change made elsewhere.
    expect(bodies[0]).toEqual({ amountGross: '12.50' });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    // Back to the row once saved.
    await waitFor(() => expect(screen.queryByLabelText(tPopover('amountInputLabel'))).toBeNull());
  });

  it('a saved amount shows in its row at once; only the total waits for the refetch', async () => {
    const refetch = hold();
    let variantReads = 0;
    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        async () => {
          variantReads += 1;
          if (variantReads === 1) return HttpResponse.json(attachedProfilesResponse);
          await refetch.promise;
          return HttpResponse.json(
            makeVariantCostProfilesResponse({
              data: [{ ...COGS_PROFILE, amountGross: '12.50' }],
              currentCostTry: '12.50',
            }),
          );
        },
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(allProfilesResponse),
      ),
      http.patch(PROFILE_URL, () => HttpResponse.json({ ...COGS_PROFILE, amountGross: '12.50' })),
    );
    const { user, input } = await openAmountEditor();

    try {
      await user.clear(input);
      await user.type(input, '12,50{Enter}');

      await waitFor(() => expect(screen.queryByLabelText(tPopover('amountInputLabel'))).toBeNull());
      const purchase = screen.getByRole('region', { name: tPopover('sections.purchase') });
      // The refetch is still held: the row already reads the saved amount, never the old one.
      expect(within(purchase).getByText(formatCurrency('12.50'))).toBeInTheDocument();
      expect(within(purchase).queryByText(formatCurrency('25.00'))).toBeNull();
      expectTotalSkeleton('25.00');
    } finally {
      refetch.release();
    }
    await expectTotal('12.50');
  });

  it('a refetch that fails after the save leaves the total unknown, never the old one', async () => {
    let variantReads = 0;
    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        () => {
          variantReads += 1;
          if (variantReads === 1) return HttpResponse.json(attachedProfilesResponse);
          return HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, {
            status: 500,
          });
        },
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(allProfilesResponse),
      ),
      http.patch(PROFILE_URL, () => HttpResponse.json({ ...COGS_PROFILE, amountGross: '12.50' })),
    );
    const { user, input } = await openAmountEditor();

    await user.clear(input);
    await user.type(input, '12,50{Enter}');

    await waitFor(() => expect(variantReads).toBe(2));
    await waitFor(() => expect(within(totalRow()).queryByRole('status')).toBeNull());
    const purchase = screen.getByRole('region', { name: tPopover('sections.purchase') });
    // The row carries the saved amount; the cached total predates it, so it is not shown.
    expect(within(purchase).getByText(formatCurrency('12.50'))).toBeInTheDocument();
    expect(within(totalRow()).getByText(EM_DASH)).toBeInTheDocument();
    expect(within(totalRow()).queryByText(formatCurrency('25.00'))).toBeNull();
  });

  it("shows how many of today's orders the edit reaches", async () => {
    serveProfilesCountingPatches();
    const { bodies: previewBodies } = serveImpactKeepingBodies({
      ...ZERO_IMPACT,
      changedOrderCount: 4,
      recalculatedOrderCount: 4,
      linkedProductCount: 1,
    });
    await openAmountEditor();

    expect(await screen.findByText(tImpact('note', { count: 4 }))).toBeInTheDocument();
    // The cell's own product is the origin, so it is never "another product".
    expect(previewBodies[0]).toEqual({
      kind: 'COST_PROFILE_EDIT',
      profileId: 'profile-uuid-001',
      originVariantId: VARIANT_ID,
    });
  });

  it('an invalid amount shows an inline message and sends nothing', async () => {
    const { bodies } = serveProfilesCountingPatches();
    const { user, input } = await openAmountEditor();

    await user.clear(input);
    // The purchase form has a Save button too: use the editor's own.
    await user.click(within(formOf(input)).getByRole('button', { name: tPopover('saveAmount') }));
    expect(screen.getByText(tPopover('amountInvalid'))).toBeInTheDocument();

    await user.type(input, '1,2,3{Enter}');
    expect(screen.getByText(tPopover('amountInvalid'))).toBeInTheDocument();

    // A negative amount is not a cost either.
    await user.clear(input);
    await user.type(input, '-5{Enter}');
    expect(screen.getByText(tPopover('amountInvalid'))).toBeInTheDocument();

    // A third fraction digit is refused, not rounded into a different amount.
    await user.clear(input);
    await user.type(input, '12,505{Enter}');
    expect(screen.getByText(tPopover('amountInvalid'))).toBeInTheDocument();
    expect(bodies).toHaveLength(0);
  });

  it('the amount editor refuses a 13-digit barcode with the too-large message and sends nothing', async () => {
    const { bodies } = serveProfilesCountingPatches();
    const { user, input } = await openAmountEditor();

    await user.clear(input);
    await user.type(input, '8690000000017{Enter}');

    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription(tQuickErrors('AMOUNT_TOO_LARGE'));
    // Announced when it appears, like every other quick amount field.
    expect(screen.getByRole('alert')).toHaveTextContent(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(bodies).toHaveLength(0);
  });

  it('the amount editor reads a dot and two digits as the decimal', async () => {
    const { bodies } = serveProfilesCountingPatches();
    const { bodies: previewBodies } = serveImpactKeepingBodies(ZERO_IMPACT);
    const { user, input } = await openAmountEditor();
    // The note's own preview has landed.
    await screen.findByText(tImpact('note', { count: 0 }));

    // A third digit after the comma is still refused, never rounded.
    await user.clear(input);
    await user.type(input, '12,505{Enter}');
    expect(screen.getByText(tPopover('amountInvalid'))).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(bodies).toHaveLength(0);
    // Only the note asked for a preview; the refused save did not.
    expect(previewBodies).toHaveLength(1);

    // "12.50" is 12.50, never a thousands grouping read as 1250.
    await user.clear(input);
    await user.type(input, '12.50{Enter}');

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ amountGross: '12.50' });
  });

  it('the amount editor opens with the saved amount selected, so typing replaces it', async () => {
    const { bodies } = serveProfilesCountingPatches();
    serveImpactKeepingBodies(ZERO_IMPACT);
    const { user, input } = await openAmountEditor();
    // The note's own preview has landed.
    await screen.findByText(tImpact('note', { count: 0 }));

    expect(input).toHaveFocus();
    expect(input).toHaveValue('25,00');
    expect(input).toHaveProperty('selectionStart', 0);
    expect(input).toHaveProperty('selectionEnd', '25,00'.length);
    await user.keyboard('95{Enter}');

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toEqual({ amountGross: '95.00' });
  });

  it('Escape leaves edit mode without a request', async () => {
    const { bodies } = serveProfilesCountingPatches();
    const { user, input } = await openAmountEditor();

    await user.clear(input);
    await user.type(input, '40');
    await user.keyboard('{Escape}');

    expect(screen.queryByLabelText(tPopover('amountInputLabel'))).toBeNull();
    // The popover stays open on the row, with its edit button back.
    expect(
      screen.getByRole('button', { name: tPopover('editAmountLabel', { name: 'COGS Profil' }) }),
    ).toBeInTheDocument();
    expect(bodies).toHaveLength(0);
  });

  it('Escape while the save is being checked sends nothing and keeps the popover open', async () => {
    // The save's preview is held, then answers "nothing to ask": without the
    // drop the save would go through once it lands.
    const { bodies } = serveProfilesCountingPatches();
    let releasePreview = (): void => {};
    const previewHeld = new Promise<void>((resolve) => {
      releasePreview = resolve;
    });
    let previewCalls = 0;
    server.use(
      http.post(IMPACT_URL, async () => {
        previewCalls += 1;
        // The note's preview answers at once; the save's preview is held.
        if (previewCalls > 1) await previewHeld;
        return HttpResponse.json({
          ...ZERO_IMPACT,
          changedOrderCount: 2,
          recalculatedOrderCount: 2,
          linkedProductCount: 1,
        });
      }),
    );
    const { user, input } = await openAmountEditor();
    await screen.findByText(tImpact('note', { count: 2 }));

    await user.clear(input);
    await user.type(input, '12,50{Enter}');
    await waitFor(() => expect(previewCalls).toBe(2));

    try {
      await user.keyboard('{Escape}');
      expect(screen.queryByLabelText(tPopover('amountInputLabel'))).toBeNull();
    } finally {
      releasePreview();
    }

    // Give the released preview time to land; nothing is written.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bodies).toHaveLength(0);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(
      screen.getByRole('button', { name: tPopover('editAmountLabel', { name: 'COGS Profil' }) }),
    ).toBeInTheDocument();
  });

  it('an unchanged amount sends nothing', async () => {
    const { bodies } = serveProfilesCountingPatches();
    const { bodies: previewBodies } = serveImpactKeepingBodies(ZERO_IMPACT);
    const { user, input } = await openAmountEditor();
    // The saved '25.00' is seeded with both decimals kept.
    expect(input).toHaveValue('25,00');
    // The note's own preview has landed.
    await screen.findByText(tImpact('note', { count: 0 }));

    // '25' is the saved '25.00' in another notation.
    await user.clear(input);
    await user.type(input, '25{Enter}');

    await waitFor(() => expect(screen.queryByLabelText(tPopover('amountInputLabel'))).toBeNull());
    expect(bodies).toHaveLength(0);
    // Only the note asked for a preview; the save did not.
    expect(previewBodies).toHaveLength(1);
  });

  it('a profile shared with another product asks first and lists it', async () => {
    const { bodies } = serveProfilesCountingPatches();
    serveImpactKeepingBodies(SHARED_IMPACT);
    const onChanged = vi.fn();
    const { user, input } = await openAmountEditor(onChanged);

    await user.clear(input);
    await user.type(input, '12,50{Enter}');

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tEditConfirm('title'))).toBeInTheDocument();
    expect(within(dialog).getByText('Blue shirt')).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('changedOrders', { count: 3 }))).toBeInTheDocument();
    expect(bodies).toHaveLength(0);
    // The dialog replaces the popover.
    expect(screen.queryByLabelText(tPopover('amountInputLabel'))).toBeNull();

    await user.click(within(dialog).getByRole('button', { name: tEditConfirm('confirm') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    // Only the amount: the PATCH schema no longer defaults an omitted vatRate.
    expect(bodies[0]).toEqual({ amountGross: '12.50' });
    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('cancel sends no PATCH', async () => {
    const { bodies } = serveProfilesCountingPatches();
    serveImpactKeepingBodies(SHARED_IMPACT);
    const onChanged = vi.fn();
    const { user, input } = await openAmountEditor(onChanged);

    await user.clear(input);
    await user.type(input, '12,50{Enter}');
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(bodies).toHaveLength(0);
    expect(onChanged).not.toHaveBeenCalled();
  });

  describe('focus after the amount editor', () => {
    const editButton = (): HTMLElement =>
      screen.getByRole('button', { name: tPopover('editAmountLabel', { name: 'COGS Profil' }) });

    // Serves the lists and a PATCH held until the test releases it; `fails` answers a 500.
    function serveHeldPatch(gate: Promise<void>, fails = false): { bodies: unknown[] } {
      serveProfilesCountingPatches();
      const bodies: unknown[] = [];
      server.use(
        http.patch(PROFILE_URL, async ({ request }) => {
          bodies.push(await request.json());
          await gate;
          if (fails) {
            return HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, {
              status: 500,
            });
          }
          return HttpResponse.json({ ...COGS_PROFILE, amountGross: '12.50' });
        }),
      );
      return { bodies };
    }

    it.each([
      ['Escape', '40{Escape}'],
      ['an unchanged Enter', '25{Enter}'],
    ])('%s hands the focus to the row edit button', async (_exit, keys) => {
      serveProfilesCountingPatches();
      const { user, input } = await openAmountEditor();

      await user.clear(input);
      await user.type(input, keys);

      await waitFor(() => expect(editButton()).toHaveFocus());
    });

    it('Cancel hands the focus to the row edit button', async () => {
      serveProfilesCountingPatches();
      const { user } = await openAmountEditor();

      await user.click(screen.getByRole('button', { name: tPopover('cancelEdit') }));

      await waitFor(() => expect(editButton()).toHaveFocus());
    });

    it('a save made at once hands the focus to the row edit button', async () => {
      const { bodies } = serveProfilesCountingPatches();
      const { user, input } = await openAmountEditor();

      await user.clear(input);
      await user.type(input, '12,50{Enter}');

      await waitFor(() => expect(bodies).toHaveLength(1));
      await waitFor(() => expect(editButton()).toHaveFocus());
    });

    it('a focus moved on while the save ran stays where it went', async () => {
      const patch = hold();
      const { bodies } = serveHeldPatch(patch.promise);
      const { user, input } = await openAmountEditor();

      const search = screen.getByPlaceholderText(tPopover('searchPlaceholder'));
      try {
        await user.clear(input);
        await user.type(input, '12,50{Enter}');
        await waitFor(() => expect(bodies).toHaveLength(1));
        await user.click(search);
      } finally {
        patch.release();
      }

      await waitFor(() => expect(screen.queryByLabelText(tPopover('amountInputLabel'))).toBeNull());
      await waitFor(() => expect(editButton()).toBeEnabled());
      expect(search).toHaveFocus();
    });

    it('Escape while the save is sent hands the focus over once the edit button is enabled', async () => {
      const patch = hold();
      const { bodies } = serveHeldPatch(patch.promise);
      const { user, input } = await openAmountEditor();

      await user.clear(input);
      await user.type(input, '12,50{Enter}');
      await waitFor(() => expect(bodies).toHaveLength(1));
      try {
        await user.keyboard('{Escape}');
        // The write still runs: the edit button is back but disabled, so it cannot hold the focus.
        expect(editButton()).toBeDisabled();
        expect(editButton()).not.toHaveFocus();
      } finally {
        patch.release();
      }

      await waitFor(() => expect(editButton()).toHaveFocus());
    });

    it('Escape while the save is sent, then the save fails: the edit button still takes the focus', async () => {
      // A failed save never reaches the save-at-once hand-over: only the wait for the enabled
      // button delivers the focus here.
      const patch = hold();
      const { bodies } = serveHeldPatch(patch.promise, true);
      const { user, input } = await openAmountEditor();

      await user.clear(input);
      await user.type(input, '12,50{Enter}');
      await waitFor(() => expect(bodies).toHaveLength(1));
      try {
        await user.keyboard('{Escape}');
        expect(editButton()).toBeDisabled();
      } finally {
        patch.release();
      }

      await waitFor(() => expect(editButton()).toBeEnabled());
      await waitFor(() => expect(editButton()).toHaveFocus());
    });

    it('a save that answers after the popover closed does not pull the focus to its row at the next opening', async () => {
      // Two rows: an opening with the focus lost lands on the first one (Radix), so a stale
      // hand-over is visible as the focus on the second row, the one that was saved.
      const patch = hold();
      const patches: unknown[] = [];
      server.use(
        http.get(
          `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
          () =>
            HttpResponse.json(
              makeVariantCostProfilesResponse({
                data: [COGS_PROFILE, PACKAGING_PROFILE],
                currentCostTry: '35.00',
              }),
            ),
        ),
        http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
          HttpResponse.json(allProfilesResponse),
        ),
        http.patch(
          `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles/profile-uuid-002`,
          async ({ request }) => {
            patches.push(await request.json());
            await patch.promise;
            return HttpResponse.json({ ...PACKAGING_PROFILE, amountGross: '12.50' });
          },
        ),
      );
      const onChanged = vi.fn();
      const packagingEdit = (): HTMLElement =>
        screen.getByRole('button', { name: tPopover('editAmountLabel', { name: 'Paketleme' }) });
      // The owner opens the popover itself with the focus lost, as a cell does after a VAT answer.
      function Owner(): React.ReactElement {
        const [open, setOpen] = React.useState(false);
        return (
          <>
            <button type="button">Outside</button>
            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.blur();
                setOpen(true);
              }}
            >
              Reopen
            </button>
            <CostCellPopover
              orgId={ORG_ID}
              variantId={VARIANT_ID}
              storeId={STORE_ID}
              onChanged={onChanged}
              open={open}
              onOpenChange={setOpen}
            >
              <button type="button">Open</button>
            </CostCellPopover>
          </>
        );
      }
      // The app keeps a closed popover's list cached, so the rows mount with the next opening.
      const queryClient = createTestQueryClient();
      queryClient.setDefaultOptions({ queries: { retry: false, gcTime: 60_000, staleTime: 0 } });
      const { user } = render(<Owner />, { queryClient });
      await user.click(screen.getByRole('button', { name: 'Open' }));
      await user.click(
        await screen.findByRole('button', {
          name: tPopover('editAmountLabel', { name: 'Paketleme' }),
        }),
      );
      const input = screen.getByLabelText(tPopover('amountInputLabel'));

      try {
        await user.clear(input);
        await user.type(input, '12,50{Enter}');
        await waitFor(() => expect(patches).toHaveLength(1));
        // A click outside closes the popover while the write runs; the write then lands.
        await user.click(screen.getByRole('button', { name: 'Outside' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      } finally {
        patch.release();
      }
      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));

      await user.click(screen.getByRole('button', { name: 'Reopen' }));

      await screen.findByRole('dialog');
      await waitFor(() => expect(packagingEdit()).toBeEnabled());
      expect(packagingEdit()).not.toHaveFocus();
    });

    it.each([
      ['confirmed', () => tEditConfirm('confirm')],
      ['cancelled', () => tCommon('cancel')],
    ])(
      'a shared profile confirm %s hands the focus to the popover trigger',
      async (_how, label) => {
        serveProfilesCountingPatches();
        serveImpactKeepingBodies(SHARED_IMPACT);
        const { user, input } = await openAmountEditor();

        await user.clear(input);
        await user.type(input, '12,50{Enter}');
        const dialog = await screen.findByRole('alertdialog');
        await user.click(within(dialog).getByRole('button', { name: label() }));

        await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
        await waitFor(() => expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus());
      },
    );
  });

  describe('focus after a removal made at once', () => {
    // Three extra expenses, listed in this order. The default preview answers zero, so a
    // removal never asks.
    const SHIPPING_PROFILE = makeCostProfile({
      id: 'profile-uuid-003',
      organizationId: ORG_ID,
      storeId: STORE_ID,
      name: 'Kargo',
      type: CostProfileType.OTHER,
      amountGross: '15.00',
      vatRate: 20,
    });
    const MARKETING_PROFILE = makeCostProfile({
      id: 'profile-uuid-004',
      organizationId: ORG_ID,
      storeId: STORE_ID,
      name: 'Reklam',
      type: CostProfileType.OTHER,
      amountGross: '5.00',
      vatRate: 20,
    });
    const THREE_EXTRAS = [PACKAGING_PROFILE, SHIPPING_PROFILE, MARKETING_PROFILE];

    const removeButton = (name: string): HTMLElement =>
      screen.getByRole('button', { name: removeLabel(name) });
    const searchBox = (): HTMLElement => screen.getByPlaceholderText(tPopover('searchPlaceholder'));

    function detachedProfileIds(body: unknown): string[] {
      if (typeof body !== 'object' || body === null || !('profileIds' in body)) return [];
      const { profileIds } = body;
      if (!Array.isArray(profileIds)) return [];
      return profileIds.filter((id): id is string => typeof id === 'string');
    }

    // Serves the attached rows and a detach that drops them from the next read. `gate` holds
    // the detach until the test releases it; `fails` answers it with a 500.
    function serveRemovableRows(
      rows: CostProfile[],
      options: { gate?: Promise<void>; fails?: boolean } = {},
    ): { detaches: unknown[] } {
      let attached = rows;
      const detaches: unknown[] = [];
      server.use(
        http.get(
          `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
          () => HttpResponse.json(makeVariantCostProfilesResponse({ data: attached })),
        ),
        http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
          HttpResponse.json(allProfilesResponse),
        ),
        http.post(
          `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/detach`,
          async ({ request }) => {
            const body: unknown = await request.json();
            detaches.push(body);
            if (options.gate !== undefined) await options.gate;
            if (options.fails === true) {
              return HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, {
                status: 500,
              });
            }
            const removed = new Set(detachedProfileIds(body));
            attached = attached.filter((profile) => !removed.has(profile.id));
            return HttpResponse.json({ detached: 1, changedVariantCount: 1 });
          },
        ),
      );
      return { detaches };
    }

    // Presses a row's remove button from the keyboard, as a seller who tabbed to it.
    async function removeFromKeyboard(
      user: ReturnType<typeof render>['user'],
      name: string,
    ): Promise<void> {
      const button = await screen.findByRole('button', { name: removeLabel(name) });
      button.focus();
      await user.keyboard('{Enter}');
    }

    it.each([
      ['the next row', 'Paketleme', 'Kargo'],
      ['the previous row when the removed one was last', 'Reklam', 'Kargo'],
    ])('a removal hands the focus to %s', async (_which, removed, focused) => {
      const { detaches } = serveRemovableRows(THREE_EXTRAS);
      const { user } = renderPopover();
      await openPopover(user);

      await removeFromKeyboard(user, removed);

      await waitFor(() => expect(detaches).toHaveLength(1));
      await waitFor(() => expect(removeButton(focused)).toHaveFocus());
      expect(screen.queryByRole('button', { name: removeLabel(removed) })).toBeNull();
    });

    it('a removal skips a next row that is in edit mode, which has no remove button', async () => {
      const { detaches } = serveRemovableRows(THREE_EXTRAS);
      const { user } = renderPopover();
      await openPopover(user);
      await user.click(
        await screen.findByRole('button', {
          name: tPopover('editAmountLabel', { name: 'Kargo' }),
        }),
      );
      expect(screen.getByLabelText(tPopover('amountInputLabel'))).toBeInTheDocument();

      await removeFromKeyboard(user, 'Paketleme');

      await waitFor(() => expect(detaches).toHaveLength(1));
      await waitFor(() => expect(removeButton('Reklam')).toHaveFocus());
    });

    it('removing the only row hands the focus to the search box', async () => {
      const { detaches } = serveRemovableRows([PACKAGING_PROFILE]);
      const { user } = renderPopover();
      await openPopover(user);

      await removeFromKeyboard(user, 'Paketleme');

      await waitFor(() => expect(detaches).toHaveLength(1));
      await waitFor(() => expect(searchBox()).toHaveFocus());
    });

    it('a failed removal hands the focus to the restored row', async () => {
      const { detaches } = serveRemovableRows(THREE_EXTRAS, { fails: true });
      const { user } = renderPopover();
      await openPopover(user);

      await removeFromKeyboard(user, 'Kargo');

      await waitFor(() => expect(detaches).toHaveLength(1));
      await waitFor(() => expect(removeButton('Kargo')).toHaveFocus());
    });

    it('a focus moved to the search box while the removal ran stays there', async () => {
      const detach = hold();
      const { detaches } = serveRemovableRows(THREE_EXTRAS, { gate: detach.promise });
      const { user } = renderPopover();
      await openPopover(user);

      try {
        await removeFromKeyboard(user, 'Paketleme');
        await waitFor(() => expect(detaches).toHaveLength(1));
        await user.click(searchBox());
      } finally {
        detach.release();
      }

      await waitFor(() =>
        expect(screen.queryByRole('button', { name: removeLabel('Paketleme') })).toBeNull(),
      );
      await waitFor(() => expect(removeButton('Kargo')).toBeEnabled());
      expect(searchBox()).toHaveFocus();
    });

    it('a removal that answers after the popover closed pulls no focus at the next opening', async () => {
      const detach = hold();
      const { detaches } = serveRemovableRows(THREE_EXTRAS, { gate: detach.promise });
      const onChanged = vi.fn();
      // The owner opens the popover itself with the focus lost, as a cell does after a VAT
      // answer: a stale hand-over would take the focus before Radix moves it into the panel.
      function Owner(): React.ReactElement {
        const [open, setOpen] = React.useState(false);
        return (
          <>
            <button type="button">Outside</button>
            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.blur();
                setOpen(true);
              }}
            >
              Reopen
            </button>
            <CostCellPopover
              orgId={ORG_ID}
              variantId={VARIANT_ID}
              storeId={STORE_ID}
              onChanged={onChanged}
              open={open}
              onOpenChange={setOpen}
            >
              <button type="button">Open</button>
            </CostCellPopover>
          </>
        );
      }
      // The app keeps a closed popover's list cached, so the rows mount with the next opening.
      const queryClient = createTestQueryClient();
      queryClient.setDefaultOptions({ queries: { retry: false, gcTime: 60_000, staleTime: 0 } });
      const { user } = render(<Owner />, { queryClient });
      await user.click(screen.getByRole('button', { name: 'Open' }));

      try {
        await removeFromKeyboard(user, 'Kargo');
        await waitFor(() => expect(detaches).toHaveLength(1));
        // A click outside closes the popover while the removal runs; the removal then lands.
        await user.click(screen.getByRole('button', { name: 'Outside' }));
        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      } finally {
        detach.release();
      }
      await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));

      await user.click(screen.getByRole('button', { name: 'Reopen' }));

      await screen.findByRole('dialog');
      await waitFor(() => expect(removeButton('Reklam')).toBeEnabled());
      expect(removeButton('Reklam')).not.toHaveFocus();
    });
  });

  it('a profile linked only to sizes of one product saves without a dialog', async () => {
    const { bodies } = serveProfilesCountingPatches();
    serveImpactKeepingBodies({
      ...ZERO_IMPACT,
      changedOrderCount: 2,
      recalculatedOrderCount: 2,
      linkedProductCount: 1,
    });
    const { user, input } = await openAmountEditor();

    await user.clear(input);
    await user.type(input, '12,50{Enter}');

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('asks with the neutral copy when the preview fails', async () => {
    const { bodies } = serveProfilesCountingPatches();
    serveFailedImpact();
    const { user, input } = await openAmountEditor();

    await user.clear(input);
    await user.type(input, '12,50{Enter}');

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(tEditConfirm('unknownTitle'))).toBeInTheDocument();
    expect(within(dialog).getByText(tEditConfirm('unknownDescription'))).toBeInTheDocument();
    expect(within(dialog).queryByText(tEditConfirm('title'))).toBeNull();
    expect(bodies).toHaveLength(0);

    await user.click(within(dialog).getByRole('button', { name: tEditConfirm('confirm') }));
    await waitFor(() => expect(bodies).toHaveLength(1));
  });
});

// ─── Quick purchase form, sections, total, picker, footer ────────────────────

const API = `${TEST_API_BASE}/v1/organizations/${ORG_ID}`;
const VARIANT_URL = `${API}/variants/${VARIANT_ID}/cost-profiles`;
const ALL_PROFILES_URL = `${API}/cost-profiles`;
const QUICK_COSTS_URL = `${API}/quick-costs`;
const QUICK_CLEAR_URL = `${API}/quick-costs/clear`;
const QUICK_CONVERT_URL = `${API}/quick-costs/convert`;
const ATTACH_URL = `${API}/cost-profile-attachments/attach`;
const VARIANT_TARGET = { kind: 'VARIANTS', variantIds: [VARIANT_ID] };
const SAVED: WriteReply = {
  status: 200,
  body: { changedVariantCount: 1, bufferEntriesPromoted: 0 },
};
const CONFLICT: WriteReply = {
  status: 409,
  body: problemApiError(409, 'QUICK_COST_PURCHASE_PROFILE_CONFLICT', {
    profileIds: ['profile-uuid-001'],
    allLinksSingleQuantity: true,
  }).problem,
};
const VAT_REQUIRED: WriteReply = {
  status: 422,
  body: validationApiError([{ field: 'vatRate', code: 'QUICK_COST_VAT_RATE_REQUIRED' }]).problem,
};

interface WriteReply {
  status: number;
  body: JsonBodyType;
  /** Holds the answer until the promise resolves. */
  gate?: Promise<void>;
}

interface VariantReply {
  body: ListVariantCostProfilesResponse;
  gate?: Promise<void>;
}

interface QuickServeOptions {
  /** The variant route's answers in order; the last one repeats. */
  variant: VariantReply[];
  /** The store's non-archived profiles (the picker). A search lists those whose name matches. */
  profiles?: CostProfile[];
  /** The answer to one search (`q`), held until its gate resolves; replaces the name match. */
  searches?: Record<string, { profiles: CostProfile[]; gate?: Promise<void> }>;
  /** The picker list's `meta.hasMore`. */
  profilesHaveMore?: boolean;
  /** The quick-cost PUT's answers in order; the last one repeats. */
  puts?: WriteReply[];
  /** Holds every attach until the promise resolves. */
  attachGate?: Promise<void>;
}

interface QuickTraffic {
  puts: unknown[];
  clears: unknown[];
  attaches: unknown[];
  /** The `q` of every picker list request; null for a request without one. */
  profileSearches: (string | null)[];
  variantReads: () => number;
}

/** The reply at `index`, or the last one once the list is used up. */
function replyAt<T>(replies: readonly T[], index: number): T {
  const reply = replies[Math.min(index, replies.length - 1)];
  if (reply === undefined) throw new Error('No reply configured');
  return reply;
}

/** The server's name search: every profile when there is no `q`. */
function profilesMatching(profiles: readonly CostProfile[], q: string | null): CostProfile[] {
  if (q === null) return [...profiles];
  const term = foldSearchText(q);
  return profiles.filter((profile) => foldSearchText(profile.name).includes(term));
}

// Serves the variant route, the picker, the quick-cost writes, the attach and
// the single-profile read of the conflict dialog, and records every write.
function serveQuick(options: QuickServeOptions): QuickTraffic {
  const traffic: QuickTraffic = {
    puts: [],
    clears: [],
    attaches: [],
    profileSearches: [],
    variantReads: () => 0,
  };
  let variantReads = 0;
  traffic.variantReads = () => variantReads;
  const puts = options.puts ?? [SAVED];
  server.use(
    http.get(VARIANT_URL, async () => {
      const reply = replyAt(options.variant, variantReads);
      variantReads += 1;
      if (reply.gate !== undefined) await reply.gate;
      return HttpResponse.json(reply.body);
    }),
    http.get(ALL_PROFILES_URL, async ({ request }) => {
      const q = new URL(request.url).searchParams.get('q');
      traffic.profileSearches.push(q);
      const search = q === null ? undefined : options.searches?.[q];
      if (search?.gate !== undefined) await search.gate;
      return HttpResponse.json({
        data: search?.profiles ?? profilesMatching(options.profiles ?? [], q),
        meta: { nextCursor: null, hasMore: options.profilesHaveMore ?? false },
      });
    }),
    http.get(PROFILE_URL, () => HttpResponse.json(COGS_PROFILE)),
    http.put(QUICK_COSTS_URL, async ({ request }) => {
      traffic.puts.push(await request.json());
      const reply = replyAt(puts, traffic.puts.length - 1);
      if (reply.gate !== undefined) await reply.gate;
      return HttpResponse.json(reply.body, { status: reply.status });
    }),
    http.post(QUICK_CLEAR_URL, async ({ request }) => {
      traffic.clears.push(await request.json());
      return HttpResponse.json({ clearedVariantCount: 1 });
    }),
    http.post(ATTACH_URL, async ({ request }) => {
      traffic.attaches.push(await request.json());
      if (options.attachGate !== undefined) await options.attachGate;
      return HttpResponse.json({ attached: 1, changedVariantCount: 1 });
    }),
  );
  return traffic;
}

function renderPopover(
  props: Partial<Omit<CostCellPopoverProps, 'children'>> = {},
  queryClient?: QueryClient,
): ReturnType<typeof render> {
  return render(
    <CostCellPopover orgId={ORG_ID} variantId={VARIANT_ID} storeId={STORE_ID} {...props}>
      <button type="button">Open</button>
    </CostCellPopover>,
    queryClient === undefined ? {} : { queryClient },
  );
}

async function openPopover(user: ReturnType<typeof render>['user']): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: 'Open' }));
  return screen.findByRole('textbox', { name: tCostCell('purchaseInput') });
}

const purchaseInput = (): HTMLElement =>
  screen.getByRole('textbox', { name: tCostCell('purchaseInput') });
const vatSelect = (): HTMLElement => screen.getByRole('combobox', { name: tPopover('vatLabel') });
const totalRow = (): HTMLElement => screen.getByRole('group', { name: tPopover('total') });

async function expectTotal(amount: string): Promise<void> {
  await waitFor(() =>
    expect(within(totalRow()).getByText(formatCurrency(amount))).toBeInTheDocument(),
  );
}

function expectTotalSkeleton(oldAmount: string): void {
  expect(within(totalRow()).getByRole('status')).toBeInTheDocument();
  expect(within(totalRow()).queryByText(formatCurrency(oldAmount))).toBeNull();
}

async function pickVatRate(user: ReturnType<typeof render>['user'], label: string): Promise<void> {
  await user.click(vatSelect());
  await user.click(await screen.findByRole('option', { name: label }));
}

const QUICK_150 = { amountGross: '150.00', vatRate: 20 };

describe('CostCellPopover quick purchase form', () => {
  it('a quick-only variant shows its amount, its VAT rate and the clear button', async () => {
    serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
            defaultQuickVatRate: 20,
          }),
        },
      ],
    });
    const { user } = renderPopover();

    const input = await openPopover(user);

    // The saved amount is seeded with two decimals.
    expect(input).toHaveValue('150,00');
    expect(vatSelect()).toHaveTextContent(tVatRates('20'));
    expect(screen.getByRole('button', { name: tPopover('clearQuick') })).toBeInTheDocument();
    // It reads as costed: the backend total, not a dash for "no cost".
    await expectTotal('150.00');
    expect(within(totalRow()).queryByText(EM_DASH)).toBeNull();
  });

  it('lists a purchase cost profile and an extra expense profile under their own headings', async () => {
    serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [COGS_PROFILE, PACKAGING_PROFILE],
            currentCostTry: '35.00',
          }),
        },
      ],
    });
    const { user } = renderPopover();

    await openPopover(user);

    const purchase = screen.getByRole('region', { name: tPopover('sections.purchase') });
    const extras = screen.getByRole('region', { name: tPopover('sections.extras') });
    expect(await within(purchase).findByText('COGS Profil')).toBeInTheDocument();
    expect(within(purchase).queryByText('Paketleme')).toBeNull();
    expect(within(extras).getByText('Paketleme')).toBeInTheDocument();
    expect(within(extras).queryByText('COGS Profil')).toBeNull();
    // The purchase cost comes from the profile: the field starts empty with a hint.
    expect(purchaseInput()).toHaveValue('');
    expect(
      within(purchase).getByText(tPopover('purchaseFromProfileHint', { count: 1 })),
    ).toBeInTheDocument();
  });

  it('two purchase cost profiles: the hint speaks of the profiles below, in the plural', async () => {
    const SECOND_COGS = makeCostProfile({
      id: 'profile-uuid-003',
      name: 'Tedarik',
      type: CostProfileType.COGS,
      amountGross: '40.00',
    });
    serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [COGS_PROFILE, SECOND_COGS],
            currentCostTry: '70.00',
          }),
        },
      ],
    });
    const { user } = renderPopover();

    await openPopover(user);

    const purchase = screen.getByRole('region', { name: tPopover('sections.purchase') });
    expect(await within(purchase).findByText('Tedarik')).toBeInTheDocument();
    expect(
      within(purchase).getByText(tPopover('purchaseFromProfileHint', { count: 2 })),
    ).toBeInTheDocument();
    expect(
      within(purchase).queryByText(tPopover('purchaseFromProfileHint', { count: 1 })),
    ).toBeNull();
  });

  it('a variant without extra expenses says so in its section', async () => {
    serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
          }),
        },
      ],
    });
    const { user } = renderPopover();

    await openPopover(user);

    const extras = screen.getByRole('region', { name: tPopover('sections.extras') });
    expect(within(extras).getByText(tPopover('extrasEmpty'))).toBeInTheDocument();
  });

  it('shows the backend total, and a skeleton while the variant refetches', async () => {
    const refetch = hold();
    const response = makeVariantCostProfilesResponse({
      data: [PACKAGING_PROFILE],
      currentCostTry: '10.00',
    });
    serveQuick({ variant: [{ body: response }, { body: response, gate: refetch.promise }] });
    const queryClient = createTestQueryClient();
    const { user } = renderPopover({}, queryClient);

    await openPopover(user);
    await expectTotal('10.00');

    try {
      void queryClient.invalidateQueries({ queryKey: costsKeys.variantAttachments(VARIANT_ID) });
      await waitFor(() => expect(within(totalRow()).getByRole('status')).toBeInTheDocument());
      expectTotalSkeleton('10.00');
    } finally {
      refetch.release();
    }
    await expectTotal('10.00');
  });

  it('a variant without any cost shows a dash as its total', async () => {
    serveQuick({ variant: [{ body: makeVariantCostProfilesResponse() }] });
    const { user } = renderPopover();

    await openPopover(user);

    await waitFor(() => expect(within(totalRow()).getByText(EM_DASH)).toBeInTheDocument());
  });

  it('a failed read of the variant costs says so instead of reading as "no cost"', async () => {
    serveQuick({ variant: [{ body: makeVariantCostProfilesResponse() }] });
    server.use(
      http.get(VARIANT_URL, () =>
        HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 }),
      ),
    );
    const { user } = renderPopover();

    await user.click(screen.getByRole('button', { name: 'Open' }));

    expect(await screen.findByText(tPopover('loadError'))).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: tPopover('sections.purchase') })).toBeNull();
    expect(screen.queryByRole('region', { name: tPopover('sections.extras') })).toBeNull();
    expect(screen.queryByText(tPopover('extrasEmpty'))).toBeNull();
    expect(screen.queryByRole('group', { name: tPopover('total') })).toBeNull();
    expect(screen.queryByText(EM_DASH)).toBeNull();
  });

  it('after 150 + Enter the total is a skeleton, never the old total, until the refetch lands', async () => {
    const put = hold();
    const refetch = hold();
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [PACKAGING_PROFILE],
            currentCostTry: '10.00',
            defaultQuickVatRate: 20,
          }),
        },
        {
          body: makeVariantCostProfilesResponse({
            data: [PACKAGING_PROFILE],
            quickAmount: QUICK_150,
            currentCostTry: '160.00',
            defaultQuickVatRate: 20,
          }),
          gate: refetch.promise,
        },
      ],
      puts: [{ ...SAVED, gate: put.promise }],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);
    await expectTotal('10.00');

    try {
      await user.type(input, '150{Enter}');
      await waitFor(() => expect(traffic.puts).toHaveLength(1));
      expectTotalSkeleton('10.00');

      put.release();
      // The PUT has settled and the variant is being read again.
      await waitFor(() => expect(traffic.variantReads()).toBe(2));
      expectTotalSkeleton('10.00');
    } finally {
      put.release();
      refetch.release();
    }
    await expectTotal('160.00');
  });

  it('picking a profile: before the attach answers, the total is a skeleton', async () => {
    const attach = hold();
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({ data: [COGS_PROFILE], currentCostTry: '25.00' }),
        },
      ],
      profiles: [COGS_PROFILE, PACKAGING_PROFILE],
      attachGate: attach.promise,
    });
    const { user } = renderPopover();
    await openPopover(user);
    await expectTotal('25.00');

    try {
      await user.click(await screen.findByRole('option', { name: /Paketleme/ }));
      await waitFor(() => expect(traffic.attaches).toHaveLength(1));
      expectTotalSkeleton('25.00');
    } finally {
      attach.release();
    }
    await expectTotal('25.00');
  });

  it('150 + Enter sends the amount with the selected VAT rate', async () => {
    const traffic = serveQuick({
      variant: [{ body: makeVariantCostProfilesResponse({ defaultQuickVatRate: 20 }) }],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);

    await user.type(input, '150{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '150.00',
      vatRate: 20,
      detachPurchaseProfiles: false,
    });
  });

  it('without a quick amount the VAT select starts on the default rate', async () => {
    serveQuick({
      variant: [{ body: makeVariantCostProfilesResponse({ defaultQuickVatRate: 10 }) }],
    });
    const { user } = renderPopover();

    await openPopover(user);

    expect(vatSelect()).toHaveTextContent(tVatRates('10'));
  });

  it('with no known rate the VAT select is empty and Save asks for one', async () => {
    const traffic = serveQuick({ variant: [{ body: makeVariantCostProfilesResponse() }] });
    const { user } = renderPopover();
    const input = await openPopover(user);
    expect(vatSelect()).toHaveTextContent(tPopover('vatLabel'));

    await user.type(input, '150');
    await user.click(within(formOf(input)).getByRole('button', { name: tPopover('saveAmount') }));

    expect(screen.getByText(tPopover('vatRequired'))).toBeInTheDocument();
    expect(vatSelect()).toHaveAttribute('aria-invalid', 'true');
    expect(traffic.puts).toHaveLength(0);
  });

  it('a stored rate outside the standard list is shown and can be saved', async () => {
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: { amountGross: '150.00', vatRate: 9 },
            currentCostTry: '150.00',
          }),
        },
      ],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);
    const nineLabel = tPopover('vatOption', { rate: 9 });
    expect(vatSelect()).toHaveTextContent(nineLabel);

    await pickVatRate(user, nineLabel);
    await user.clear(input);
    await user.type(input, '175{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '175.00',
      vatRate: 9,
      detachPurchaseProfiles: false,
    });
  });

  it('a stored former 18% rate is shown as its own option, next to the current rates, and saved', async () => {
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: { amountGross: '150.00', vatRate: 18 },
            currentCostTry: '150.00',
          }),
        },
      ],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);
    const eighteenLabel = tPopover('vatOption', { rate: 18 });
    expect(vatSelect()).toHaveTextContent(eighteenLabel);

    await user.click(vatSelect());
    const options = within(await screen.findByRole('listbox')).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      tVatRates('0'),
      tVatRates('1'),
      tVatRates('10'),
      eighteenLabel,
      tVatRates('20'),
    ]);
    await user.click(screen.getByRole('option', { name: eighteenLabel }));
    await user.clear(input);
    await user.type(input, '175{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '175.00',
      vatRate: 18,
      detachPurchaseProfiles: false,
    });
  });

  it('changing only the VAT rate resends the amount; touching nothing sends nothing', async () => {
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
          }),
        },
      ],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);
    const save = within(formOf(input)).getByRole('button', { name: tPopover('saveAmount') });

    await user.click(input);
    await user.keyboard('{Enter}');
    await user.click(save);
    expect(traffic.puts).toHaveLength(0);

    await pickVatRate(user, tVatRates('10'));
    await user.click(save);

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '150.00',
      vatRate: 10,
      detachPurchaseProfiles: false,
    });
  });

  it('the saved quick amount retyped in any notation sends nothing; another amount sends', async () => {
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
          }),
        },
      ],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);

    await user.clear(input);
    await user.type(input, '150{Enter}');
    await user.clear(input);
    await user.type(input, '150,00{Enter}');
    expect(traffic.puts).toHaveLength(0);

    await user.clear(input);
    await user.type(input, '175{Enter}');

    // The only request is the new amount's.
    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '175.00',
      vatRate: 20,
      detachPurchaseProfiles: false,
    });
  });

  it('focusing the field selects the saved amount, so typing replaces it', async () => {
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: { amountGross: '90.00', vatRate: 20 },
            currentCostTry: '90.00',
          }),
        },
      ],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);
    expect(input).toHaveValue('90,00');

    await user.click(input);
    expect(input).toHaveProperty('selectionStart', 0);
    expect(input).toHaveProperty('selectionEnd', '90,00'.length);
    await user.keyboard('95{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '95.00',
      vatRate: 20,
      detachPurchaseProfiles: false,
    });
  });

  it('after a purchase cost profile attach, the old quick amount typed again is sent', async () => {
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
            defaultQuickVatRate: 20,
          }),
        },
        {
          // A read that still carries the quick amount the attach removed.
          body: makeVariantCostProfilesResponse({
            data: [COGS_PROFILE],
            quickAmount: QUICK_150,
            currentCostTry: '175.00',
            defaultQuickVatRate: 20,
          }),
        },
      ],
      profiles: [COGS_PROFILE],
    });
    const { user } = renderPopover();
    await openPopover(user);

    await user.click(await screen.findByRole('option', { name: /COGS Profil/ }));
    await waitFor(() => expect(traffic.attaches).toHaveLength(1));
    // The stale read has landed: the form holds its quick amount, the field starts empty.
    await expectTotal('175.00');
    expect(screen.getByRole('button', { name: tPopover('clearQuick') })).toBeInTheDocument();
    expect(purchaseInput()).toHaveValue('');

    await user.type(purchaseInput(), '150{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '150.00',
      vatRate: 20,
      detachPurchaseProfiles: false,
    });
  });

  it('a field error from the server shows inline and the popover stays open', async () => {
    const traffic = serveQuick({
      variant: [{ body: makeVariantCostProfilesResponse({ defaultQuickVatRate: 20 }) }],
      puts: [
        {
          status: 422,
          body: validationApiError([{ field: 'amountGross', code: 'AMOUNT_INVALID_FORMAT' }])
            .problem,
        },
      ],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);

    await user.type(input, '150{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(
      await screen.findByText(trMessages.costs.quickCost.errors.AMOUNT_INVALID_FORMAT),
    ).toBeInTheDocument();
    expect(purchaseInput()).toHaveValue('150');
    expect(
      screen.queryByRole('dialog', { name: tConflict('single.title', { count: 1 }) }),
    ).toBeNull();
  });

  it('reads a dot followed by two digits as the decimal', async () => {
    const traffic = serveQuick({
      variant: [{ body: makeVariantCostProfilesResponse({ defaultQuickVatRate: 20 }) }],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);

    await user.type(input, '12.50{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    expect(traffic.puts[0]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '12.50',
      vatRate: 20,
      detachPurchaseProfiles: false,
    });
  });

  it('refuses a misplaced dot and a minus sign; blur sends nothing and keeps the text', async () => {
    const traffic = serveQuick({
      variant: [{ body: makeVariantCostProfilesResponse({ defaultQuickVatRate: 20 }) }],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);

    await user.type(input, '1.25.0{Enter}');
    expect(screen.getByText(tPopover('amountInvalid'))).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'true');

    await user.clear(input);
    await user.type(input, '-150{Enter}');
    expect(screen.getByText(tPopover('amountInvalid'))).toBeInTheDocument();

    await user.clear(input);
    await user.type(input, '175');
    await user.tab();
    expect(input).toHaveValue('175');
    expect(traffic.puts).toHaveLength(0);
  });

  it('refuses a 13-digit barcode with the too-large message and sends nothing', async () => {
    const traffic = serveQuick({
      variant: [{ body: makeVariantCostProfilesResponse({ defaultQuickVatRate: 20 }) }],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);

    await user.type(input, '8690000000017{Enter}');

    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(input).toHaveAccessibleDescription(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(screen.getByRole('alert')).toHaveTextContent(tQuickErrors('AMOUNT_TOO_LARGE'));
    expect(traffic.puts).toHaveLength(0);
  });

  it('a 409 closes the popover and opens the conflict dialog with Cancel focused', async () => {
    serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [COGS_PROFILE],
            currentCostTry: '25.00',
            defaultQuickVatRate: 20,
          }),
        },
      ],
      puts: [CONFLICT],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);

    await user.type(input, '80,5{Enter}');

    const dialog = await screen.findByRole('dialog', {
      name: tConflict('single.title', { count: 1 }),
    });
    expect(screen.queryByRole('textbox', { name: tCostCell('purchaseInput') })).toBeNull();
    await waitFor(() =>
      expect(within(dialog).getByRole('button', { name: tCommon('cancel') })).toHaveFocus(),
    );
  });

  it('409, only this product, 422 VAT: the popover reopens and saves with detach, then asks again', async () => {
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [COGS_PROFILE],
            currentCostTry: '25.00',
            defaultQuickVatRate: 20,
          }),
        },
      ],
      puts: [CONFLICT, VAT_REQUIRED, SAVED],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);

    await user.type(input, '80,5{Enter}');
    const dialog = await screen.findByRole('dialog', {
      name: tConflict('single.title', { count: 1 }),
    });
    await user.click(within(dialog).getByRole('button', { name: tConflict('onlyThis') }));

    // The popover reopens with the typed amount (re-seeded with two decimals) and the VAT
    // select marked.
    const reopened = await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });
    expect(
      screen.queryByRole('dialog', { name: tConflict('single.title', { count: 1 }) }),
    ).toBeNull();
    expect(reopened).toHaveValue('80,50');
    expect(vatSelect()).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByText(tPopover('vatRequired'))).toBeInTheDocument();

    await pickVatRate(user, tVatRates('10'));
    await user.click(
      within(formOf(reopened)).getByRole('button', { name: tPopover('saveAmount') }),
    );

    await waitFor(() => expect(traffic.puts).toHaveLength(3));
    expect(traffic.puts[2]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '80.50',
      vatRate: 10,
      detachPurchaseProfiles: true,
    });
    expect(
      screen.queryByRole('dialog', { name: tConflict('single.title', { count: 1 }) }),
    ).toBeNull();

    // The carried answer covered that one save: the next save asks again.
    await user.clear(reopened);
    await user.type(reopened, '90{Enter}');
    await waitFor(() => expect(traffic.puts).toHaveLength(4));
    expect(traffic.puts[3]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '90.00',
      vatRate: 10,
      detachPurchaseProfiles: false,
    });

    // A later opening asks again too.
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('textbox', { name: tCostCell('purchaseInput') })).toBeNull(),
    );
    const later = await openPopover(user);
    await user.type(later, '95{Enter}');
    await waitFor(() => expect(traffic.puts).toHaveLength(5));
    expect(traffic.puts[4]).toMatchObject({
      amountGross: '95.00',
      detachPurchaseProfiles: false,
    });
  });

  it('closing the reopened popover without saving drops the carried detach answer', async () => {
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [COGS_PROFILE],
            currentCostTry: '25.00',
            defaultQuickVatRate: 20,
          }),
        },
      ],
      puts: [CONFLICT, VAT_REQUIRED, SAVED],
    });
    const { user } = renderPopover();
    const input = await openPopover(user);
    await user.type(input, '80,5{Enter}');
    const dialog = await screen.findByRole('dialog', {
      name: tConflict('single.title', { count: 1 }),
    });
    await user.click(within(dialog).getByRole('button', { name: tConflict('onlyThis') }));
    await screen.findByRole('textbox', { name: tCostCell('purchaseInput') });

    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('textbox', { name: tCostCell('purchaseInput') })).toBeNull(),
    );

    const fresh = await openPopover(user);
    // A fresh opening starts from the variant, not from the dropped draft.
    expect(fresh).toHaveValue('');
    await user.type(fresh, '90{Enter}');

    await waitFor(() => expect(traffic.puts).toHaveLength(3));
    expect(traffic.puts[2]).toEqual({
      target: VARIANT_TARGET,
      amountGross: '90.00',
      vatRate: 20,
      detachPurchaseProfiles: false,
    });
  });

  it('a purchase draft seeds the field and marks the VAT select', async () => {
    serveQuick({
      variant: [{ body: makeVariantCostProfilesResponse({ defaultQuickVatRate: 20 }) }],
    });
    const { user } = renderPopover({
      purchaseDraft: { amountGross: '80.50', vatRequired: true, detachedProfileIds: null },
    });

    const input = await openPopover(user);

    expect(input).toHaveValue('80,50');
    expect(vatSelect()).toHaveAttribute('aria-invalid', 'true');
    expect(vatSelect()).toHaveTextContent(tPopover('vatLabel'));
    expect(screen.getByText(tPopover('vatRequired'))).toBeInTheDocument();
  });

  it('Clear closes the popover and always asks first; confirming sends one clear', async () => {
    // The default preview answers zero orders: the confirmation still opens.
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
          }),
        },
      ],
    });
    const { user } = renderPopover();
    await openPopover(user);

    await user.click(screen.getByRole('button', { name: tPopover('clearQuick') }));

    expect(screen.queryByRole('textbox', { name: tCostCell('purchaseInput') })).toBeNull();
    const confirm = await screen.findByRole('alertdialog', { name: tClearConfirm('title') });
    expect(traffic.clears).toHaveLength(0);
    const confirmButton = within(confirm).getByRole('button', { name: tClearConfirm('confirm') });
    await waitFor(() => expect(confirmButton).toBeEnabled());
    await user.click(confirmButton);

    await waitFor(() => expect(traffic.clears).toHaveLength(1));
    expect(traffic.clears[0]).toEqual({ target: VARIANT_TARGET });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('Clear with a delayed preview: the confirm waits disabled; Cancel sends nothing', async () => {
    const preview = hold();
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
          }),
        },
      ],
    });
    server.use(
      http.post(IMPACT_URL, async () => {
        await preview.promise;
        return HttpResponse.json(ZERO_IMPACT);
      }),
    );
    const { user } = renderPopover();
    await openPopover(user);

    try {
      await user.click(screen.getByRole('button', { name: tPopover('clearQuick') }));
      const confirm = await screen.findByRole('alertdialog', { name: tClearConfirm('title') });
      expect(
        within(confirm).getByRole('button', { name: tClearConfirm('confirm') }),
      ).toBeDisabled();

      await user.click(within(confirm).getByRole('button', { name: tCommon('cancel') }));
      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    } finally {
      preview.release();
    }

    // Give the released preview time to land; nothing is cleared and nothing reopens.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(traffic.clears).toHaveLength(0);
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it('picking a purchase cost profile over a quick amount empties the field and drops Clear', async () => {
    const attach = hold();
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
            defaultQuickVatRate: 20,
          }),
        },
        {
          body: makeVariantCostProfilesResponse({
            data: [COGS_PROFILE],
            currentCostTry: '25.00',
            defaultQuickVatRate: 20,
          }),
        },
      ],
      profiles: [COGS_PROFILE],
      attachGate: attach.promise,
    });
    const { user } = renderPopover();
    const input = await openPopover(user);
    expect(input).toHaveValue('150,00');

    try {
      await user.click(await screen.findByRole('option', { name: /COGS Profil/ }));
      await waitFor(() => expect(traffic.attaches).toHaveLength(1));

      // Before the attach answers: the profile replaces the quick amount.
      await waitFor(() => expect(purchaseInput()).toHaveValue(''));
      const purchase = screen.getByRole('region', { name: tPopover('sections.purchase') });
      expect(
        within(purchase).getByText(tPopover('purchaseFromProfileHint', { count: 1 })),
      ).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: tPopover('clearQuick') })).toBeNull();
    } finally {
      attach.release();
    }
    await expectTotal('25.00');
    expect(purchaseInput()).toHaveValue('');
  });

  it('a failed purchase cost profile attach brings the quick amount back into the field', async () => {
    const attach = hold();
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
            defaultQuickVatRate: 20,
          }),
        },
      ],
      profiles: [COGS_PROFILE],
    });
    server.use(
      http.post(ATTACH_URL, async ({ request }) => {
        traffic.attaches.push(await request.json());
        await attach.promise;
        return HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 });
      }),
    );
    const { user } = renderPopover();
    expect(await openPopover(user)).toHaveValue('150,00');

    try {
      await user.click(await screen.findByRole('option', { name: /COGS Profil/ }));
      await waitFor(() => expect(traffic.attaches).toHaveLength(1));
      await waitFor(() => expect(purchaseInput()).toHaveValue(''));
    } finally {
      attach.release();
    }

    // The hook put the quick amount back in the cache: the form shows it again.
    await waitFor(() => expect(purchaseInput()).toHaveValue('150,00'));
    expect(screen.getByRole('button', { name: tPopover('clearQuick') })).toBeInTheDocument();
  });

  it('an attach that fails after a close and reopen also brings the quick amount back', async () => {
    const attach = hold();
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
            defaultQuickVatRate: 20,
          }),
        },
      ],
      profiles: [COGS_PROFILE],
    });
    server.use(
      http.post(ATTACH_URL, async ({ request }) => {
        traffic.attaches.push(await request.json());
        await attach.promise;
        return HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 });
      }),
    );
    const queryClient = createTestQueryClient();
    // Keeps the variant's cached costs (with the optimistic attach) across the close, as the
    // app's cache does, so the reopened form is seeded from the patched entry.
    queryClient.setQueryDefaults(costsKeys.variantAttachments(VARIANT_ID), {
      gcTime: Infinity,
      staleTime: Infinity,
    });
    const { user } = renderPopover({}, queryClient);
    await openPopover(user);

    try {
      await user.click(await screen.findByRole('option', { name: /COGS Profil/ }));
      await waitFor(() => expect(traffic.attaches).toHaveLength(1));
      await user.keyboard('{Escape}');
      await waitFor(() =>
        expect(screen.queryByRole('textbox', { name: tCostCell('purchaseInput') })).toBeNull(),
      );
      expect(await openPopover(user)).toHaveValue('');
    } finally {
      attach.release();
    }

    await waitFor(() => expect(purchaseInput()).toHaveValue('150,00'));
  });

  it('a reopening over a stale cache waits for the fresh read before seeding the form', async () => {
    const fresh = hold();
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
            defaultQuickVatRate: 20,
          }),
        },
        {
          // Another session changed the amount while the popover was closed.
          body: makeVariantCostProfilesResponse({
            quickAmount: { amountGross: '120.00', vatRate: 10 },
            currentCostTry: '120.00',
            defaultQuickVatRate: 10,
          }),
          gate: fresh.promise,
        },
      ],
    });
    const queryClient = createTestQueryClient();
    // Keeps the first read cached across the close (stale, so the reopening refetches).
    queryClient.setQueryDefaults(costsKeys.variantAttachments(VARIANT_ID), { gcTime: Infinity });
    const { user } = renderPopover({}, queryClient);
    expect(await openPopover(user)).toHaveValue('150,00');
    await user.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('textbox', { name: tCostCell('purchaseInput') })).toBeNull(),
    );

    await user.click(screen.getByRole('button', { name: 'Open' }));
    try {
      // The stale 150 is never offered for editing while the fresh read runs.
      await waitFor(() => expect(traffic.variantReads()).toBe(2));
      expect(await screen.findByRole('group', { name: tPopover('total') })).toBeInTheDocument();
      expect(screen.queryByRole('textbox', { name: tCostCell('purchaseInput') })).toBeNull();
    } finally {
      fresh.release();
    }

    expect(await screen.findByRole('textbox', { name: tCostCell('purchaseInput') })).toHaveValue(
      '120,00',
    );
  });

  it('the picker groups purchase cost and extra expense profiles; both attach', async () => {
    const SECOND_COGS = makeCostProfile({
      id: 'profile-uuid-003',
      name: 'Tedarik',
      type: CostProfileType.COGS,
      amountGross: '40.00',
    });
    const traffic = serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            quickAmount: QUICK_150,
            currentCostTry: '150.00',
          }),
        },
      ],
      profiles: [SECOND_COGS, PACKAGING_PROFILE],
    });
    const { user } = renderPopover();
    await openPopover(user);

    const purchaseGroup = await screen.findByRole('group', {
      name: tPopover('pickerPurchaseGroup'),
    });
    const extrasGroup = screen.getByRole('group', { name: tPopover('pickerExtrasGroup') });
    expect(within(purchaseGroup).getByRole('option', { name: /Tedarik/ })).toBeInTheDocument();
    expect(within(extrasGroup).getByRole('option', { name: /Paketleme/ })).toBeInTheDocument();

    await user.click(within(purchaseGroup).getByRole('option', { name: /Tedarik/ }));
    await waitFor(() => expect(traffic.attaches).toHaveLength(1));
    await user.click(await screen.findByRole('option', { name: /Paketleme/ }));
    await waitFor(() => expect(traffic.attaches).toHaveLength(2));

    expect(traffic.attaches).toEqual([
      { profileIds: ['profile-uuid-003'], variantIds: [VARIANT_ID] },
      { profileIds: ['profile-uuid-002'], variantIds: [VARIANT_ID] },
    ]);
  });

  it.each(['Enter', 'click'] as const)(
    'attaching a searched profile (%s) clears the search, so the rest of the list shows again',
    async (how) => {
      const SECOND_COGS = makeCostProfile({
        id: 'profile-uuid-003',
        name: 'Tedarik',
        type: CostProfileType.COGS,
        amountGross: '40.00',
      });
      const traffic = serveQuick({
        variant: [
          {
            body: makeVariantCostProfilesResponse({
              quickAmount: QUICK_150,
              currentCostTry: '150.00',
            }),
          },
        ],
        profiles: [SECOND_COGS, PACKAGING_PROFILE],
      });
      const { user } = renderPopover();
      await openPopover(user);

      const search = await screen.findByPlaceholderText(tPopover('searchPlaceholder'));
      await screen.findByRole('option', { name: /Paketleme/ });
      await user.type(search, 'Paket');
      // The server's answer: the row that was already listed stays and becomes pickable.
      await waitFor(() => expect(screen.queryByRole('option', { name: /Tedarik/ })).toBeNull());
      await waitFor(() =>
        expect(screen.getByRole('option', { name: /Paketleme/ })).not.toHaveAttribute(
          'aria-disabled',
          'true',
        ),
      );
      if (how === 'Enter') {
        await user.keyboard('{Enter}');
      } else {
        await user.click(screen.getByRole('option', { name: /Paketleme/ }));
      }
      await waitFor(() => expect(traffic.attaches).toHaveLength(1));

      expect(traffic.attaches[0]).toEqual({
        profileIds: ['profile-uuid-002'],
        variantIds: [VARIANT_ID],
      });
      expect(search).toHaveValue('');
      expect(await screen.findByRole('option', { name: /Tedarik/ })).toBeInTheDocument();
      expect(screen.queryByText(tPopover('noResults'))).toBeNull();
    },
  );

  describe('the picker searches on the server', () => {
    const TEDARIK = makeCostProfile({
      id: 'profile-uuid-003',
      name: 'Tedarik',
      type: CostProfileType.COGS,
      amountGross: '40.00',
    });
    const BAYRAK = makeCostProfile({
      id: 'profile-uuid-004',
      name: 'Bayrak 100x150',
      type: CostProfileType.COGS,
      amountGross: '55.00',
    });
    const searchBox = (): HTMLElement => screen.getByPlaceholderText(tPopover('searchPlaceholder'));

    it('typing sends the search to the list endpoint after the debounce and lists the answer', async () => {
      // The answer for "bayrak" comes only from the server: the store list does not hold it.
      const traffic = serveQuick({
        variant: [{ body: makeVariantCostProfilesResponse() }],
        profiles: [TEDARIK, PACKAGING_PROFILE],
        searches: { bayrak: { profiles: [BAYRAK] } },
      });
      const { user } = renderPopover();
      await openPopover(user);
      await screen.findByRole('option', { name: /Tedarik/ });

      await user.type(searchBox(), 'bayrak');

      expect(await screen.findByRole('option', { name: /Bayrak 100x150/ })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: /Tedarik/ })).toBeNull();
      expect(screen.queryByRole('option', { name: /Paketleme/ })).toBeNull();
      // One request without a search, then one for the settled text; none per keystroke.
      expect(traffic.profileSearches).toEqual([null, 'bayrak']);
    });

    it('the old results stay visible while a new search loads', async () => {
      const gate = hold();
      serveQuick({
        variant: [{ body: makeVariantCostProfilesResponse() }],
        profiles: [TEDARIK, PACKAGING_PROFILE],
        searches: { bayrak: { profiles: [BAYRAK], gate: gate.promise } },
      });
      const { user } = renderPopover();
      await openPopover(user);
      await screen.findByRole('option', { name: /Tedarik/ });

      // A longer text would be refused by the API, no name can match it.
      expect(searchBox()).toHaveAttribute('maxlength', '120');
      await user.type(searchBox(), 'bayrak');
      // Past the debounce, the request for "bayrak" is waiting for its answer.
      await waitFor(() =>
        expect(within(screen.getByRole('listbox')).getByRole('status')).toBeInTheDocument(),
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(screen.getByRole('option', { name: /Tedarik/ })).toBeInTheDocument();
      expect(screen.getByRole('option', { name: /Paketleme/ })).toBeInTheDocument();
      expect(screen.queryByText(tPopover('noResults'))).toBeNull();
      // No skeleton rows on top: they would push the listed rows out of view on every search.
      expect(within(screen.getByRole('listbox')).getByRole('status')).toBeEmptyDOMElement();

      gate.release();
      expect(await screen.findByRole('option', { name: /Bayrak 100x150/ })).toBeInTheDocument();
      expect(screen.queryByRole('option', { name: /Tedarik/ })).toBeNull();
    });

    it('selecting a searched profile attaches it and shows it in the attached list at once', async () => {
      const attachGate = hold();
      const traffic = serveQuick({
        variant: [{ body: makeVariantCostProfilesResponse() }],
        profiles: [TEDARIK],
        searches: { bayrak: { profiles: [BAYRAK] } },
        attachGate: attachGate.promise,
      });
      const { user } = renderPopover();
      await openPopover(user);
      await screen.findByRole('option', { name: /Tedarik/ });

      await user.type(searchBox(), 'bayrak');
      await user.click(await screen.findByRole('option', { name: /Bayrak 100x150/ }));

      await waitFor(() => expect(traffic.attaches).toHaveLength(1));
      expect(traffic.attaches[0]).toEqual({
        profileIds: ['profile-uuid-004'],
        variantIds: [VARIANT_ID],
      });
      // The attach is still unanswered: the row comes from the picked profile itself.
      expect(
        screen.getByRole('button', { name: removeLabel('Bayrak 100x150') }),
      ).toBeInTheDocument();
      attachGate.release();
    });

    it.each([true, false])(
      'a hint invites typing only when the first page is not the whole list (hasMore %s)',
      async (hasMore) => {
        serveQuick({
          variant: [{ body: makeVariantCostProfilesResponse() }],
          profiles: [TEDARIK],
          profilesHaveMore: hasMore,
        });
        const { user } = renderPopover();
        await openPopover(user);
        await screen.findByRole('option', { name: /Tedarik/ });

        if (hasMore) {
          expect(screen.getByText(tPopover('pickerMoreHint'))).toBeInTheDocument();
        } else {
          expect(screen.queryByText(tPopover('pickerMoreHint'))).toBeNull();
        }
      },
    );

    it('Enter pressed before the new results land attaches nothing', async () => {
      const gate = hold();
      const traffic = serveQuick({
        variant: [{ body: makeVariantCostProfilesResponse() }],
        profiles: [TEDARIK, PACKAGING_PROFILE],
        searches: { bayrak: { profiles: [BAYRAK], gate: gate.promise } },
      });
      const { user } = renderPopover();
      await openPopover(user);
      await screen.findByRole('option', { name: /Tedarik/ });

      await user.type(searchBox(), 'bayrak{Enter}');

      expect(screen.getByRole('option', { name: /Tedarik/ })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(screen.getByRole('option', { name: /Paketleme/ })).toHaveAttribute(
        'aria-disabled',
        'true',
      );
      expect(within(screen.getByRole('listbox')).getByRole('status')).toBeInTheDocument();
      // Past the debounce too, the old rows still cannot be picked.
      await waitFor(() => expect(traffic.profileSearches).toContain('bayrak'));
      await user.keyboard('{Enter}');
      expect(traffic.attaches).toHaveLength(0);

      gate.release();
      const bayrak = await screen.findByRole('option', { name: /Bayrak 100x150/ });
      await waitFor(() => expect(bayrak).toHaveAttribute('aria-selected', 'true'));
      await user.keyboard('{Enter}');

      await waitFor(() => expect(traffic.attaches).toHaveLength(1));
      expect(traffic.attaches[0]).toEqual({
        profileIds: ['profile-uuid-004'],
        variantIds: [VARIANT_ID],
      });
    });
  });

  it.each([
    ['newPurchaseProfile', CostProfileType.COGS, trMessages.costs.createDialog.purchaseTitle],
    ['newExtraProfile', CostProfileType.OTHER, trMessages.costs.createDialog.extraTitle],
  ] as const)(
    'the %s footer creates a profile of its type without a type select',
    async (footerKey, type, title) => {
      const created: unknown[] = [];
      serveQuick({ variant: [{ body: makeVariantCostProfilesResponse() }] });
      server.use(
        http.post(ALL_PROFILES_URL, async ({ request }) => {
          created.push(await request.json());
          return HttpResponse.json(makeCostProfile({ id: 'profile-uuid-009', type }), {
            status: 201,
          });
        }),
      );
      const { user } = renderPopover();
      await openPopover(user);

      await user.click(screen.getByRole('button', { name: tPopover(footerKey) }));

      const dialog = await screen.findByRole('dialog', { name: title });
      expect(within(dialog).queryByText(tCostForm('fields.type'))).toBeNull();
      await user.type(within(dialog).getByLabelText(tCostForm('fields.name')), 'Kutu');
      await user.type(within(dialog).getByLabelText(tCostForm('fields.amountGross')), '30,00');
      await pickFormVatRate(user, '20');
      await user.click(within(dialog).getByRole('button', { name: tCostForm('submit') }));

      await waitFor(() => expect(created).toHaveLength(1));
      expect(created[0]).toMatchObject({ type, name: 'Kutu', amountGross: '30.00', vatRate: 20 });
    },
  );

  describe('focus after a dialog the popover handed over to', () => {
    type User = ReturnType<typeof render>['user'];
    const openTrigger = (): HTMLElement => screen.getByRole('button', { name: 'Open' });

    async function openCreateDialog(user: User): Promise<HTMLElement> {
      await openPopover(user);
      await user.click(screen.getByRole('button', { name: tPopover('newExtraProfile') }));
      return screen.findByRole('dialog', { name: trMessages.costs.createDialog.extraTitle });
    }

    function serveCreate(status: 201 | 409): void {
      server.use(
        http.post(ALL_PROFILES_URL, () =>
          status === 201
            ? HttpResponse.json(makeCostProfile({ id: 'profile-uuid-009' }), { status })
            : HttpResponse.json(problemApiError(409, 'CONFLICT').problem, { status }),
        ),
      );
    }

    async function submitCreate(user: User, dialog: HTMLElement): Promise<void> {
      await user.type(within(dialog).getByLabelText(tCostForm('fields.name')), 'Kutu');
      await user.type(within(dialog).getByLabelText(tCostForm('fields.amountGross')), '30,00');
      await pickFormVatRate(user, '20');
      await user.click(within(dialog).getByRole('button', { name: tCostForm('submit') }));
    }

    const closeWithCancel = (user: User, dialog: HTMLElement): Promise<void> =>
      user.click(within(dialog).getByRole('button', { name: tCostForm('cancel') }));
    const closeWithEscape = (user: User): Promise<void> => user.keyboard('{Escape}');

    it.each([
      ['Cancel', closeWithCancel],
      ['Escape', closeWithEscape],
    ])(
      'closing the new profile dialog with %s hands the focus to the trigger',
      async (_how, close) => {
        serveQuick({ variant: [{ body: makeVariantCostProfilesResponse() }] });
        const { user } = renderPopover();
        const dialog = await openCreateDialog(user);

        await close(user, dialog);

        await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
        await waitFor(() => expect(openTrigger()).toHaveFocus());
      },
    );

    it('a created and attached profile hands the focus to the trigger', async () => {
      const traffic = serveQuick({ variant: [{ body: makeVariantCostProfilesResponse() }] });
      serveCreate(201);
      const { user } = renderPopover();
      const dialog = await openCreateDialog(user);

      await submitCreate(user, dialog);

      await waitFor(() => expect(traffic.attaches).toHaveLength(1));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(openTrigger()).toHaveFocus());
    });

    it('a refused create keeps the dialog open with the focus inside it', async () => {
      const traffic = serveQuick({ variant: [{ body: makeVariantCostProfilesResponse() }] });
      serveCreate(409);
      const { user } = renderPopover();
      const dialog = await openCreateDialog(user);

      await submitCreate(user, dialog);

      const submit = within(dialog).getByRole('button', { name: tCostForm('submit') });
      await waitFor(() => expect(submit).toBeEnabled());
      expect(dialog).toBeInTheDocument();
      expect(dialog.contains(document.activeElement)).toBe(true);
      expect(traffic.attaches).toHaveLength(0);
    });

    it.each([
      ['confirmed', () => tClearConfirm('confirm')],
      ['cancelled', () => tCommon('cancel')],
    ])('a quick clear confirm %s hands the focus to the trigger', async (_how, label) => {
      serveQuick({
        variant: [
          {
            body: makeVariantCostProfilesResponse({
              quickAmount: QUICK_150,
              currentCostTry: '150.00',
            }),
          },
        ],
      });
      const { user } = renderPopover();
      await openPopover(user);

      await user.click(screen.getByRole('button', { name: tPopover('clearQuick') }));
      const confirm = await screen.findByRole('alertdialog', { name: tClearConfirm('title') });
      const button = within(confirm).getByRole('button', { name: label() });
      await waitFor(() => expect(button).toBeEnabled());
      await user.click(button);

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() => expect(openTrigger()).toHaveFocus());
    });

    it('cancelling the conflict dialog hands the focus to the trigger', async () => {
      serveQuick({
        variant: [
          {
            body: makeVariantCostProfilesResponse({
              data: [COGS_PROFILE],
              currentCostTry: '25.00',
              defaultQuickVatRate: 20,
            }),
          },
        ],
        puts: [CONFLICT],
      });
      const { user } = renderPopover();
      const input = await openPopover(user);
      await user.type(input, '80,5{Enter}');

      const dialog = await screen.findByRole('dialog', {
        name: tConflict('single.title', { count: 1 }),
      });
      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(openTrigger()).toHaveFocus());
    });
  });

  describe('turning the quick amount into a profile', () => {
    const QUICK_VARIANT: VariantReply = {
      body: makeVariantCostProfilesResponse({
        quickAmount: QUICK_150,
        currentCostTry: '150.00',
        defaultQuickVatRate: 20,
      }),
    };
    const convertButton = (): HTMLElement =>
      screen.getByRole('button', { name: tPopover('convertToProfile') });
    const convertDialogName = { name: tConvert('title') };

    it('the convert button shows only when the variant has a quick amount', async () => {
      serveQuick({ variant: [QUICK_VARIANT] });
      const { user, unmount } = renderPopover();
      await openPopover(user);
      expect(convertButton()).toBeEnabled();
      expect(screen.queryByText(tPopover('convertSaveFirst'))).toBeNull();
      unmount();

      serveQuick({
        variant: [
          { body: makeVariantCostProfilesResponse({ data: [COGS_PROFILE], currentCostTry: '25' }) },
        ],
      });
      const withoutQuick = renderPopover();
      await openPopover(withoutQuick.user);
      expect(screen.queryByRole('button', { name: tPopover('convertToProfile') })).toBeNull();
    });

    it('is disabled while the typed amount is unsaved, and the save-first line describes it', async () => {
      const QUICK_175 = { amountGross: '175.00', vatRate: 20 };
      const traffic = serveQuick({
        variant: [
          QUICK_VARIANT,
          {
            body: makeVariantCostProfilesResponse({
              quickAmount: QUICK_175,
              currentCostTry: '175.00',
              defaultQuickVatRate: 20,
            }),
          },
        ],
      });
      const { user } = renderPopover();
      const input = await openPopover(user);
      expect(convertButton()).not.toHaveAttribute('aria-describedby');

      await user.clear(input);
      await user.type(input, '175');

      const line = screen.getByText(tPopover('convertSaveFirst'));
      expect(line).toBeVisible();
      expect(convertButton()).toBeDisabled();
      expect(line.id).not.toBe('');
      expect(convertButton()).toHaveAttribute('aria-describedby', line.id);

      await user.type(input, '{Enter}');
      await waitFor(() => expect(traffic.puts).toHaveLength(1));
      await waitFor(() => expect(convertButton()).toBeEnabled());
      expect(screen.queryByText(tPopover('convertSaveFirst'))).toBeNull();
      expect(convertButton()).not.toHaveAttribute('aria-describedby');
    });

    it('an unsaved VAT rate disables it too', async () => {
      serveQuick({ variant: [QUICK_VARIANT] });
      const { user } = renderPopover();
      await openPopover(user);

      await pickVatRate(user, tVatRates('10'));

      expect(convertButton()).toBeDisabled();
      expect(screen.getByText(tPopover('convertSaveFirst'))).toBeVisible();
    });

    it('closes the popover and opens the convert dialog with the saved amount', async () => {
      serveQuick({ variant: [QUICK_VARIANT] });
      const { user } = renderPopover();
      await openPopover(user);

      await user.click(convertButton());

      const dialog = await screen.findByRole('dialog', convertDialogName);
      expect(screen.queryByRole('textbox', { name: tCostCell('purchaseInput') })).toBeNull();
      expect(dialog).toHaveAccessibleDescription(
        tConvert('description', { amount: formatCurrency('150.00'), rate: 20 }),
      );
    });

    it('a converted amount is listed as a profile at the next opening', async () => {
      const converted = makeCostProfile({
        id: 'profile-uuid-010',
        organizationId: ORG_ID,
        storeId: STORE_ID,
        name: 'Flag 100x150',
        ...QUICK_150,
      });
      serveQuick({
        variant: [
          QUICK_VARIANT,
          {
            body: makeVariantCostProfilesResponse({ data: [converted], currentCostTry: '150.00' }),
          },
        ],
      });
      const converts: unknown[] = [];
      server.use(
        http.post(QUICK_CONVERT_URL, async ({ request }) => {
          converts.push(await request.json());
          return HttpResponse.json(converted);
        }),
      );
      const onChanged = vi.fn();
      const { user } = renderPopover({ onChanged });
      await openPopover(user);
      await user.click(convertButton());
      const dialog = await screen.findByRole('dialog', convertDialogName);

      await user.type(within(dialog).getByLabelText(tConvert('nameLabel')), 'Flag 100x150{Enter}');

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(converts).toEqual([{ variantId: VARIANT_ID, name: 'Flag 100x150' }]);
      expect(onChanged).toHaveBeenCalledTimes(1);
      await waitFor(() => expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus());

      await openPopover(user);
      const purchase = screen.getByRole('region', { name: tPopover('sections.purchase') });
      expect(await within(purchase).findByText('Flag 100x150')).toBeInTheDocument();
      expect(purchaseInput()).toHaveValue('');
      expect(screen.queryByRole('button', { name: tPopover('convertToProfile') })).toBeNull();
    });

    it('cancelling the convert dialog hands the focus to the trigger', async () => {
      serveQuick({ variant: [QUICK_VARIANT] });
      const { user } = renderPopover();
      await openPopover(user);
      await user.click(convertButton());
      const dialog = await screen.findByRole('dialog', convertDialogName);

      await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await waitFor(() => expect(screen.getByRole('button', { name: 'Open' })).toHaveFocus());
    });
  });

  it('uncontrolled use (no open prop) opens from its trigger', async () => {
    serveQuick({ variant: [{ body: makeVariantCostProfilesResponse() }] });
    const { user } = renderPopover();

    expect(screen.queryByRole('textbox', { name: tCostCell('purchaseInput') })).toBeNull();
    expect(await openPopover(user)).toBeInTheDocument();
  });

  it('a failed profile list shows a load error with a retry, not "no results"; retry loads it', async () => {
    serveQuick({ variant: [{ body: makeVariantCostProfilesResponse() }] });
    server.use(
      http.get(ALL_PROFILES_URL, () =>
        HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 }),
      ),
    );
    const { user } = renderPopover();
    await openPopover(user);

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent(tPopover('profilesLoadError'));
    expect(screen.queryByText(tPopover('noResults'))).toBeNull();
    // An alert with a button is not a valid child of the listbox.
    expect(screen.getByRole('listbox')).not.toContainElement(alert);

    server.use(
      http.get(ALL_PROFILES_URL, () =>
        HttpResponse.json({
          data: [PACKAGING_PROFILE],
          meta: { nextCursor: null, hasMore: false },
        }),
      ),
    );
    await user.click(within(alert).getByRole('button', { name: tCommon('retry') }));

    // The retry button leaves with the error row: the focus moves to the search box.
    expect(screen.getByPlaceholderText(tPopover('searchPlaceholder'))).toHaveFocus();
    expect(await screen.findByRole('option', { name: /Paketleme/ })).toBeInTheDocument();
    expect(screen.queryByText(tPopover('profilesLoadError'))).toBeNull();
  });

  it('a profile list paused offline shows the loading status, not "no results"', async () => {
    serveQuick({ variant: [{ body: makeVariantCostProfilesResponse() }] });
    const queryClient = createTestQueryClient();
    onlineManager.setOnline(false);
    try {
      const { user } = renderPopover({}, queryClient);
      await user.click(screen.getByRole('button', { name: 'Open' }));

      await screen.findByPlaceholderText(tPopover('searchPlaceholder'));
      const listbox = screen.getByRole('listbox');
      expect(within(listbox).getByRole('status')).toBeInTheDocument();
      expect(screen.queryByText(tPopover('noResults'))).toBeNull();
    } finally {
      // Cancels the paused reads first: back online they would resume and reach the next
      // test's handlers.
      queryClient.clear();
      onlineManager.setOnline(true);
    }
  });

  it('the profile list retry also answers Enter inside the picker', async () => {
    serveQuick({ variant: [{ body: makeVariantCostProfilesResponse() }] });
    let profileReads = 0;
    server.use(
      http.get(ALL_PROFILES_URL, () => {
        profileReads += 1;
        return HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 });
      }),
    );
    const { user } = renderPopover();
    await openPopover(user);

    const alert = await screen.findByRole('alert');
    within(alert)
      .getByRole('button', { name: tCommon('retry') })
      .focus();
    await user.keyboard('{Enter}');

    await waitFor(() => expect(profileReads).toBe(2));
    expect(screen.getByPlaceholderText(tPopover('searchPlaceholder'))).toHaveFocus();
  });
});

describe('CostCellPopover per-order expenses', () => {
  // Charged once per order: listed with the extra expenses, never in the unit total.
  const BAG = makeCostProfile({
    id: 'profile-uuid-004',
    organizationId: ORG_ID,
    storeId: STORE_ID,
    name: 'Shipping bag',
    type: CostProfileType.OTHER,
    chargeBasis: CostChargeBasis.PER_ORDER,
    amountGross: '4.00',
    vatRate: 20,
  });
  const oncePerOrder = tChargeBasis('PER_ORDER');

  const extrasSection = (): HTMLElement =>
    screen.getByRole('region', { name: tPopover('sections.extras') });
  const unitTotalRow = (): HTMLElement =>
    screen.getByRole('group', { name: tPopover('totalWithoutPerOrder') });
  const perOrderTotalRow = (): HTMLElement =>
    screen.getByRole('group', { name: tPopover('perOrderTotal') });

  /** The list row a profile name sits in. */
  function rowOf(name: string): HTMLElement {
    const row = within(extrasSection()).getByText(name).closest('li');
    if (row === null) throw new Error('The name is not inside a row');
    return row;
  }

  const QUICK_AND_BAG = makeVariantCostProfilesResponse({
    data: [BAG],
    quickAmount: QUICK_150,
    currentCostTry: '150.00',
    perOrderCostTry: '4.00',
    defaultQuickVatRate: 20,
  });

  it('a per-order row says once per order and shows its amount; a per-unit row does not', async () => {
    serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [PACKAGING_PROFILE, BAG],
            quickAmount: QUICK_150,
            currentCostTry: '160.00',
            perOrderCostTry: '4.00',
          }),
        },
      ],
    });
    const { user } = renderPopover();

    await openPopover(user);

    const note = within(rowOf(BAG.name)).getByText(oncePerOrder);
    // The note tells the two kinds of expense apart, so it wraps instead of being cut.
    expect(note).not.toHaveClass('truncate');
    expect(within(rowOf(BAG.name)).getByText(formatCurrency('4.00'))).toBeInTheDocument();
    expect(within(rowOf(PACKAGING_PROFILE.name)).queryByText(oncePerOrder)).toBeNull();
    // It keeps the actions of any other row.
    expect(
      within(rowOf(BAG.name)).getByRole('button', { name: removeLabel(BAG.name) }),
    ).toBeEnabled();
  });

  it('shows the unit total and the per-order total on two lines, and never their sum', async () => {
    serveQuick({ variant: [{ body: QUICK_AND_BAG }] });
    const { user } = renderPopover();

    await openPopover(user);

    await waitFor(() =>
      expect(within(unitTotalRow()).getByText(formatCurrency('150.00'))).toBeInTheDocument(),
    );
    expect(within(perOrderTotalRow()).getByText(formatCurrency('4.00'))).toBeInTheDocument();
    expect(screen.queryByText(formatCurrency('154.00'))).toBeNull();
    // The plain label would claim that the total holds every cost.
    expect(screen.queryByRole('group', { name: tPopover('total') })).toBeNull();
  });

  it('without a per-order expense the window shows one total under its plain label', async () => {
    serveQuick({
      variant: [
        {
          body: makeVariantCostProfilesResponse({
            data: [PACKAGING_PROFILE],
            quickAmount: QUICK_150,
            currentCostTry: '160.00',
          }),
        },
      ],
    });
    const { user } = renderPopover();

    await openPopover(user);

    await expectTotal('160.00');
    expect(screen.queryByRole('group', { name: tPopover('totalWithoutPerOrder') })).toBeNull();
    expect(screen.queryByRole('group', { name: tPopover('perOrderTotal') })).toBeNull();
    expect(screen.queryByText(oncePerOrder)).toBeNull();
    expect(rowOf(PACKAGING_PROFILE.name)).toHaveTextContent(
      `${PACKAGING_PROFILE.name}${formatCurrency('10.00')}`,
    );
  });

  it('with only a per-order expense the unit total is a dash', async () => {
    serveQuick({
      variant: [
        { body: makeVariantCostProfilesResponse({ data: [BAG], perOrderCostTry: '4.00' }) },
      ],
    });
    const { user } = renderPopover();

    await openPopover(user);

    await waitFor(() => expect(within(unitTotalRow()).getByText(EM_DASH)).toBeInTheDocument());
    expect(within(perOrderTotalRow()).getByText(formatCurrency('4.00'))).toBeInTheDocument();
  });

  it('a pending write hides both amounts', async () => {
    const attach = hold();
    const traffic = serveQuick({
      variant: [{ body: QUICK_AND_BAG }],
      profiles: [BAG, PACKAGING_PROFILE],
      attachGate: attach.promise,
    });
    const { user } = renderPopover();
    await openPopover(user);
    await waitFor(() =>
      expect(within(perOrderTotalRow()).getByText(formatCurrency('4.00'))).toBeInTheDocument(),
    );

    try {
      await user.click(await screen.findByRole('option', { name: /Paketleme/ }));
      await waitFor(() => expect(traffic.attaches).toHaveLength(1));
      expect(within(unitTotalRow()).getByRole('status')).toBeInTheDocument();
      expect(within(unitTotalRow()).queryByText(formatCurrency('150.00'))).toBeNull();
      expect(within(perOrderTotalRow()).getByRole('status')).toBeInTheDocument();
      expect(within(perOrderTotalRow()).queryByText(formatCurrency('4.00'))).toBeNull();
    } finally {
      attach.release();
    }
    await waitFor(() =>
      expect(within(perOrderTotalRow()).getByText(formatCurrency('4.00'))).toBeInTheDocument(),
    );
    expect(within(unitTotalRow()).getByText(formatCurrency('150.00'))).toBeInTheDocument();
  });

  it('a failed refetch after an amount edit shows neither total', async () => {
    serveQuick({ variant: [{ body: QUICK_AND_BAG }] });
    serveImpactKeepingBodies(ZERO_IMPACT);
    const { user } = renderPopover();
    await openPopover(user);
    await waitFor(() =>
      expect(within(perOrderTotalRow()).getByText(formatCurrency('4.00'))).toBeInTheDocument(),
    );
    server.use(
      http.patch(`${API}/cost-profiles/${BAG.id}`, () =>
        HttpResponse.json({ ...BAG, amountGross: '6.00' }),
      ),
      http.get(VARIANT_URL, () =>
        HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 }),
      ),
    );

    await user.click(
      screen.getByRole('button', { name: tPopover('editAmountLabel', { name: BAG.name }) }),
    );
    const input = screen.getByLabelText(tPopover('amountInputLabel'));
    await user.clear(input);
    await user.type(input, '6{Enter}');

    // The row already reads the saved amount, so a cached total would contradict it.
    await waitFor(() =>
      expect(within(rowOf(BAG.name)).getByText(formatCurrency('6.00'))).toBeInTheDocument(),
    );
    await waitFor(() => expect(within(totalRow()).getByText(EM_DASH)).toBeInTheDocument());
    expect(screen.queryByText(formatCurrency('150.00'))).toBeNull();
    expect(screen.queryByText(formatCurrency('4.00'))).toBeNull();
  });

  it('a per-order option in the picker says so; a per-unit one shows its name and amount only', async () => {
    serveQuick({
      variant: [{ body: makeVariantCostProfilesResponse() }],
      profiles: [PACKAGING_PROFILE, BAG],
    });
    const { user } = renderPopover();
    await openPopover(user);

    const bagOption = await screen.findByRole('option', { name: /Shipping bag/ });
    const note = within(bagOption).getByText(oncePerOrder);
    expect(note).not.toHaveClass('truncate');
    expect(within(bagOption).getByText(formatCurrency('4.00'))).toBeInTheDocument();
    expect(screen.getByRole('option', { name: /Paketleme/ })).toHaveTextContent(
      `${PACKAGING_PROFILE.name}${formatCurrency('10.00')}`,
    );
  });
});
