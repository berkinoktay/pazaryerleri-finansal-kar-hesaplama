import { focusManager, QueryClient } from '@tanstack/react-query';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import { TodayImpactNote } from '@/components/patterns/today-impact-note';
import type {
  TodayOrderImpact,
  TodayOrderImpactChange,
} from '@/lib/today-order-impact/today-order-impact.api';
import { todayImpactKeys } from '@/lib/today-order-impact/today-order-impact-keys';
import {
  type TodayImpactAction,
  type TodayImpactPolicy,
  type TodayImpactRunResult,
  useTodayImpactGate,
} from '@/lib/today-order-impact/use-today-impact-gate';

import { HttpResponse, http, server } from '../helpers/msw';
import { whileOfflineRendered } from '../helpers/offline';
import { act, createTestQueryClient, render, screen, waitFor, within } from '../helpers/render';
import trMessages from '../../messages/tr.json';

// Every expected string is built from the catalog, never typed.
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG = '00000000-0000-0000-0000-000000000011';
const STORE = '00000000-0000-0000-0000-000000000022';
const PROFILE_ID = '00000000-0000-0000-0000-000000000033';
const VARIANT_ID = '00000000-0000-0000-0000-000000000044';
const PATH = `http://localhost:3001/v1/organizations/${ORG}/stores/${STORE}/live-performance/today-order-impact`;

// Caller copy is plain test text; the dialog body is what these tests pin.
const RUN_LABEL = 'Run change';
const DIALOG_TITLE = 'Impact title';
const CONFIRM_LABEL = 'Apply change';
const CANCEL_LABEL = tCommon('cancel');

const EDIT_CHANGE: TodayOrderImpactChange = {
  kind: 'COST_PROFILE_EDIT',
  profileId: PROFILE_ID,
  originVariantId: VARIANT_ID,
};
const ARCHIVE_CHANGE: TodayOrderImpactChange = {
  kind: 'COST_PROFILE_ARCHIVE',
  profileId: PROFILE_ID,
};
const DETACH_CHANGE: TodayOrderImpactChange = {
  kind: 'COST_DETACH',
  profileIds: [PROFILE_ID],
  variantIds: [VARIANT_ID],
};
const DESI_CLEAR_CHANGE: TodayOrderImpactChange = { kind: 'DESI_CLEAR', variantIds: [VARIANT_ID] };

const INTERNAL_PROBLEM = {
  type: 'about:blank',
  title: 'Internal Server Error',
  status: 500,
  code: 'INTERNAL_ERROR',
  detail: 'Unexpected failure',
};

function impact(overrides: Partial<TodayOrderImpact> = {}): TodayOrderImpact {
  return {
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
    ...overrides,
  };
}

function product(index: number): TodayOrderImpact['otherProducts'][number] {
  return {
    productId: `00000000-0000-0000-0000-0000000001${String(index).padStart(2, '0')}`,
    title: `Product ${index}`,
    imageUrl: null,
  };
}

function serveImpact(served: TodayOrderImpact): void {
  server.use(http.post(PATH, () => HttpResponse.json(served)));
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

interface GateHarnessProps {
  change: TodayOrderImpactChange;
  policy: TodayImpactPolicy;
  action: TodayImpactAction;
  onRun?: (running: Promise<TodayImpactRunResult>) => void;
  onCloseAutoFocus?: (event: Event) => void;
  hidePreview?: boolean;
  children?: React.ReactNode;
}

function GateHarness({
  change,
  policy,
  action,
  onRun,
  onCloseAutoFocus,
  hidePreview,
  children,
}: GateHarnessProps): React.ReactElement {
  const gate = useTodayImpactGate({ orgId: ORG, storeId: STORE });
  return (
    <>
      <button
        type="button"
        onClick={() => {
          const running = gate.run({ change, policy, action });
          onRun?.(running);
        }}
      >
        {RUN_LABEL}
      </button>
      <TodayImpactConfirm
        gate={gate}
        title={DIALOG_TITLE}
        confirmLabel={CONFIRM_LABEL}
        onCloseAutoFocus={onCloseAutoFocus}
        hidePreview={hidePreview}
      >
        {children}
      </TodayImpactConfirm>
    </>
  );
}

describe('<TodayImpactConfirm>', () => {
  it('hands onCloseAutoFocus to the dialog: it runs when the dialog closes', async () => {
    serveImpact(impact({ changedOrderCount: 2, uncalculableOrderCount: 2 }));
    const onCloseAutoFocus = vi.fn((event: Event) => event.preventDefault());
    const { user } = render(
      <GateHarness
        change={DETACH_CHANGE}
        policy="WHEN_UNCALCULABLE"
        action={vi.fn()}
        onCloseAutoFocus={onCloseAutoFocus}
      />,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: CANCEL_LABEL }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    await waitFor(() => expect(onCloseAutoFocus).toHaveBeenCalledTimes(1));
  });

  it("lists the other products and the number of today's orders", async () => {
    serveImpact(
      impact({
        changedOrderCount: 3,
        recalculatedOrderCount: 3,
        linkedProductCount: 3,
        otherProductCount: 2,
        sharedAcrossProducts: true,
        otherProducts: [product(1), product(2)],
      }),
    );
    const action = vi.fn<() => void>();
    const { user } = render(
      <GateHarness change={EDIT_CHANGE} policy="WHEN_SHARED" action={action} />,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');

    expect(within(dialog).getByRole('heading', { name: DIALOG_TITLE })).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('changedOrders', { count: 3 }))).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('productsHeading'))).toBeInTheDocument();
    expect(within(dialog).getByText('Product 1')).toBeInTheDocument();
    expect(within(dialog).getByText('Product 2')).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('pastDaysUnchanged'))).toBeInTheDocument();
    expect(action).not.toHaveBeenCalled();
  });

  it('renders its children under the preview', async () => {
    serveImpact(
      impact({ changedOrderCount: 6, recalculatedOrderCount: 4, uncalculableOrderCount: 2 }),
    );
    const childLine = 'Refused line';
    const { user } = render(
      <GateHarness change={DETACH_CHANGE} policy="WHEN_UNCALCULABLE" action={vi.fn()}>
        <p>{childLine}</p>
      </GateHarness>,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');

    const preview = await within(dialog).findByText(tImpact('changedOrders', { count: 4 }));
    const child = within(dialog).getByText(childLine);
    expect(preview.compareDocumentPosition(child) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('tells each order once: the recalculated orders and the cost warning for the rest', async () => {
    // Four orders reached: two are recalculated, two are left without a cost.
    serveImpact(
      impact({ changedOrderCount: 4, recalculatedOrderCount: 2, uncalculableOrderCount: 2 }),
    );
    const { user } = render(
      <GateHarness change={DETACH_CHANGE} policy="WHEN_UNCALCULABLE" action={vi.fn()} />,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');

    expect(within(dialog).getByText(tImpact('changedOrders', { count: 2 }))).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('uncalculableCost', { count: 2 }))).toBeInTheDocument();
    expect(
      within(dialog).queryByText(tImpact('changedOrders', { count: 4 })),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryByText(tImpact('uncalculableDesi', { count: 2 })),
    ).not.toBeInTheDocument();
  });

  it('shows only the warning when every reached order is left without a cost', async () => {
    serveImpact(
      impact({ changedOrderCount: 1, recalculatedOrderCount: 0, uncalculableOrderCount: 1 }),
    );
    const { user } = render(
      <GateHarness change={DETACH_CHANGE} policy="WHEN_UNCALCULABLE" action={vi.fn()} />,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');

    expect(within(dialog).getByText(tImpact('uncalculableCost', { count: 1 }))).toBeInTheDocument();
    // Neither the zero sentence nor the reached count: the order is told by the warning only.
    for (const count of [0, 1]) {
      expect(
        within(dialog).queryByText(tImpact('changedOrders', { count })),
      ).not.toBeInTheDocument();
    }
  });

  it('shows the zero sentence when the change reaches no order', async () => {
    serveImpact(
      impact({ changedOrderCount: 0, recalculatedOrderCount: 0, uncalculableOrderCount: 0 }),
    );
    const { user } = render(
      <GateHarness change={ARCHIVE_CHANGE} policy="ALWAYS" action={vi.fn()} />,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');

    expect(within(dialog).getByText(tImpact('changedOrders', { count: 0 }))).toBeInTheDocument();
    expect(
      within(dialog).queryByText(tImpact('uncalculableCost', { count: 0 })),
    ).not.toBeInTheDocument();
  });

  it('shows the desi warning for a desi clear and tells each order once', async () => {
    serveImpact(
      impact({ changedOrderCount: 2, recalculatedOrderCount: 1, uncalculableOrderCount: 1 }),
    );
    const { user } = render(
      <GateHarness change={DESI_CLEAR_CHANGE} policy="WHEN_UNCALCULABLE" action={vi.fn()} />,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');

    expect(within(dialog).getByText(tImpact('changedOrders', { count: 1 }))).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('uncalculableDesi', { count: 1 }))).toBeInTheDocument();
    expect(
      within(dialog).queryByText(tImpact('changedOrders', { count: 2 })),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryByText(tImpact('uncalculableCost', { count: 1 })),
    ).not.toBeInTheDocument();
  });

  it('shows how many more products there are', async () => {
    serveImpact(
      impact({
        changedOrderCount: 9,
        recalculatedOrderCount: 9,
        linkedProductCount: 8,
        otherProductCount: 7,
        sharedAcrossProducts: true,
        otherProducts: [product(1), product(2), product(3), product(4), product(5)],
      }),
    );
    const { user } = render(
      <GateHarness change={EDIT_CHANGE} policy="WHEN_SHARED" action={vi.fn()} />,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');

    expect(within(dialog).getByText('Product 5')).toBeInTheDocument();
    expect(within(dialog).getByText(tImpact('moreProducts', { count: 2 }))).toBeInTheDocument();
  });

  it('shows the load error and keeps confirm enabled', async () => {
    server.use(http.post(PATH, () => HttpResponse.json(INTERNAL_PROBLEM, { status: 500 })));
    const action = vi.fn<() => void>();
    const { user } = render(
      <GateHarness change={DETACH_CHANGE} policy="WHEN_UNCALCULABLE" action={action} />,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');

    expect(within(dialog).getByText(tImpact('loadError'))).toBeInTheDocument();
    const confirm = within(dialog).getByRole('button', { name: CONFIRM_LABEL });
    expect(confirm).toBeEnabled();

    await user.click(confirm);

    await waitFor(() => expect(action).toHaveBeenCalledOnce());
  });

  it('offline, a preview that cannot reach the API fails at once and the dialog asks', async () => {
    server.use(http.post(PATH, () => HttpResponse.error()));
    const action = vi.fn<() => void>();
    let running: Promise<TodayImpactRunResult | null> = Promise.resolve(null);
    const queryClient = createTestQueryClient();
    const { user } = render(
      <GateHarness
        change={DESI_CLEAR_CHANGE}
        policy="WHEN_UNCALCULABLE"
        action={action}
        onRun={(next) => {
          running = next;
        }}
      />,
      { queryClient },
    );

    await whileOfflineRendered(queryClient, async () => {
      await user.click(screen.getByRole('button', { name: RUN_LABEL }));

      // Not held until the connection is back: the failed preview opens the ask at once,
      // and nothing is written behind the seller.
      const dialog = await screen.findByRole('alertdialog');
      expect(within(dialog).getByText(tImpact('loadError'))).toBeInTheDocument();
      await expect(running).resolves.toBe('ASKED');
      expect(action).not.toHaveBeenCalled();
    });
  });

  it('offline, a note already reading the same change does not hold the preview', async () => {
    server.use(http.post(PATH, () => HttpResponse.error()));
    const action = vi.fn<() => void>();
    let running: Promise<TodayImpactRunResult | null> = Promise.resolve(null);
    const queryClient = createTestQueryClient();

    await whileOfflineRendered(queryClient, async () => {
      // The edit form's note mounts while offline and reads the preview the save then asks for.
      const { user } = render(
        <>
          <TodayImpactNote orgId={ORG} storeId={STORE} change={EDIT_CHANGE} />
          <GateHarness
            change={EDIT_CHANGE}
            policy="WHEN_SHARED"
            action={action}
            onRun={(next) => {
              running = next;
            }}
          />
        </>,
        { queryClient },
      );

      await user.click(screen.getByRole('button', { name: RUN_LABEL }));

      const dialog = await screen.findByRole('alertdialog');
      expect(within(dialog).getByText(tImpact('loadError'))).toBeInTheDocument();
      await expect(running).resolves.toBe('ASKED');
    });
    expect(action).not.toHaveBeenCalled();
  });

  it('offline, a hidden tab does not hold the preview behind a retry', async () => {
    server.use(http.post(PATH, () => HttpResponse.error()));
    const action = vi.fn<() => void>();
    let running: Promise<TodayImpactRunResult | null> = Promise.resolve(null);
    // The app's queries retry a network failure once; a retry waits for a visible tab.
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: 1, retryDelay: 1, gcTime: 0, staleTime: 0 } },
    });
    const { user } = render(
      <GateHarness
        change={DESI_CLEAR_CHANGE}
        policy="WHEN_UNCALCULABLE"
        action={action}
        onRun={(next) => {
          running = next;
        }}
      />,
      { queryClient },
    );

    await whileOfflineRendered(queryClient, async () => {
      // Hidden before the click to model a switch right after it: the first attempt ignores
      // focus, only a retry waits for a visible tab.
      focusManager.setFocused(false);
      try {
        await user.click(screen.getByRole('button', { name: RUN_LABEL }));

        const dialog = await screen.findByRole('alertdialog');
        expect(within(dialog).getByText(tImpact('loadError'))).toBeInTheDocument();
        await expect(running).resolves.toBe('ASKED');
      } finally {
        focusManager.setFocused(undefined);
      }
    });
    expect(action).not.toHaveBeenCalled();
  });

  it('confirm is disabled while the preview loads and cancel still works', async () => {
    const release = deferred();
    server.use(
      http.post(PATH, async () => {
        await release.promise;
        return HttpResponse.json(impact({ changedOrderCount: 2, uncalculableOrderCount: 2 }));
      }),
    );
    const action = vi.fn<() => void>();
    let running: Promise<TodayImpactRunResult | null> = Promise.resolve(null);
    const { user } = render(
      <GateHarness
        change={ARCHIVE_CHANGE}
        policy="ALWAYS"
        action={action}
        onRun={(next) => {
          running = next;
        }}
      />,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');

    expect(within(dialog).getByRole('status', { name: tImpact('loading') })).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: CONFIRM_LABEL })).toBeDisabled();
    const cancel = within(dialog).getByRole('button', { name: CANCEL_LABEL });
    expect(cancel).toBeEnabled();

    await user.click(cancel);
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());

    // The preview lands after the cancel: it must not reopen the dialog. Inside
    // act so a state update from the late preview would be flushed and seen.
    release.resolve();
    await act(async () => {
      await running;
    });

    // Cancelled while its dialog still showed the loading state: the run was dropped.
    await expect(running).resolves.toBe('DROPPED');
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(action).not.toHaveBeenCalled();
  });

  it('cancel closes the dialog without running the action', async () => {
    serveImpact(
      impact({ changedOrderCount: 2, recalculatedOrderCount: 1, uncalculableOrderCount: 1 }),
    );
    const action = vi.fn<() => void>();
    const { user } = render(
      <GateHarness change={DETACH_CHANGE} policy="WHEN_UNCALCULABLE" action={action} />,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');
    await user.click(within(dialog).getByRole('button', { name: CANCEL_LABEL }));

    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(action).not.toHaveBeenCalled();
  });

  it('hidePreview renders no preview body and still disables confirm while it loads', async () => {
    const release = deferred();
    // Both preview lines would show without hidePreview, so their absence below proves it.
    server.use(
      http.post(PATH, async () => {
        await release.promise;
        return HttpResponse.json(
          impact({ changedOrderCount: 4, recalculatedOrderCount: 2, uncalculableOrderCount: 2 }),
        );
      }),
    );
    const childLine = 'Caller preview';
    let running: Promise<TodayImpactRunResult | null> = Promise.resolve(null);
    const { user } = render(
      <GateHarness
        change={ARCHIVE_CHANGE}
        policy="ALWAYS"
        action={vi.fn()}
        hidePreview
        onRun={(next) => {
          running = next;
        }}
      >
        <p>{childLine}</p>
      </GateHarness>,
    );

    await user.click(screen.getByRole('button', { name: RUN_LABEL }));
    const dialog = await screen.findByRole('alertdialog');

    expect(within(dialog).getByText(childLine)).toBeInTheDocument();
    expect(
      within(dialog).queryByRole('status', { name: tImpact('loading') }),
    ).not.toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: CONFIRM_LABEL })).toBeDisabled();

    release.resolve();
    await act(async () => {
      await running;
    });

    expect(within(dialog).getByRole('button', { name: CONFIRM_LABEL })).toBeEnabled();
    expect(
      within(dialog).queryByText(tImpact('changedOrders', { count: 2 })),
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryByText(tImpact('uncalculableCost', { count: 2 })),
    ).not.toBeInTheDocument();
    expect(within(dialog).queryByText(tImpact('pastDaysUnchanged'))).not.toBeInTheDocument();
  });
});

describe('<TodayImpactNote>', () => {
  it('the note shows the recalculated count and renders nothing on error', async () => {
    // The reached count differs, so the note is shown to read the recalculated one.
    serveImpact(impact({ changedOrderCount: 5, recalculatedOrderCount: 4 }));
    const shown = render(<TodayImpactNote orgId={ORG} storeId={STORE} change={EDIT_CHANGE} />);

    expect(await screen.findByText(tImpact('note', { count: 4 }))).toBeInTheDocument();
    shown.unmount();

    server.use(http.post(PATH, () => HttpResponse.json(INTERNAL_PROBLEM, { status: 500 })));
    const queryClient = createTestQueryClient();
    const failed = render(<TodayImpactNote orgId={ORG} storeId={STORE} change={EDIT_CHANGE} />, {
      queryClient,
    });

    await waitFor(() =>
      expect(
        queryClient.getQueryState(todayImpactKeys.preview(ORG, STORE, EDIT_CHANGE))?.status,
      ).toBe('error'),
    );
    expect(failed.container).toBeEmptyDOMElement();
  });

  it('the note shows the zero line when no order of today is affected', async () => {
    serveImpact(impact({ changedOrderCount: 0, recalculatedOrderCount: 0 }));
    render(<TodayImpactNote orgId={ORG} storeId={STORE} change={EDIT_CHANGE} />);

    // A zero count is information, not an absence: the =0 line is shown.
    expect(await screen.findByText(tImpact('note', { count: 0 }))).toBeInTheDocument();
  });
});
