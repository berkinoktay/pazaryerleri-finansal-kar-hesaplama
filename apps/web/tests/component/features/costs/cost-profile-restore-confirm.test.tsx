import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { CostProfileRestoreConfirm } from '@/features/costs/components/cost-profile-restore-confirm';
import { useRestoreLinksChoice } from '@/features/costs/hooks/use-restore-links-choice';
import type { RestoreLinksMode } from '@/features/costs/types/cost-profile.types';
import type {
  TodayOrderImpact,
  TodayOrderImpactChange,
} from '@/lib/today-order-impact/today-order-impact.api';
import {
  type TodayImpactRunResult,
  useTodayImpactGate,
} from '@/lib/today-order-impact/use-today-impact-gate';

import trMessages from '../../../../messages/tr.json';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { whileOfflineRendered } from '../../../helpers/offline';
import {
  act,
  createTestQueryClient,
  render,
  screen,
  waitFor,
  within,
} from '../../../helpers/render';

// Every expected string comes from the catalog, never typed.
const tRestore = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.restore',
});
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });
const tNetwork = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.networkStatus',
});

const ORG_ID = '00000000-0000-0000-0000-000000000011';
const STORE_ID = '00000000-0000-0000-0000-000000000022';
const PROFILE_ID = '00000000-0000-0000-0000-000000000033';
const IMPACT_PATH = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

// The opener is host chrome, not product copy.
const RUN_LABEL = 'Open restore';

const RESTORE_CHANGE: TodayOrderImpactChange = {
  kind: 'COST_PROFILE_RESTORE',
  profileId: PROFILE_ID,
};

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

function serveImpact(served: TodayOrderImpact): void {
  server.use(http.post(IMPACT_PATH, () => HttpResponse.json(served)));
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

type RestoreAction = (links: RestoreLinksMode) => void | Promise<void>;

interface RestoreHostProps {
  action: RestoreAction;
  onRun?: (running: Promise<TodayImpactRunResult>) => void;
}

/** Wires the confirm the way the pages do: reset, run through the gate, read the choice. */
function RestoreHost({ action, onRun }: RestoreHostProps): React.ReactElement {
  const gate = useTodayImpactGate({ orgId: ORG_ID, storeId: STORE_ID });
  const choice = useRestoreLinksChoice();
  const [isPending, setIsPending] = React.useState(false);
  return (
    <>
      <button
        type="button"
        onClick={() => {
          choice.reset();
          const running = gate.run({
            change: RESTORE_CHANGE,
            policy: 'ALWAYS',
            action: async () => {
              setIsPending(true);
              try {
                await action(choice.readLinks());
              } finally {
                setIsPending(false);
              }
            },
          });
          onRun?.(running);
        }}
      >
        {RUN_LABEL}
      </button>
      <CostProfileRestoreConfirm
        gate={gate}
        links={choice.links}
        onLinksChange={choice.setLinks}
        isPending={isPending}
      />
    </>
  );
}

function keepRadio(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('radio', { name: tRestore('options.keep.label') });
}

function removeRadio(dialog: HTMLElement): HTMLElement {
  return within(dialog).getByRole('radio', { name: tRestore('options.remove.label') });
}

async function openDialog(user: ReturnType<typeof render>['user']): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: RUN_LABEL }));
  return screen.findByRole('alertdialog');
}

describe('<CostProfileRestoreConfirm>', () => {
  it('shows the linked line with the not-on-sale clause and preselects keeping the links', async () => {
    serveImpact(
      impact({
        linkedVariantCount: 12,
        linkedNotOnSaleVariantCount: 2,
        // Eight orders reached: five already have a cost and are repriced, three get it back.
        changedOrderCount: 8,
        recalculatedOrderCount: 5,
        uncalculableOrderCount: 3,
      }),
    );
    const action = vi.fn<RestoreAction>();
    const { user } = render(<RestoreHost action={action} />);

    const dialog = await openDialog(user);

    expect(within(dialog).getByRole('heading', { name: tRestore('confirmTitle') })).toBeVisible();
    expect(within(dialog).getByText(tRestore('confirmDescription'))).toBeInTheDocument();
    expect(
      await within(dialog).findByText(tRestore('linkedLine', { count: 12, notOnSale: 2 })),
    ).toBeInTheDocument();
    expect(keepRadio(dialog)).toBeChecked();
    expect(removeRadio(dialog)).not.toBeChecked();
    // The recalculated orders and the recovered ones are told under the keep option, each
    // order once: the reached count is not told.
    expect(keepRadio(dialog)).toHaveAccessibleDescription(
      expect.stringContaining(tImpact('changedOrders', { count: 5 })),
    );
    expect(keepRadio(dialog)).toHaveAccessibleDescription(
      expect.stringContaining(tRestore('options.keep.recovers', { count: 3 })),
    );
    expect(keepRadio(dialog)).toHaveAccessibleDescription(
      expect.not.stringContaining(tImpact('changedOrders', { count: 8 })),
    );
    expect(within(dialog).getAllByText(tImpact('pastDaysUnchanged'))).toHaveLength(1);
    const confirm = within(dialog).getByRole('button', { name: tRestore('confirmKeep') });
    expect(confirm).toBeEnabled();
    expect(confirm).toHaveClass('bg-primary');
    expect(action).not.toHaveBeenCalled();
  });

  it('names no variant as not on sale when every linked variant is on sale', async () => {
    serveImpact(impact({ linkedVariantCount: 4, linkedNotOnSaleVariantCount: 0 }));
    const { user } = render(<RestoreHost action={vi.fn()} />);
    const dialog = await openDialog(user);

    expect(
      await within(dialog).findByText(tRestore('linkedLine', { count: 4, notOnSale: 0 })),
    ).toBeInTheDocument();
    // Read from the rendered text, not from the catalog, so a broken empty branch fails here.
    expect(within(dialog).queryByText(/satışta değil/)).toBeNull();
  });

  it('choosing remove changes the confirm label and tone and shows what removing does', async () => {
    serveImpact(impact({ linkedVariantCount: 4, changedOrderCount: 2, uncalculableOrderCount: 3 }));
    const { user } = render(<RestoreHost action={vi.fn()} />);
    const dialog = await openDialog(user);
    await within(dialog).findByRole('radiogroup');

    await user.click(removeRadio(dialog));

    expect(removeRadio(dialog)).toBeChecked();
    expect(keepRadio(dialog)).not.toBeChecked();
    const confirm = within(dialog).getByRole('button', { name: tRestore('confirmRemove') });
    expect(confirm).toHaveClass('bg-destructive');
    expect(confirm).not.toHaveClass('bg-primary');
    expect(removeRadio(dialog)).toHaveAccessibleDescription(
      expect.stringContaining(tRestore('options.remove.description')),
    );
    expect(removeRadio(dialog)).toHaveAccessibleDescription(
      expect.stringContaining(tImpact('uncalculableCost', { count: 3 })),
    );
    expect(within(dialog).queryByText(tRestore('options.remove.unchanged'))).toBeNull();

    // The arrow keys move the selection back, and the label and tone follow it. The key is
    // held as a real press is: Radix moves the focus on a timer and checks the radio it
    // lands on only while an arrow key is still down.
    await user.keyboard('{ArrowUp>}');
    await waitFor(() => expect(keepRadio(dialog)).toBeChecked());
    await user.keyboard('{/ArrowUp}');

    expect(removeRadio(dialog)).not.toBeChecked();
    const keepConfirm = within(dialog).getByRole('button', { name: tRestore('confirmKeep') });
    expect(keepConfirm).toHaveClass('bg-primary');
  });

  it('says removing changes no order of today when none would be left without a cost', async () => {
    serveImpact(impact({ linkedVariantCount: 4, changedOrderCount: 2, recalculatedOrderCount: 2 }));
    const { user } = render(<RestoreHost action={vi.fn()} />);
    const dialog = await openDialog(user);
    await within(dialog).findByRole('radiogroup');

    expect(removeRadio(dialog)).toHaveAccessibleDescription(
      expect.stringContaining(tRestore('options.remove.unchanged')),
    );
    expect(within(dialog).queryByText(tImpact('uncalculableCost', { count: 0 }))).toBeNull();
    expect(keepRadio(dialog)).toHaveAccessibleDescription(
      expect.not.stringContaining(tRestore('options.keep.recovers', { count: 0 })),
    );
  });

  it('keep tells only the recovered orders when every reached order gets its cost back', async () => {
    serveImpact(
      impact({
        linkedVariantCount: 4,
        changedOrderCount: 2,
        recalculatedOrderCount: 0,
        uncalculableOrderCount: 2,
      }),
    );
    const { user } = render(<RestoreHost action={vi.fn()} />);
    const dialog = await openDialog(user);
    await within(dialog).findByRole('radiogroup');

    expect(keepRadio(dialog)).toHaveAccessibleDescription(
      tRestore('options.keep.recovers', { count: 2 }),
    );
    // Neither the zero sentence nor the reached count: the orders are told once, as recovered.
    for (const count of [0, 2]) {
      expect(within(dialog).queryByText(tImpact('changedOrders', { count }))).toBeNull();
    }
  });

  it('keep shows the zero sentence when the restore reaches no order of today', async () => {
    serveImpact(
      impact({
        linkedVariantCount: 4,
        changedOrderCount: 0,
        recalculatedOrderCount: 0,
        uncalculableOrderCount: 0,
      }),
    );
    const { user } = render(<RestoreHost action={vi.fn()} />);
    const dialog = await openDialog(user);
    await within(dialog).findByRole('radiogroup');

    expect(keepRadio(dialog)).toHaveAccessibleDescription(tImpact('changedOrders', { count: 0 }));
    expect(removeRadio(dialog)).toHaveAccessibleDescription(
      expect.stringContaining(tRestore('options.remove.unchanged')),
    );
  });

  it('confirm hands the chosen mode to the restore action', async () => {
    serveImpact(impact({ linkedVariantCount: 4, changedOrderCount: 2, recalculatedOrderCount: 2 }));
    const action = vi.fn<RestoreAction>();
    const { user } = render(<RestoreHost action={action} />);
    const dialog = await openDialog(user);
    await within(dialog).findByRole('radiogroup');

    await user.click(removeRadio(dialog));
    await user.click(within(dialog).getByRole('button', { name: tRestore('confirmRemove') }));

    await waitFor(() => expect(action).toHaveBeenCalledOnce());
    expect(action).toHaveBeenCalledWith('REMOVE');
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });

  it('choosing remove while loading is impossible; a zero-link preview sends KEEP', async () => {
    const release = deferred();
    server.use(
      http.post(IMPACT_PATH, async () => {
        await release.promise;
        return HttpResponse.json(impact({ linkedVariantCount: 0 }));
      }),
    );
    const action = vi.fn<RestoreAction>();
    let running: Promise<TodayImpactRunResult | null> = Promise.resolve(null);
    const { user } = render(
      <RestoreHost
        action={action}
        onRun={(next) => {
          running = next;
        }}
      />,
    );
    const dialog = await openDialog(user);

    // One loading line and no radios: nothing to pick before the counts land.
    expect(within(dialog).getByRole('status', { name: tImpact('loading') })).toBeInTheDocument();
    expect(within(dialog).queryAllByRole('radio')).toHaveLength(0);
    expect(within(dialog).getByRole('button', { name: tRestore('confirmKeep') })).toBeDisabled();

    release.resolve();
    await act(async () => {
      await running;
    });

    expect(
      within(dialog).getByText(tRestore('linkedLine', { count: 0, notOnSale: 0 })),
    ).toBeInTheDocument();
    expect(within(dialog).queryByRole('radiogroup')).toBeNull();
    expect(within(dialog).queryAllByRole('radio')).toHaveLength(0);
    const confirm = within(dialog).getByRole('button', { name: tRestore('confirmKeep') });
    expect(confirm).toBeEnabled();

    await user.click(confirm);

    await waitFor(() => expect(action).toHaveBeenCalledOnce());
    expect(action).toHaveBeenCalledWith('KEEP');
  });

  it('remove chosen, cancel, reopen: keep is selected and the label is confirmKeep', async () => {
    serveImpact(impact({ linkedVariantCount: 4, changedOrderCount: 2, recalculatedOrderCount: 2 }));
    const action = vi.fn<RestoreAction>();
    const { user } = render(<RestoreHost action={action} />);
    const first = await openDialog(user);
    await within(first).findByRole('radiogroup');
    await user.click(removeRadio(first));
    expect(within(first).getByRole('button', { name: tRestore('confirmRemove') })).toBeVisible();

    await user.click(within(first).getByRole('button', { name: tCommon('cancel') }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    const second = await openDialog(user);
    await within(second).findByRole('radiogroup');

    expect(keepRadio(second)).toBeChecked();
    expect(removeRadio(second)).not.toBeChecked();
    const confirm = within(second).getByRole('button', { name: tRestore('confirmKeep') });
    expect(confirm).toHaveClass('bg-primary');

    await user.click(confirm);

    await waitFor(() => expect(action).toHaveBeenCalledOnce());
    expect(action).toHaveBeenCalledWith('KEEP');
  });

  it('a failed preview keeps the choice and shows the load error inside the keep option, confirm enabled', async () => {
    server.use(http.post(IMPACT_PATH, () => HttpResponse.json(INTERNAL_PROBLEM, { status: 500 })));
    const action = vi.fn<RestoreAction>();
    const { user } = render(<RestoreHost action={action} />);
    const dialog = await openDialog(user);
    await within(dialog).findByRole('radiogroup');

    expect(keepRadio(dialog)).toBeChecked();
    expect(keepRadio(dialog)).toHaveAccessibleDescription(tImpact('loadError'));
    // The counts are unknown, so the remove option states only what it removes.
    expect(removeRadio(dialog)).toHaveAccessibleDescription(tRestore('options.remove.description'));
    expect(within(dialog).getAllByText(tImpact('pastDaysUnchanged'))).toHaveLength(1);
    const confirm = within(dialog).getByRole('button', { name: tRestore('confirmKeep') });
    expect(confirm).toBeEnabled();

    await user.click(confirm);

    await waitFor(() => expect(action).toHaveBeenCalledOnce());
    expect(action).toHaveBeenCalledWith('KEEP');
  });

  it('offline: confirm is disabled, the note shows, cancel closes', async () => {
    serveImpact(impact({ linkedVariantCount: 4, changedOrderCount: 2, recalculatedOrderCount: 2 }));
    const action = vi.fn<RestoreAction>();
    const queryClient = createTestQueryClient();
    const { user } = render(<RestoreHost action={action} />, { queryClient });
    const dialog = await openDialog(user);
    await within(dialog).findByRole('radiogroup');
    expect(within(dialog).queryByText(tNetwork('sendDisabled'))).toBeNull();

    await whileOfflineRendered(queryClient, async () => {
      expect(within(dialog).getByRole('button', { name: tRestore('confirmKeep') })).toBeDisabled();
      expect(within(dialog).getByText(tNetwork('sendDisabled'))).toBeInTheDocument();
      const cancel = within(dialog).getByRole('button', { name: tCommon('cancel') });
      expect(cancel).toBeEnabled();

      await user.click(cancel);

      await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    });
    expect(action).not.toHaveBeenCalled();
  });

  it('each option is labelled and described, and the group has an accessible name', async () => {
    serveImpact(
      impact({
        linkedVariantCount: 4,
        changedOrderCount: 3,
        recalculatedOrderCount: 2,
        uncalculableOrderCount: 1,
      }),
    );
    const { user } = render(<RestoreHost action={vi.fn()} />);
    const dialog = await openDialog(user);

    expect(
      await within(dialog).findByRole('radiogroup', { name: tRestore('choiceLabel') }),
    ).toBeInTheDocument();
    expect(keepRadio(dialog)).toHaveAccessibleDescription(
      expect.stringContaining(tImpact('changedOrders', { count: 2 })),
    );
    expect(removeRadio(dialog)).toHaveAccessibleDescription(
      expect.stringContaining(tRestore('options.remove.description')),
    );
  });

  it('the choice is frozen while the restore write runs', async () => {
    serveImpact(impact({ linkedVariantCount: 4, changedOrderCount: 2, recalculatedOrderCount: 2 }));
    const release = deferred();
    const action = vi.fn<RestoreAction>(() => release.promise);
    const { user } = render(<RestoreHost action={action} />);
    const dialog = await openDialog(user);
    await within(dialog).findByRole('radiogroup');

    await user.click(within(dialog).getByRole('button', { name: tRestore('confirmKeep') }));

    await waitFor(() => expect(keepRadio(dialog)).toBeDisabled());
    expect(removeRadio(dialog)).toBeDisabled();

    release.resolve();

    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
  });
});
