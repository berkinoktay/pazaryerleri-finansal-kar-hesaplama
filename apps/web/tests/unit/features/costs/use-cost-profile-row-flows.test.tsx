import { createTranslator } from 'next-intl';
import * as React from 'react';
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

const toastSuccess = vi.hoisted(() => vi.fn());
vi.mock('sonner', () => ({ toast: { success: toastSuccess, info: vi.fn(), error: vi.fn() } }));

import { TodayImpactConfirm } from '@/components/patterns/today-impact-confirm';
import {
  useCostProfileRowFlows,
  type CostProfileRowFlowResult,
} from '@/features/costs/hooks/use-cost-profile-row-flows';
import { RESTORE_TOAST_KEY } from '@/features/costs/lib/restore-links';
import type { RestoreLinksMode } from '@/features/costs/types/cost-profile.types';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { hold } from '../../../helpers/hold';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { render, screen, waitFor, within } from '../../../helpers/render';

// The host mounts a TodayImpactConfirm on each gate, so a flow is driven the way a seller drives
// it: start it from a row, answer the dialog, and read the flow when the dialog closes. What a
// surface does with the result (which row takes the focus) is not the hook's business.

const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tRestore = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.restore',
});
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILE_ID = '00000000-0000-0000-0000-0000000000c1';
const PROFILE_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE_ID}`;
const ARCHIVE_URL = `${PROFILE_URL}/archive`;
const RESTORE_URL = `${PROFILE_URL}/restore`;
const IMPACT_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

const ACTIVE_PROFILE = makeCostProfile({ id: PROFILE_ID });
const ARCHIVED_PROFILE = makeCostProfile({ id: PROFILE_ID, archivedAt: '2026-05-02T00:00:00Z' });

// The preview counts 12 linked variants and the write below 7: links can change between the two.
const PREVIEW: TodayOrderImpact = {
  businessDate: '2026-01-01',
  changedOrderCount: 4,
  uncalculableOrderCount: 0,
  recalculatedOrderCount: 4,
  linkedProductCount: 3,
  linkedVariantCount: 12,
  linkedNotOnSaleVariantCount: 0,
  otherProductCount: 0,
  sharedAcrossProducts: false,
  otherProducts: [],
};
const CHANGED_VARIANT_COUNT = 7;

// Labels of the host, not product copy.
const ARCHIVE_ROW = 'Archive row';
const RESTORE_ROW = 'Restore row';
const CHOOSE_REMOVE = 'Choose remove';
const CONFIRM_ARCHIVE = 'Confirm archive';
const CONFIRM_RESTORE = 'Confirm restore';

interface FlowsHostProps {
  /** Called when a confirm closes, with the flow the hook reports at that moment. */
  onClosed: (flow: CostProfileRowFlowResult | null) => void;
}

function FlowsHost({ onClosed }: FlowsHostProps): React.ReactElement {
  const flows = useCostProfileRowFlows({ orgId: ORG_ID, storeId: STORE_ID });
  return (
    <>
      <button type="button" onClick={() => flows.startArchive(ACTIVE_PROFILE)}>
        {ARCHIVE_ROW}
      </button>
      <button type="button" onClick={() => flows.startRestore(ARCHIVED_PROFILE)}>
        {RESTORE_ROW}
      </button>
      <TodayImpactConfirm
        gate={flows.archiveGate}
        title="Archive"
        description="Archive the profile"
        confirmLabel={CONFIRM_ARCHIVE}
        onCloseAutoFocus={() => onClosed(flows.readLastFlow())}
      />
      <TodayImpactConfirm
        gate={flows.restoreGate}
        title="Restore"
        description="Restore the profile"
        confirmLabel={CONFIRM_RESTORE}
        onCloseAutoFocus={() => onClosed(flows.readLastFlow())}
      >
        <button type="button" onClick={() => flows.setRestoreLinks('REMOVE')}>
          {CHOOSE_REMOVE}
        </button>
        <output>{flows.restoreLinks}</output>
      </TodayImpactConfirm>
    </>
  );
}

type User = ReturnType<typeof render>['user'];

function renderHost(): { user: User; onClosed: Mock<FlowsHostProps['onClosed']> } {
  const onClosed = vi.fn<FlowsHostProps['onClosed']>();
  const { user } = render(<FlowsHost onClosed={onClosed} />);
  return { user, onClosed };
}

/** Starts a flow from its row button and resolves with its dialog once the preview has landed. */
async function openConfirm(user: User, rowLabel: string): Promise<HTMLElement> {
  await user.click(screen.getByRole('button', { name: rowLabel }));
  const dialog = await screen.findByRole('alertdialog');
  await within(dialog).findByText(
    tImpact('changedOrders', { count: PREVIEW.recalculatedOrderCount }),
  );
  return dialog;
}

async function dialogClosed(): Promise<void> {
  await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
}

function serveImpact(): void {
  server.use(http.post(IMPACT_URL, () => HttpResponse.json(PREVIEW)));
}

/** Answers the archive request with `answer` and counts the requests. */
function serveArchive(answer: () => Response): () => number {
  let calls = 0;
  server.use(
    http.post(ARCHIVE_URL, () => {
      calls += 1;
      return answer();
    }),
  );
  return () => calls;
}

/** Answers the n-th restore request with the n-th answer and records the request bodies. */
function serveRestore(...answers: ReadonlyArray<() => Response>): unknown[] {
  const bodies: unknown[] = [];
  server.use(
    http.post(RESTORE_URL, async ({ request }) => {
      bodies.push(await request.json());
      const answer = answers[bodies.length - 1];
      if (answer === undefined) throw new Error(`Unexpected restore request ${bodies.length}`);
      return answer();
    }),
  );
  return bodies;
}

function archived(): Response {
  return HttpResponse.json(ARCHIVED_PROFILE);
}

function restored(): Response {
  return HttpResponse.json({ ...ACTIVE_PROFILE, changedVariantCount: CHANGED_VARIANT_COUNT });
}

function refused(status: number, code: string): () => Response {
  return () => HttpResponse.json(problemApiError(status, code).problem, { status });
}

const RESTORE_CASES: ReadonlyArray<{ links: RestoreLinksMode }> = [
  { links: 'KEEP' },
  { links: 'REMOVE' },
];

const STALE_ROW_CASES: ReadonlyArray<{ status: number; code: string }> = [
  { status: 409, code: 'COST_PROFILE_NOT_ARCHIVED' },
  { status: 404, code: 'COST_PROFILE_NOT_FOUND' },
];

describe('useCostProfileRowFlows', () => {
  beforeEach(() => {
    toastSuccess.mockClear();
    serveImpact();
  });

  it('startArchive opens the archive gate with a loading preview and sends no archive request', async () => {
    const preview = hold();
    server.use(
      http.post(IMPACT_URL, async () => {
        await preview.promise;
        return HttpResponse.json(PREVIEW);
      }),
    );
    const archiveCalls = serveArchive(archived);
    const { user, onClosed } = renderHost();

    await user.click(screen.getByRole('button', { name: ARCHIVE_ROW }));

    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByRole('status', { name: tImpact('loading') })).toBeInTheDocument();
    const confirm = within(dialog).getByRole('button', { name: CONFIRM_ARCHIVE });
    expect(confirm).toBeDisabled();

    preview.release();
    await waitFor(() => expect(confirm).toBeEnabled());
    expect(archiveCalls()).toBe(0);

    // A cancelled archive leaves the row where it was.
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));
    await dialogClosed();
    expect(archiveCalls()).toBe(0);
    expect(onClosed.mock.calls).toEqual([[{ profileId: PROFILE_ID, rowLeft: false }]]);
  });

  it('confirming the archive sends one archive request and reports rowLeft true', async () => {
    const archiveCalls = serveArchive(archived);
    const { user, onClosed } = renderHost();
    const dialog = await openConfirm(user, ARCHIVE_ROW);

    await user.click(within(dialog).getByRole('button', { name: CONFIRM_ARCHIVE }));

    await dialogClosed();
    expect(archiveCalls()).toBe(1);
    expect(onClosed.mock.calls).toEqual([[{ profileId: PROFILE_ID, rowLeft: true }]]);
  });

  it('a failed archive keeps its confirm open and the row in its list', async () => {
    const archiveCalls = serveArchive(refused(403, 'FORBIDDEN'));
    const { user, onClosed } = renderHost();
    const dialog = await openConfirm(user, ARCHIVE_ROW);
    const confirm = within(dialog).getByRole('button', { name: CONFIRM_ARCHIVE });

    await user.click(confirm);
    await waitFor(() => expect(archiveCalls()).toBe(1));
    await waitFor(() => expect(confirm).toBeEnabled());

    expect(screen.getByRole('alertdialog')).toBe(dialog);
    expect(onClosed).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole('button', { name: tCommon('cancel') }));
    await dialogClosed();
    expect(onClosed.mock.calls).toEqual([[{ profileId: PROFILE_ID, rowLeft: false }]]);
  });

  it('startRestore resets a remove choice made in an earlier run', async () => {
    const bodies = serveRestore(restored);
    const { user } = renderHost();
    const first = await openConfirm(user, RESTORE_ROW);
    await user.click(within(first).getByRole('button', { name: CHOOSE_REMOVE }));
    expect(within(first).getByRole('status')).toHaveTextContent('REMOVE');
    await user.click(within(first).getByRole('button', { name: tCommon('cancel') }));
    await dialogClosed();

    const second = await openConfirm(user, RESTORE_ROW);
    expect(within(second).getByRole('status')).toHaveTextContent('KEEP');
    await user.click(within(second).getByRole('button', { name: CONFIRM_RESTORE }));

    await dialogClosed();
    expect(bodies).toEqual([{ links: 'KEEP' }]);
  });

  it.each(RESTORE_CASES)(
    'a confirmed restore sends the links read at confirm time and toasts the server count ($links)',
    async ({ links }) => {
      const bodies = serveRestore(restored);
      const { user, onClosed } = renderHost();
      const dialog = await openConfirm(user, RESTORE_ROW);
      // The choice is made after the flow started, so the action must read it when it runs.
      if (links === 'REMOVE') {
        await user.click(within(dialog).getByRole('button', { name: CHOOSE_REMOVE }));
      }

      await user.click(within(dialog).getByRole('button', { name: CONFIRM_RESTORE }));

      await dialogClosed();
      expect(bodies).toEqual([{ links }]);
      expect(toastSuccess.mock.calls).toEqual([
        [tRestore(RESTORE_TOAST_KEY[links], { count: CHANGED_VARIANT_COUNT })],
      ]);
      expect(onClosed.mock.calls).toEqual([[{ profileId: PROFILE_ID, rowLeft: true }]]);
    },
  );

  it.each(STALE_ROW_CASES)(
    'a $status $code resolves with rowLeft true and no success toast',
    async ({ status, code }) => {
      const bodies = serveRestore(refused(status, code));
      const { user, onClosed } = renderHost();
      const dialog = await openConfirm(user, RESTORE_ROW);

      await user.click(within(dialog).getByRole('button', { name: CONFIRM_RESTORE }));

      await dialogClosed();
      expect(bodies).toHaveLength(1);
      expect(onClosed.mock.calls).toEqual([[{ profileId: PROFILE_ID, rowLeft: true }]]);
      expect(toastSuccess).not.toHaveBeenCalled();
    },
  );

  it('a 403 resolves with rowLeft false', async () => {
    const bodies = serveRestore(refused(403, 'FORBIDDEN'));
    const { user, onClosed } = renderHost();
    const dialog = await openConfirm(user, RESTORE_ROW);

    await user.click(within(dialog).getByRole('button', { name: CONFIRM_RESTORE }));

    await dialogClosed();
    expect(bodies).toHaveLength(1);
    expect(onClosed.mock.calls).toEqual([[{ profileId: PROFILE_ID, rowLeft: false }]]);
    expect(toastSuccess).not.toHaveBeenCalled();
  });

  it('a 503 rejects, so the confirm stays open', async () => {
    const bodies = serveRestore(refused(503, 'COST_WRITE_BUSY'), restored);
    const { user, onClosed } = renderHost();
    const dialog = await openConfirm(user, RESTORE_ROW);
    const confirm = within(dialog).getByRole('button', { name: CONFIRM_RESTORE });

    await user.click(confirm);
    await waitFor(() => expect(bodies).toHaveLength(1));
    await waitFor(() => expect(confirm).toBeEnabled());

    expect(screen.getByRole('alertdialog')).toBe(dialog);
    expect(onClosed).not.toHaveBeenCalled();
    expect(toastSuccess).not.toHaveBeenCalled();

    // The open confirm still holds the action: the retry goes through.
    await user.click(confirm);
    await dialogClosed();
    expect(bodies).toHaveLength(2);
    expect(onClosed.mock.calls).toEqual([[{ profileId: PROFILE_ID, rowLeft: true }]]);
  });
});
