import type { QueryClient } from '@tanstack/react-query';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { COST_WRITE_MAX_VARIANT_IDS } from '@pazarsync/utils';

import { Checkbox } from '@/components/ui/checkbox';
import { ProductsBulkCostActionBar } from '@/features/products/components/products-bulk-cost-action-bar';
import type { ProductRow } from '@/features/products/components/products-bulk-cost-action-bar.types';
import type { ApiError } from '@/lib/api-error';

import trMessages from '../../../../messages/tr.json';
import { problemApiError, validationApiError } from '../../../helpers/api-error';
import { hold } from '../../../helpers/hold';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { makeProductWithVariants, makeVariantSummary } from '../../../helpers/product-fixtures';
import {
  act,
  createTestQueryClient,
  render,
  screen,
  waitFor,
  within,
} from '../../../helpers/render';

// The sibling products-bulk-cost-action-bar.test.tsx mocks the cost hooks for
// the whole file; these tests need the real hooks so MSW can count requests.

const toastSuccess = vi.hoisted(() => vi.fn());
const toastInfo = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: toastSuccess, info: toastInfo, error: vi.fn() } }));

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
const tDesi = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.bulkDesi',
});
const tCostCell = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell',
});

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILE_ID = '00000000-0000-0000-0000-0000000000c1';
const VARIANT_IDS = [
  '00000000-0000-0000-0000-0000000000b1',
  '00000000-0000-0000-0000-0000000000b2',
];
const API = 'http://localhost:3001/v1';
const DETACH_URL = `${API}/organizations/${ORG_ID}/cost-profile-attachments/detach`;
const ATTACH_URL = `${API}/organizations/${ORG_ID}/cost-profile-attachments/attach`;
const REPLACE_URL = `${API}/organizations/${ORG_ID}/cost-profile-attachments/replace`;
const BULK_DESI_URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/products/variants/dimensional-weight`;
const PROFILES_URL = `${API}/organizations/${ORG_ID}/cost-profiles`;
const QUICK_COSTS_URL = `${API}/organizations/${ORG_ID}/quick-costs`;
const IMPACT_URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

const PROFILE = {
  id: PROFILE_ID,
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Packaging cost',
  type: 'OTHER',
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

function serveProfiles(): void {
  server.use(
    http.get(PROFILES_URL, () =>
      HttpResponse.json({ data: [PROFILE], meta: { nextCursor: null, hasMore: false } }),
    ),
  );
}

// Records every body POSTed to `url` and answers `answer`.
function capturePosts(url: string, answer: Record<string, unknown>): unknown[] {
  const bodies: unknown[] = [];
  server.use(
    http.post(url, async ({ request }) => {
      const body: unknown = await request.json();
      bodies.push(body);
      return HttpResponse.json(answer);
    }),
  );
  return bodies;
}

// Serves the store's profiles and records every detach body.
function serveProfilesCapturingDetaches(): unknown[] {
  serveProfiles();
  return capturePosts(DETACH_URL, {
    detached: VARIANT_IDS.length,
    changedVariantCount: VARIANT_IDS.length,
  });
}

// Removing the cost from the selection leaves four of today's orders without one.
const BARE_IMPACT = {
  businessDate: '2026-01-01',
  changedOrderCount: 4,
  uncalculableOrderCount: 4,
  recalculatedOrderCount: 0,
  linkedProductCount: 0,
  otherProductCount: 0,
  sharedAcrossProducts: false,
  otherProducts: [],
  linkedNotOnSaleVariantCount: 0,
};

// Removing the cost leaves every one of today's orders calculable: the detach runs at once.
const ZERO_IMPACT = {
  ...BARE_IMPACT,
  changedOrderCount: 1,
  uncalculableOrderCount: 0,
  recalculatedOrderCount: 1,
};

type ImpactAnswer = typeof BARE_IMPACT;

// Answers every today's-impact preview with `answer`; returns the preview bodies.
function serveImpact(answer: ImpactAnswer): unknown[] {
  return capturePosts(IMPACT_URL, answer);
}

// Answers the today's-impact preview with `answer` only once the test releases it.
function holdImpact(answer: ImpactAnswer): { release: () => void; previewCalls: () => number } {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  let calls = 0;
  server.use(
    http.post(IMPACT_URL, async () => {
      calls += 1;
      await held;
      return HttpResponse.json(answer);
    }),
  );
  return { release, previewCalls: () => calls };
}

/**
 * Waits until a released preview has reached the client (no query in flight),
 * then gives the code awaiting it a moment to act on it. A missing guard then
 * shows up however slow the runner is: the grace starts once the late answer
 * has landed, not when the test released it.
 */
async function previewLanded(queryClient: QueryClient): Promise<void> {
  await waitFor(() => expect(queryClient.isFetching()).toBe(0));
  await new Promise((resolve) => setTimeout(resolve, 20));
}

/**
 * Renders the bar over the selected products (the two of SELECTED_ROWS unless
 * `rows` says otherwise). `dropSelection` rerenders it with none, as the table
 * does on a new page or a browser Back while a dialog is open (the open modal
 * makes the page itself inert to an outside click).
 */
function renderBar(rows: ProductRow[] = SELECTED_ROWS): {
  user: ReturnType<typeof render>['user'];
  onClearSelection: ReturnType<typeof vi.fn>;
  dropSelection: () => void;
  queryClient: QueryClient;
} {
  const queryClient = createTestQueryClient();
  const onClearSelection = vi.fn();
  const bar = (rows: ProductRow[]): React.ReactElement => (
    <ProductsBulkCostActionBar
      orgId={ORG_ID}
      storeId={STORE_ID}
      selectedRows={rows}
      onClearSelection={onClearSelection}
    />
  );
  const { user, rerender } = render(bar(rows), { queryClient });
  return { user, onClearSelection, dropSelection: () => rerender(bar([])), queryClient };
}

// Opens the bulk detach picker and picks the profile.
async function pickProfileToDetach(): Promise<{
  user: ReturnType<typeof render>['user'];
  onClearSelection: ReturnType<typeof vi.fn>;
  queryClient: QueryClient;
}> {
  const { user, onClearSelection, queryClient } = renderBar();
  await user.click(screen.getByRole('button', { name: tBulk('detach') }));
  await user.click(
    await screen.findByRole('button', { name: new RegExp(tBulk('detachDialog.placeholder')) }),
  );
  await user.click(await screen.findByText(PROFILE.name));
  return { user, onClearSelection, queryClient };
}

describe('ProductsBulkCostActionBar bulk detach', () => {
  beforeEach(() => toastSuccess.mockClear());

  it("bulk detach asks first when today's orders become not calculable", async () => {
    const bodies = serveProfilesCapturingDetaches();
    serveImpact(BARE_IMPACT);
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
    serveImpact(BARE_IMPACT);
    const { user, onClearSelection } = await pickProfileToDetach();

    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(bodies).toEqual([]);
    expect(onClearSelection).not.toHaveBeenCalled();
  });

  it.each([
    ['writes nothing', ZERO_IMPACT],
    ['opens no impact dialog', BARE_IMPACT],
  ])('closing the picker while the detach is being checked %s', async (_outcome, answer) => {
    // Without the drop, a held "nothing to ask" answer detaches once it lands,
    // and a held "ask first" answer pops the impact dialog out of nowhere.
    const bodies = serveProfilesCapturingDetaches();
    const preview = holdImpact(answer);
    const { user, onClearSelection, queryClient } = await pickProfileToDetach();
    await waitFor(() => expect(preview.previewCalls()).toBe(1));

    try {
      // One Escape closes the picker: the combobox closed its list on select.
      await user.keyboard('{Escape}');
      // The open modal hides the bar from the accessibility tree until it closes.
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      // The dropped check no longer holds the bar busy.
      expect(screen.getByRole('button', { name: tBulk('clearSelection') })).toBeEnabled();
    } finally {
      preview.release();
    }

    await previewLanded(queryClient);
    expect(bodies).toEqual([]);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('a dropped detach leaves a dialog reopened meanwhile open', async () => {
    const bodies = serveProfilesCapturingDetaches();
    const preview = holdImpact(ZERO_IMPACT);
    const { user, queryClient } = await pickProfileToDetach();
    await waitFor(() => expect(preview.previewCalls()).toBe(1));

    try {
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      // Reopened before the dropped preview lands.
      await user.click(screen.getByRole('button', { name: tBulk('detach') }));
      await screen.findByRole('dialog', { name: tBulk('detachDialog.title') });
    } finally {
      preview.release();
    }

    // The late answer leaves the picker open.
    await previewLanded(queryClient);
    const dialog = screen.getByRole('dialog', { name: tBulk('detachDialog.title') });
    expect(
      within(dialog).getByRole('button', {
        name: new RegExp(tBulk('detachDialog.placeholder')),
      }),
    ).toBeEnabled();
    expect(bodies).toEqual([]);
  });
});

describe('ProductsBulkCostActionBar keeps the selection a dialog was opened with', () => {
  // The table clears the selection on a new page, search, filter, tab or store; a
  // dialog still open must not then count, preview or write an empty list.

  it('attach writes the opened selection', async () => {
    serveProfiles();
    const bodies = capturePosts(ATTACH_URL, {
      attached: VARIANT_IDS.length,
      updated: 0,
      changedVariantCount: VARIANT_IDS.length,
      bufferEntriesPromoted: 0,
    });
    const { user, dropSelection } = renderBar();

    await user.click(screen.getByRole('button', { name: tBulk('attach') }));
    await screen.findByRole('dialog', { name: tBulk('attachDialog.title') });
    dropSelection();
    await user.click(
      await screen.findByRole('button', { name: new RegExp(tBulk('attachDialog.placeholder')) }),
    );
    await user.click(await screen.findByText(PROFILE.name));

    await waitFor(() =>
      expect(bodies).toEqual([{ profileIds: [PROFILE_ID], variantIds: VARIANT_IDS }]),
    );
  });

  it('detach previews and writes the opened selection', async () => {
    const bodies = serveProfilesCapturingDetaches();
    const previews = serveImpact(ZERO_IMPACT);
    const { user, dropSelection } = renderBar();

    await user.click(screen.getByRole('button', { name: tBulk('detach') }));
    await screen.findByRole('dialog', { name: tBulk('detachDialog.title') });
    dropSelection();
    await user.click(
      await screen.findByRole('button', { name: new RegExp(tBulk('detachDialog.placeholder')) }),
    );
    await user.click(await screen.findByText(PROFILE.name));

    await waitFor(() =>
      expect(bodies).toEqual([{ profileIds: [PROFILE_ID], variantIds: VARIANT_IDS }]),
    );
    expect(previews).toEqual([
      { kind: 'COST_DETACH', profileIds: [PROFILE_ID], variantIds: VARIANT_IDS },
    ]);
  });

  it('replace counts and writes the opened selection', async () => {
    serveProfiles();
    const bodies = capturePosts(REPLACE_URL, {
      variantsAffected: VARIANT_IDS.length,
      changedVariantCount: VARIANT_IDS.length,
      finalProfilesPerVariant: 1,
      bufferEntriesPromoted: 0,
    });
    const { user, dropSelection } = renderBar();

    await user.click(screen.getByRole('button', { name: tBulk('replace') }));
    await screen.findByRole('dialog', { name: tBulk('replaceDialog.title') });
    dropSelection();
    await user.click(
      await screen.findByRole('button', { name: new RegExp(tBulk('replaceDialog.placeholder')) }),
    );
    await user.click(await screen.findByText(PROFILE.name));

    const confirm = await screen.findByRole('alertdialog');
    expect(
      within(confirm).getByText(
        tBulk('replaceConfirm.description', { count: VARIANT_IDS.length, name: PROFILE.name }),
      ),
    ).toBeInTheDocument();
    await user.click(
      within(confirm).getByRole('button', { name: tBulk('replaceConfirm.confirm') }),
    );

    await waitFor(() =>
      expect(bodies).toEqual([{ profileIds: [PROFILE_ID], variantIds: VARIANT_IDS }]),
    );
  });

  it('desi counts and writes the opened selection', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.patch(BULK_DESI_URL, async ({ request }) => {
        const body: unknown = await request.json();
        bodies.push(body);
        return HttpResponse.json({ updated: VARIANT_IDS.length });
      }),
    );
    const { user, dropSelection } = renderBar();

    await user.click(screen.getByRole('button', { name: tDesi('actionLabel') }));
    await screen.findByRole('dialog', { name: tDesi('title') });
    dropSelection();
    const dialog = screen.getByRole('dialog', { name: tDesi('title') });
    expect(
      within(dialog).getByText(tDesi('description', { count: VARIANT_IDS.length })),
    ).toBeInTheDocument();
    await user.type(within(dialog).getByLabelText(tDesi('fieldLabel')), '2');
    await user.click(
      within(dialog).getByRole('button', {
        name: tDesi('apply', { count: VARIANT_IDS.length }),
      }),
    );

    await waitFor(() =>
      expect(bodies).toEqual([{ variantIds: VARIANT_IDS, dimensionalWeight: '2' }]),
    );
  });
});

describe('ProductsBulkCostActionBar toasts what the server changed', () => {
  // Two variants are selected; the toast counts the variants the server says the
  // write changed, and a write that changed nothing gets its own note.
  beforeEach(() => {
    toastSuccess.mockClear();
    toastInfo.mockClear();
  });

  type WriteAction = 'attach' | 'detach' | 'replace';

  const WRITES = {
    attach: {
      url: ATTACH_URL,
      placeholder: 'attachDialog.placeholder',
      unchanged: 'toast.attachUnchanged',
      answer: (count: number) => ({
        attached: count,
        updated: 0,
        changedVariantCount: count,
        bufferEntriesPromoted: 0,
      }),
    },
    detach: {
      url: DETACH_URL,
      placeholder: 'detachDialog.placeholder',
      unchanged: 'toast.detachUnchanged',
      answer: (count: number) => ({ detached: count, changedVariantCount: count }),
    },
    replace: {
      url: REPLACE_URL,
      placeholder: 'replaceDialog.placeholder',
      unchanged: 'toast.replaceUnchanged',
      answer: (count: number) => ({
        variantsAffected: count,
        changedVariantCount: count,
        finalProfilesPerVariant: 1,
        bufferEntriesPromoted: 0,
      }),
    },
  } as const;

  // Runs `action` on the two selected variants through the bar; the server
  // answers that `changedVariantCount` of them changed. The detach preview finds
  // no order to ask about, so the detach runs at once.
  async function writeThroughBar(
    action: WriteAction,
    changedVariantCount: number,
  ): Promise<{ onClearSelection: ReturnType<typeof vi.fn> }> {
    serveProfiles();
    if (action === 'detach') serveImpact(ZERO_IMPACT);
    const bodies = capturePosts(WRITES[action].url, WRITES[action].answer(changedVariantCount));
    const { user, onClearSelection } = renderBar();

    await user.click(screen.getByRole('button', { name: tBulk(action) }));
    await user.click(
      await screen.findByRole('button', { name: new RegExp(tBulk(WRITES[action].placeholder)) }),
    );
    await user.click(await screen.findByText(PROFILE.name));
    if (action === 'replace') {
      const confirm = await screen.findByRole('alertdialog');
      await user.click(
        within(confirm).getByRole('button', { name: tBulk('replaceConfirm.confirm') }),
      );
    }

    await waitFor(() =>
      expect(bodies).toEqual([{ profileIds: [PROFILE_ID], variantIds: VARIANT_IDS }]),
    );
    return { onClearSelection };
  }

  it('attach toasts the server count, not the selection', async () => {
    const { onClearSelection } = await writeThroughBar('attach', 1);

    await waitFor(() => expect(onClearSelection).toHaveBeenCalledTimes(1));
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(tBulk('toast.attached', { count: 1 }));
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('detach toasts the server count', async () => {
    const { onClearSelection } = await writeThroughBar('detach', 1);

    await waitFor(() => expect(onClearSelection).toHaveBeenCalledTimes(1));
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(tBulk('toast.detached', { count: 1 }));
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it('replace toasts the server count', async () => {
    const { onClearSelection } = await writeThroughBar('replace', 1);

    await waitFor(() => expect(onClearSelection).toHaveBeenCalledTimes(1));
    expect(toastSuccess).toHaveBeenCalledTimes(1);
    expect(toastSuccess).toHaveBeenCalledWith(tBulk('toast.replaced', { count: 1 }));
    expect(toastInfo).not.toHaveBeenCalled();
  });

  it.each(['attach', 'detach', 'replace'] as const)(
    '%s that changed nothing shows the unchanged note and still clears the selection',
    async (action) => {
      const { onClearSelection } = await writeThroughBar(action, 0);

      await waitFor(() => expect(onClearSelection).toHaveBeenCalledTimes(1));
      expect(toastInfo).toHaveBeenCalledTimes(1);
      expect(toastInfo).toHaveBeenCalledWith(tBulk(WRITES[action].unchanged));
      expect(toastSuccess).not.toHaveBeenCalled();
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(screen.queryByRole('alertdialog')).toBeNull();
    },
  );
});

describe('ProductsBulkCostActionBar bulk desi', () => {
  it('a desi save dismissed mid-flight opens no other dialog until it lands, then attach opens and writes', async () => {
    // Holds the bulk desi PATCH until the test releases it.
    let release = (): void => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const desiBodies: unknown[] = [];
    server.use(
      http.patch(BULK_DESI_URL, async ({ request }) => {
        const body: unknown = await request.json();
        desiBodies.push(body);
        await held;
        return HttpResponse.json({ updated: VARIANT_IDS.length });
      }),
    );
    serveProfiles();
    const attachBodies = capturePosts(ATTACH_URL, {
      attached: VARIANT_IDS.length,
      updated: 0,
      changedVariantCount: VARIANT_IDS.length,
      bufferEntriesPromoted: 0,
    });
    const { user, onClearSelection } = renderBar();

    await user.click(screen.getByRole('button', { name: tDesi('actionLabel') }));
    const desiDialog = await screen.findByRole('dialog', { name: tDesi('title') });
    await user.type(within(desiDialog).getByLabelText(tDesi('fieldLabel')), '2');
    await user.click(
      within(desiDialog).getByRole('button', {
        name: tDesi('apply', { count: VARIANT_IDS.length }),
      }),
    );
    await waitFor(() => expect(desiBodies).toHaveLength(1));

    try {
      // Dismissed while the save is in flight: the bar stays busy and opens no other dialog.
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      const busyAttachAction = screen.getByRole('button', { name: tBulk('attach') });
      expect(busyAttachAction).toBeDisabled();
      await user.click(busyAttachAction);
      expect(screen.queryByRole('dialog')).toBeNull();
    } finally {
      release();
    }

    // The late save runs its dialog's close path (it clears the selection)...
    await waitFor(() => expect(onClearSelection).toHaveBeenCalledTimes(1));
    // ...and frees the bar: the attach dialog opens and still writes.
    const attachAction = screen.getByRole('button', { name: tBulk('attach') });
    await waitFor(() => expect(attachAction).toBeEnabled());
    await user.click(attachAction);
    const attachDialog = await screen.findByRole('dialog', { name: tBulk('attachDialog.title') });
    await user.click(
      within(attachDialog).getByRole('button', {
        name: new RegExp(tBulk('attachDialog.placeholder')),
      }),
    );
    await user.click(await screen.findByText(PROFILE.name));

    await waitFor(() =>
      expect(attachBodies).toEqual([{ profileIds: [PROFILE_ID], variantIds: VARIANT_IDS }]),
    );
  });
});

describe('ProductsBulkCostActionBar write purchase cost', () => {
  interface QuickTraffic {
    /** Reads of the store's profile list (the attach, detach and replace pickers). */
    profileListReads: number;
    /** Every today's-impact preview body. */
    previews: unknown[];
    puts: unknown[];
  }

  // Serves the quick-cost write, the today's-impact preview and the profile list, recording
  // every request.
  function serveQuickCost(): QuickTraffic {
    const traffic: QuickTraffic = { profileListReads: 0, previews: [], puts: [] };
    server.use(
      http.get(PROFILES_URL, () => {
        traffic.profileListReads += 1;
        return HttpResponse.json({ data: [PROFILE], meta: { nextCursor: null, hasMore: false } });
      }),
      http.post(IMPACT_URL, async ({ request }) => {
        traffic.previews.push(await request.json());
        return HttpResponse.json({
          businessDate: '2026-01-01',
          changedOrderCount: 3,
          uncalculableOrderCount: 0,
          recalculatedOrderCount: 3,
          linkedProductCount: 0,
          linkedVariantCount: 0,
          linkedNotOnSaleVariantCount: 0,
          otherProductCount: 0,
          sharedAcrossProducts: false,
          otherProducts: [],
        });
      }),
      http.put(QUICK_COSTS_URL, async ({ request }) => {
        traffic.puts.push(await request.json());
        return HttpResponse.json({ changedVariantCount: 2, bufferEntriesPromoted: 0 });
      }),
    );
    return traffic;
  }

  /** Holds the selection the way the products table does: a clear empties it. */
  function SelectionHarness(): React.ReactElement {
    const [rows, setRows] = React.useState<ProductRow[]>(SELECTED_ROWS);
    return (
      <ProductsBulkCostActionBar
        orgId={ORG_ID}
        storeId={STORE_ID}
        selectedRows={rows}
        onClearSelection={() => setRows([])}
      />
    );
  }

  const quickDialog = (): Promise<HTMLElement> =>
    screen.findByRole('dialog', {
      name: tBulk('quick.title', { count: VARIANT_IDS.length }),
    });

  it('opening the write purchase cost dialog reads no profile list', async () => {
    const traffic = serveQuickCost();
    const { user } = render(<SelectionHarness />);

    await user.click(screen.getByRole('button', { name: tBulk('quick.action') }));
    await quickDialog();
    // The note's preview is asked on the same open; once it has arrived, so would a list read.
    await waitFor(() => expect(traffic.previews).toHaveLength(1));

    expect(traffic.profileListReads).toBe(0);
  });

  it('after a successful write the closing dialog previews no empty selection', async () => {
    const traffic = serveQuickCost();
    const { user } = render(<SelectionHarness />);

    await user.click(screen.getByRole('button', { name: tBulk('quick.action') }));
    const dialog = await quickDialog();
    await user.type(
      within(dialog).getByRole('textbox', { name: tCostCell('purchaseInput') }),
      '150{Enter}',
    );

    await waitFor(() => expect(traffic.puts).toHaveLength(1));
    await waitFor(() => expect(toastSuccess).toHaveBeenCalled());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // The note's first read and its refresh after the write both name the selection; the
    // cleared selection never reaches the closing dialog's note.
    expect(traffic.previews.length).toBeGreaterThan(0);
    for (const body of traffic.previews) {
      expect(body).toEqual({ kind: 'QUICK_COST_SET', variantIds: VARIANT_IDS });
    }
  });
});

describe('ProductsBulkCostActionBar variant limit', () => {
  // A selection is one page, but each selected parent row
  // expands to all its variants, so one page can pass the cost write cap.

  /** A selected parent row whose product carries `variantCount` variants. */
  function bigParentRow(index: number, variantCount: number): ProductRow {
    return {
      kind: 'parent',
      product: makeProductWithVariants({
        id: `00000000-0000-0000-0000-0000000000e${String(index)}`,
        variants: Array.from({ length: variantCount }, (_, i) =>
          makeVariantSummary({
            id: `00000000-0000-0000-000${String(index)}-${i.toString(16).padStart(12, '0')}`,
          }),
        ),
      }),
    };
  }

  // Every URL a picker could reach: its profile list, the writes and the preview.
  function captureCostTraffic(): () => number {
    const profileLists = { count: 0 };
    server.use(
      http.get(PROFILES_URL, () => {
        profileLists.count += 1;
        return HttpResponse.json({ data: [PROFILE], meta: { nextCursor: null, hasMore: false } });
      }),
    );
    const attaches = capturePosts(ATTACH_URL, {
      attached: 0,
      updated: 0,
      changedVariantCount: 0,
      bufferEntriesPromoted: 0,
    });
    const detaches = capturePosts(DETACH_URL, { detached: 0, changedVariantCount: 0 });
    const replaces = capturePosts(REPLACE_URL, {
      variantsAffected: 0,
      changedVariantCount: 0,
      finalProfilesPerVariant: 1,
      bufferEntriesPromoted: 0,
    });
    const previews = serveImpact(ZERO_IMPACT);
    return () =>
      profileLists.count + attaches.length + detaches.length + replaces.length + previews.length;
  }

  const PICKERS = {
    attach: {
      title: 'attachDialog.title',
      placeholder: 'attachDialog.placeholder',
      search: 'attachDialog.search',
    },
    detach: {
      title: 'detachDialog.title',
      placeholder: 'detachDialog.placeholder',
      search: 'detachDialog.search',
    },
    replace: {
      title: 'replaceDialog.title',
      placeholder: 'replaceDialog.placeholder',
      search: 'replaceDialog.search',
    },
  } as const;

  it.each(['attach', 'detach', 'replace'] as const)(
    '%s refuses a selection over the cap and sends nothing',
    async (action) => {
      const requests = captureCostTraffic();
      const rows = [bigParentRow(1, 250), bigParentRow(2, 251)];
      const { user, onClearSelection, queryClient } = renderBar(rows);

      await user.click(screen.getByRole('button', { name: tBulk(action) }));
      const dialog = await screen.findByRole('dialog', { name: tBulk(PICKERS[action].title) });

      expect(
        within(dialog).getByText(
          tBulk('tooMany', { count: 250 + 251, max: COST_WRITE_MAX_VARIANT_IDS }),
        ),
      ).toBeInTheDocument();
      const trigger = within(dialog).getByRole('button', {
        name: new RegExp(tBulk(PICKERS[action].placeholder)),
      });
      expect(trigger).toBeDisabled();

      await user.click(trigger);
      // Let any request that slipped through land before counting.
      await previewLanded(queryClient);
      // A picker that still opened would show its search field.
      expect(screen.queryByPlaceholderText(tBulk(PICKERS[action].search))).toBeNull();
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(requests()).toBe(0);
      expect(onClearSelection).not.toHaveBeenCalled();
    },
  );

  it.each(['attach', 'detach', 'replace'] as const)(
    '%s accepts a selection exactly at the cap',
    async (action) => {
      captureCostTraffic();
      const rows = [bigParentRow(1, 250), bigParentRow(2, 250)];
      const { user } = renderBar(rows);

      await user.click(screen.getByRole('button', { name: tBulk(action) }));
      const dialog = await screen.findByRole('dialog', { name: tBulk(PICKERS[action].title) });

      expect(
        within(dialog).queryByText(
          tBulk('tooMany', {
            count: COST_WRITE_MAX_VARIANT_IDS,
            max: COST_WRITE_MAX_VARIANT_IDS,
          }),
        ),
      ).toBeNull();
      expect(
        within(dialog).getByRole('button', {
          name: new RegExp(tBulk(PICKERS[action].placeholder)),
        }),
      ).toBeEnabled();
    },
  );
});

describe('ProductsBulkCostActionBar focus after a picker, a confirm or a write', () => {
  // The dialogs the bar opens have no trigger of their own. A close returns the focus to
  // the control that opened the dialog; a write ends the selection, and the products
  // table's select-all checkbox takes it.
  beforeEach(() => toastSuccess.mockClear());

  const SELECT_ALL_LABEL = trMessages.products.a11y.selectAll;

  type Picker = 'attach' | 'detach' | 'replace';

  const PICKER_PLACEHOLDER = {
    attach: 'attachDialog.placeholder',
    detach: 'detachDialog.placeholder',
    replace: 'replaceDialog.placeholder',
  } as const;

  /** Holds the selection the way the products table does: a clear empties it. */
  function FocusHarness({ onClear }: { onClear: () => void }): React.ReactElement {
    const [rows, setRows] = React.useState<ProductRow[]>(SELECTED_ROWS);
    const selectAllRef = React.useRef<HTMLButtonElement>(null);
    return (
      <>
        <Checkbox ref={selectAllRef} aria-label={SELECT_ALL_LABEL} />
        <ProductsBulkCostActionBar
          orgId={ORG_ID}
          storeId={STORE_ID}
          selectedRows={rows}
          onClearSelection={() => {
            onClear();
            setRows([]);
          }}
          selectAllRef={selectAllRef}
        />
      </>
    );
  }

  function renderHarness(): {
    user: ReturnType<typeof render>['user'];
    onClear: ReturnType<typeof vi.fn>;
    queryClient: QueryClient;
  } {
    const queryClient = createTestQueryClient();
    const onClear = vi.fn();
    const { user } = render(<FocusHarness onClear={onClear} />, { queryClient });
    return { user, onClear, queryClient };
  }

  // The page outside an open modal is aria-hidden.
  const selectAll = (): HTMLElement =>
    screen.getByRole('checkbox', { name: SELECT_ALL_LABEL, hidden: true });

  // Opens the picker of `picker` and picks the profile.
  async function pickProfile(
    user: ReturnType<typeof render>['user'],
    picker: Picker,
  ): Promise<void> {
    await user.click(screen.getByRole('button', { name: tBulk(picker) }));
    await user.click(
      await screen.findByRole('button', { name: new RegExp(tBulk(PICKER_PLACEHOLDER[picker])) }),
    );
    await user.click(await screen.findByText(PROFILE.name));
  }

  it.each(['cancel', 'Escape'] as const)(
    'closing the detach confirm with %s returns the focus to its opener',
    async (way) => {
      const bodies = serveProfilesCapturingDetaches();
      serveImpact(BARE_IMPACT);
      const { user, onClear } = renderHarness();
      const opener = screen.getByRole('button', { name: tBulk('detach') });
      await pickProfile(user, 'detach');
      const confirm = await screen.findByRole('alertdialog');

      if (way === 'cancel') {
        await user.click(within(confirm).getByRole('button', { name: tCommon('cancel') }));
      } else {
        await user.keyboard('{Escape}');
      }

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
      await waitFor(() => expect(opener).toHaveFocus());
      expect(bodies).toEqual([]);
      expect(onClear).not.toHaveBeenCalled();
    },
  );

  it('a confirmed detach hands the focus to select-all', async () => {
    const bodies = serveProfilesCapturingDetaches();
    serveImpact(BARE_IMPACT);
    const { user, onClear } = renderHarness();
    await pickProfile(user, 'detach');
    const confirm = await screen.findByRole('alertdialog');

    await user.click(within(confirm).getByRole('button', { name: tDetach('confirm') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(selectAll()).toHaveFocus());
  });

  it('the detach picker hands the focus to the confirm and leaves it there', async () => {
    serveProfilesCapturingDetaches();
    serveImpact(BARE_IMPACT);
    const { user } = renderHarness();
    await pickProfile(user, 'detach');
    const confirm = await screen.findByRole('alertdialog');
    const cancel = within(confirm).getByRole('button', { name: tCommon('cancel') });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(cancel).toHaveFocus());

    // The closed picker's focus return runs from a timer after it unmounts.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    expect(cancel).toHaveFocus();
  });

  it('closing the picker while the detach is checked returns the focus to an enabled opener', async () => {
    const bodies = serveProfilesCapturingDetaches();
    const preview = holdImpact(BARE_IMPACT);
    const { user, queryClient } = renderHarness();
    const opener = screen.getByRole('button', { name: tBulk('detach') });
    await pickProfile(user, 'detach');
    await waitFor(() => expect(preview.previewCalls()).toBe(1));

    try {
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      // The dropped check no longer holds the bar busy.
      expect(opener).toBeEnabled();
      await waitFor(() => expect(opener).toHaveFocus());
    } finally {
      preview.release();
    }

    // The late answer opens nothing and leaves the focus where it is.
    await previewLanded(queryClient);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(bodies).toEqual([]);
    expect(opener).toHaveFocus();
  });

  it('a detach that runs at once hands the focus to select-all', async () => {
    const bodies = serveProfilesCapturingDetaches();
    serveImpact(ZERO_IMPACT);
    const { user, onClear } = renderHarness();

    await pickProfile(user, 'detach');

    await waitFor(() => expect(bodies).toHaveLength(1));
    await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(selectAll()).toHaveFocus());
  });

  it('a saved attach hands the focus to select-all', async () => {
    serveProfiles();
    const bodies = capturePosts(ATTACH_URL, {
      attached: VARIANT_IDS.length,
      updated: 0,
      changedVariantCount: VARIANT_IDS.length,
      bufferEntriesPromoted: 0,
    });
    const { user, onClear } = renderHarness();

    await pickProfile(user, 'attach');

    await waitFor(() => expect(bodies).toHaveLength(1));
    await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(selectAll()).toHaveFocus());
  });

  it('a confirmed replace hands the focus to select-all', async () => {
    serveProfiles();
    const bodies = capturePosts(REPLACE_URL, {
      variantsAffected: VARIANT_IDS.length,
      changedVariantCount: VARIANT_IDS.length,
      finalProfilesPerVariant: 1,
      bufferEntriesPromoted: 0,
    });
    const { user, onClear } = renderHarness();
    await pickProfile(user, 'replace');
    const confirm = await screen.findByRole('alertdialog');

    await user.click(
      within(confirm).getByRole('button', { name: tBulk('replaceConfirm.confirm') }),
    );

    await waitFor(() => expect(bodies).toHaveLength(1));
    await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(selectAll()).toHaveFocus());
  });

  it('Escape on the attach picker mid-write gives select-all the focus; the write landing leaves it', async () => {
    serveProfiles();
    const write = hold();
    const bodies: unknown[] = [];
    server.use(
      http.post(ATTACH_URL, async ({ request }) => {
        bodies.push(await request.json());
        await write.promise;
        return HttpResponse.json({
          attached: VARIANT_IDS.length,
          updated: 0,
          changedVariantCount: VARIANT_IDS.length,
          bufferEntriesPromoted: 0,
        });
      }),
    );
    const { user, onClear } = renderHarness();
    await pickProfile(user, 'attach');
    await waitFor(() => expect(bodies).toHaveLength(1));

    try {
      await user.keyboard('{Escape}');
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      // The bar is busy and its controls are disabled: select-all takes the focus at once.
      expect(screen.getByRole('button', { name: tBulk('attach') })).toBeDisabled();
      await waitFor(() => expect(selectAll()).toHaveFocus());
    } finally {
      write.release();
    }

    await waitFor(() => expect(onClear).toHaveBeenCalledOnce());
    await waitFor(() => expect(screen.queryByRole('region')).toBeNull());
    expect(selectAll()).toHaveFocus();
  });

  it('a failed attach keeps the picker open and moves the focus to neither target', async () => {
    serveProfiles();
    let attempts = 0;
    server.use(
      http.post(ATTACH_URL, () => {
        attempts += 1;
        return HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 });
      }),
    );
    const { user, onClear, queryClient } = renderHarness();
    const opener = screen.getByRole('button', { name: tBulk('attach') });

    await pickProfile(user, 'attach');

    await waitFor(() => expect(attempts).toBe(1));
    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
    // Gives a focus move that would follow the failure a moment to happen.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(screen.getByRole('dialog', { name: tBulk('attachDialog.title') })).toBeInTheDocument();
    expect(opener).not.toHaveFocus();
    expect(selectAll()).not.toHaveFocus();
    expect(onClear).not.toHaveBeenCalled();
  });
});

describe('ProductsBulkCostActionBar shows a write the API refused as invalid', () => {
  // The global error toast silences VALIDATION_ERROR, so the bar shows such a refusal itself.
  // The line is queried by text: the picker's profile load error is an alert too.
  beforeEach(() => {
    toastSuccess.mockClear();
    toastInfo.mockClear();
  });

  // The 422 the API sends for a field it refused.
  const INVALID_ERROR = validationApiError([
    { field: 'variantIds', code: 'INVALID_FIELD', meta: { zodCode: 'too_big' } },
  ]);

  /** Answers every write POSTed to `url` with `error`'s status and body; returns how many arrived. */
  function refuseWith(url: string, error: ApiError): () => number {
    let calls = 0;
    server.use(
      http.post(url, () => {
        calls += 1;
        return HttpResponse.json(error.problem, { status: error.status });
      }),
    );
    return () => calls;
  }

  /** Refuses every write POSTed to `url` as invalid; returns how many arrived. */
  function refuseAsInvalid(url: string): () => number {
    return refuseWith(url, INVALID_ERROR);
  }

  type Picker = 'attach' | 'detach' | 'replace';

  const PICKER = {
    attach: { title: 'attachDialog.title', placeholder: 'attachDialog.placeholder' },
    detach: { title: 'detachDialog.title', placeholder: 'detachDialog.placeholder' },
    replace: { title: 'replaceDialog.title', placeholder: 'replaceDialog.placeholder' },
  } as const;

  const refusedLine = (): string => tBulk('writeRefused');

  // Picks the profile in the open picker of `picker`.
  async function pickInOpenPicker(
    user: ReturnType<typeof render>['user'],
    picker: Picker,
  ): Promise<void> {
    await user.click(
      await screen.findByRole('button', { name: new RegExp(tBulk(PICKER[picker].placeholder)) }),
    );
    await user.click(await screen.findByText(PROFILE.name));
  }

  // Opens the picker of `picker` and picks the profile.
  async function openAndPick(
    user: ReturnType<typeof render>['user'],
    picker: Picker,
  ): Promise<void> {
    await user.click(screen.getByRole('button', { name: tBulk(picker) }));
    await pickInOpenPicker(user, picker);
  }

  it.each(['attach', 'detach'] as const)(
    '%s refused as invalid keeps the picker open and says so',
    async (action) => {
      serveProfiles();
      // Removing the cost leaves every order calculable, so the detach runs at once.
      if (action === 'detach') serveImpact(ZERO_IMPACT);
      const calls = refuseAsInvalid(action === 'attach' ? ATTACH_URL : DETACH_URL);
      const { user, onClearSelection } = renderBar();

      await openAndPick(user, action);

      await waitFor(() => expect(calls()).toBe(1));
      const dialog = screen.getByRole('dialog', { name: tBulk(PICKER[action].title) });
      expect(await within(dialog).findByText(refusedLine())).toBeInTheDocument();
      expect(onClearSelection).not.toHaveBeenCalled();
      expect(toastSuccess).not.toHaveBeenCalled();
      expect(toastInfo).not.toHaveBeenCalled();
    },
  );

  it('a detach refused from the impact confirm keeps the confirm open and says so', async () => {
    serveProfiles();
    serveImpact(BARE_IMPACT);
    const calls = refuseAsInvalid(DETACH_URL);
    const { user, onClearSelection } = renderBar();
    await openAndPick(user, 'detach');
    const confirm = await screen.findByRole('alertdialog');

    await user.click(within(confirm).getByRole('button', { name: tDetach('confirm') }));

    await waitFor(() => expect(calls()).toBe(1));
    expect(await within(confirm).findByText(refusedLine())).toBeInTheDocument();
    expect(screen.getByRole('alertdialog')).toBe(confirm);
    // The picker closed when the confirm opened: the line shows once.
    expect(screen.getAllByText(refusedLine())).toHaveLength(1);
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('a replace refused as invalid keeps the confirm open and says so', async () => {
    serveProfiles();
    const calls = refuseAsInvalid(REPLACE_URL);
    const { user, onClearSelection } = renderBar();
    await openAndPick(user, 'replace');
    const confirm = await screen.findByRole('alertdialog');
    expect(within(confirm).queryByText(refusedLine())).toBeNull();

    await user.click(
      within(confirm).getByRole('button', { name: tBulk('replaceConfirm.confirm') }),
    );

    await waitFor(() => expect(calls()).toBe(1));
    expect(await within(confirm).findByText(refusedLine())).toBeInTheDocument();
    expect(screen.getByRole('alertdialog')).toBe(confirm);
    expect(onClearSelection).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  // Any other refusal has a code of its own, which the global error toast shows: no line.
  it.each([
    { picker: 'attach', status: 409, code: 'COST_PROFILE_ARCHIVED_CANNOT_ATTACH' },
    { picker: 'attach', status: 422, code: 'COST_PROFILE_VARIANT_ORG_MISMATCH' },
    { picker: 'attach', status: 500, code: 'INTERNAL_ERROR' },
    { picker: 'detach', status: 404, code: 'COST_PROFILE_NOT_FOUND' },
  ] as const)(
    'a $picker refused as $status $code keeps the picker open without the line',
    async ({ picker, status, code }) => {
      serveProfiles();
      // Removing the cost leaves every order calculable, so the detach runs at once.
      if (picker === 'detach') serveImpact(ZERO_IMPACT);
      const calls = refuseWith(
        picker === 'attach' ? ATTACH_URL : DETACH_URL,
        problemApiError(status, code),
      );
      const { user, onClearSelection } = renderBar();

      await openAndPick(user, picker);

      await waitFor(() => expect(calls()).toBe(1));
      const dialog = screen.getByRole('dialog', { name: tBulk(PICKER[picker].title) });
      // The combobox is enabled again in the render that carries the write's error.
      const trigger = within(dialog).getByRole('button', {
        name: new RegExp(tBulk(PICKER[picker].placeholder)),
      });
      await waitFor(() => expect(trigger).toBeEnabled());
      expect(within(dialog).queryByText(refusedLine())).toBeNull();
      expect(onClearSelection).not.toHaveBeenCalled();
    },
  );

  it.each([
    { picker: 'replace', status: 409, code: 'COST_PROFILE_ARCHIVED_CANNOT_ATTACH' },
    { picker: 'detach', status: 404, code: 'COST_PROFILE_NOT_FOUND' },
  ] as const)(
    'a $picker refused from its confirm as $status $code keeps the confirm open without the line',
    async ({ picker, status, code }) => {
      serveProfiles();
      // Removing the cost leaves four of today's orders without one, so the detach asks first.
      if (picker === 'detach') serveImpact(BARE_IMPACT);
      const calls = refuseWith(
        picker === 'replace' ? REPLACE_URL : DETACH_URL,
        problemApiError(status, code),
      );
      const { user, onClearSelection } = renderBar();
      await openAndPick(user, picker);
      const confirm = await screen.findByRole('alertdialog');
      const confirmButton = within(confirm).getByRole('button', {
        name: picker === 'replace' ? tBulk('replaceConfirm.confirm') : tDetach('confirm'),
      });

      await user.click(confirmButton);

      await waitFor(() => expect(calls()).toBe(1));
      // The confirm is enabled again once the rejected write has settled.
      await waitFor(() => expect(confirmButton).toBeEnabled());
      expect(screen.getByRole('alertdialog')).toBe(confirm);
      expect(within(confirm).queryByText(refusedLine())).toBeNull();
      expect(onClearSelection).not.toHaveBeenCalled();
    },
  );

  it('a new detach pick clears the line while its preview loads', async () => {
    serveProfiles();
    // The first preview answers at once; the second waits until the test releases it.
    const secondPreview = hold();
    let previews = 0;
    server.use(
      http.post(IMPACT_URL, async () => {
        previews += 1;
        if (previews > 1) await secondPreview.promise;
        return HttpResponse.json(ZERO_IMPACT);
      }),
    );
    const calls = refuseAsInvalid(DETACH_URL);
    const { user } = renderBar();
    await openAndPick(user, 'detach');
    const dialog = screen.getByRole('dialog', { name: tBulk('detachDialog.title') });
    expect(await within(dialog).findByText(refusedLine())).toBeInTheDocument();

    try {
      await pickInOpenPicker(user, 'detach');
      await waitFor(() => expect(previews).toBe(2));
      expect(within(dialog).queryByText(refusedLine())).toBeNull();
    } finally {
      secondPreview.release();
    }

    // The released preview runs the detach, which the API refuses again.
    await waitFor(() => expect(calls()).toBe(2));
    expect(await within(dialog).findByText(refusedLine())).toBeInTheDocument();
  });

  it('the next attach pick clears the line as the write starts', async () => {
    serveProfiles();
    // The first attach is refused at once; the second waits until the test releases it.
    const secondWrite = hold();
    let calls = 0;
    server.use(
      http.post(ATTACH_URL, async () => {
        calls += 1;
        if (calls > 1) await secondWrite.promise;
        return HttpResponse.json(INVALID_ERROR.problem, { status: INVALID_ERROR.status });
      }),
    );
    const { user, queryClient } = renderBar();
    await openAndPick(user, 'attach');
    const dialog = screen.getByRole('dialog', { name: tBulk('attachDialog.title') });
    expect(await within(dialog).findByText(refusedLine())).toBeInTheDocument();

    try {
      await pickInOpenPicker(user, 'attach');
      await waitFor(() => expect(calls).toBe(2));
      expect(within(dialog).queryByText(refusedLine())).toBeNull();
    } finally {
      secondWrite.release();
    }

    await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  });

  it('reopening a picker after a refusal starts without the line', async () => {
    serveProfiles();
    const calls = refuseAsInvalid(ATTACH_URL);
    const { user } = renderBar();
    await openAndPick(user, 'attach');
    await waitFor(() => expect(calls()).toBe(1));
    expect(await screen.findByText(refusedLine())).toBeInTheDocument();

    // One Escape closes the picker: the combobox closed its list on select.
    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await user.click(screen.getByRole('button', { name: tBulk('attach') }));

    const reopened = await screen.findByRole('dialog', { name: tBulk('attachDialog.title') });
    await within(reopened).findByRole('button', {
      name: new RegExp(tBulk('attachDialog.placeholder')),
    });
    expect(within(reopened).queryByText(refusedLine())).toBeNull();
  });
});
