import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { CostCellPopover } from '@/features/costs/components/cost-cell-popover';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

import trMessages from '../../../../messages/tr.json';
import { render, screen, waitFor, within } from '../../../helpers/render';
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

// ─── Constants ───────────────────────────────────────────────────────────────

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const VARIANT_ID = 'variant-uuid-001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const TEST_API_BASE = 'http://localhost:3001';

// ─── Fixtures ────────────────────────────────────────────────────────────────

const attachedProfilesResponse = {
  data: [
    {
      id: 'profile-uuid-001',
      organizationId: ORG_ID,
      storeId: STORE_ID,
      name: 'COGS Profil',
      type: 'COGS',
      amountGross: '25.00',
      vatRate: 18,
      note: null,
      archivedAt: null,
      createdBy: null,
      updatedBy: null,
      createdAt: '2026-05-01T00:00:00Z',
      updatedAt: '2026-05-01T00:00:00Z',
    },
  ],
};

const allProfilesResponse = {
  data: [
    {
      id: 'profile-uuid-001',
      organizationId: ORG_ID,
      storeId: STORE_ID,
      name: 'COGS Profil',
      type: 'COGS',
      amountGross: '25.00',
      vatRate: 18,
      note: null,
      archivedAt: null,
      createdBy: null,
      updatedBy: null,
      createdAt: '2026-05-01T00:00:00Z',
      updatedAt: '2026-05-01T00:00:00Z',
    },
    {
      id: 'profile-uuid-002',
      organizationId: ORG_ID,
      storeId: STORE_ID,
      name: 'Paketleme',
      type: 'PACKAGING',
      amountGross: '10.00',
      vatRate: 18,
      note: null,
      archivedAt: null,
      createdBy: null,
      updatedBy: null,
      createdAt: '2026-05-01T00:00:00Z',
      updatedAt: '2026-05-01T00:00:00Z',
    },
  ],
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
      return HttpResponse.json({ detached: 1 });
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
        linkedProductCount: 0,
        otherProductCount: 0,
        sharedAcrossProducts: false,
        otherProducts: [],
      }),
    ),
  );
}

const PROFILE_URL = `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles/profile-uuid-001`;

const ZERO_IMPACT: TodayOrderImpact = {
  businessDate: '2026-01-01',
  changedOrderCount: 0,
  uncalculableOrderCount: 0,
  linkedProductCount: 0,
  otherProductCount: 0,
  sharedAcrossProducts: false,
  otherProducts: [],
};

// The profile is also used by another product; three of today's orders change.
const SHARED_IMPACT: TodayOrderImpact = {
  ...ZERO_IMPACT,
  changedOrderCount: 3,
  linkedProductCount: 2,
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
      return HttpResponse.json(attachedProfilesResponse.data[0]);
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

  it('clicking the "Yeni profil oluştur" footer closes popover and opens create dialog', async () => {
    server.use(
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        () => HttpResponse.json({ data: [] }),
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

    // The "+" is a PlusSignIcon; the footer label is products.costCell.popover.newProfile.
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Yeni profil oluştur' })).toBeInTheDocument();
    });

    await user.click(screen.getByRole('button', { name: 'Yeni profil oluştur' }));

    // Create dialog should open (title from costs.createDialog.title in tr.json)
    await waitFor(() => {
      expect(screen.getByText('Yeni maliyet profili')).toBeInTheDocument();
    });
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
          return HttpResponse.json({ detached: 1 });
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
          return HttpResponse.json({ attached: 1 });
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
          return HttpResponse.json({ detached: 1 });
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
      await user.click(screen.getByRole('button', { name: tPopover('newProfile') }));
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
        () => HttpResponse.json({ data: allProfilesResponse.data }),
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(allProfilesResponse),
      ),
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/detach`,
        async () => {
          detachCalls += 1;
          await detachHeld;
          return HttpResponse.json({ detached: 1 });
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

  it("shows how many of today's orders the edit reaches", async () => {
    serveProfilesCountingPatches();
    const { bodies: previewBodies } = serveImpactKeepingBodies({
      ...ZERO_IMPACT,
      changedOrderCount: 4,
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
    await user.click(screen.getByRole('button', { name: tPopover('saveAmount') }));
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
        return HttpResponse.json({ ...ZERO_IMPACT, changedOrderCount: 2, linkedProductCount: 1 });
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

  it('a profile linked only to sizes of one product saves without a dialog', async () => {
    const { bodies } = serveProfilesCountingPatches();
    serveImpactKeepingBodies({ ...ZERO_IMPACT, changedOrderCount: 2, linkedProductCount: 1 });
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
