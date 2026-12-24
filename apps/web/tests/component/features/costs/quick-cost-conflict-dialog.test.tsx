import { formatCurrency } from '@pazarsync/utils';
import { type JsonBodyType } from 'msw';
import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { QuickCostConflictDialog } from '@/features/costs/components/quick-cost-conflict-dialog';
import {
  useQuickCostEntry,
  type QuickCostEntryMode,
  type QuickCostSubmitInput,
} from '@/features/costs/hooks/use-quick-cost-entry';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

import trMessages from '../../../../messages/tr.json';
import { problemApiError, validationApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { render, screen, waitFor } from '../../../helpers/render';

// Copy comes from the catalog so the tests stay ASCII.
const tConflict = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickConflict',
});
const tImpact = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'todayImpact' });
const tEditConfirm = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.editConfirm',
});
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });
const tQuickCostErrors = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickCost.errors',
});

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const VARIANT_ID = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const PROFILE_ID = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const SECOND_PROFILE_ID = 'eeeeeeee-eeee-eeee-eeee-eeeeeeeeeeee';
const API = `http://localhost:3001/v1/organizations/${ORG_ID}`;
const QUICK_COSTS_URL = `${API}/quick-costs`;
const PROFILE_URL = `${API}/cost-profiles/${PROFILE_ID}`;
const IMPACT_URL = `${API}/stores/${STORE_ID}/live-performance/today-order-impact`;

const AMOUNT = '150.00';
const VAT_RATE = 10;
const PROFILE_NAME = 'Supplier price';
const PROFILE_AMOUNT = '25.00';
const PROFILE_VAT_RATE = 18;
const SUBMIT_LABEL = 'submit-quick-cost';
const CONFLICT_STATUS = 409;
const VALIDATION_STATUS = 422;

const PROFILE = makeCostProfile({
  id: PROFILE_ID,
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: PROFILE_NAME,
  amountGross: PROFILE_AMOUNT,
  vatRate: PROFILE_VAT_RATE,
});

function makeImpact(overrides: Partial<TodayOrderImpact> = {}): TodayOrderImpact {
  return {
    businessDate: '2026-01-01',
    changedOrderCount: 4,
    uncalculableOrderCount: 0,
    recalculatedOrderCount: 4,
    linkedProductCount: 1,
    linkedVariantCount: 2,
    linkedNotOnSaleVariantCount: 0,
    otherProductCount: 0,
    sharedAcrossProducts: false,
    otherProducts: [],
    ...overrides,
  };
}

interface Traffic {
  puts: unknown[];
  patches: unknown[];
  previews: unknown[];
  profileReads: () => number;
}

interface ServeOptions {
  meta?: Readonly<Record<string, unknown>>;
  /** How a detach retry answers; defaults to a save. */
  retry?: { status: number; body: JsonBodyType };
  impact?: TodayOrderImpact | 'fail';
  /** Holds every detach retry until the returned promise's resolver runs. */
  retryGate?: Promise<void>;
}

// The first PUT answers the conflict; a retry with detach answers `retry`.
function serve(options: ServeOptions = {}): Traffic {
  const meta = options.meta ?? { profileIds: [PROFILE_ID], allLinksSingleQuantity: true };
  const retry = options.retry ?? {
    status: 200,
    body: { changedVariantCount: 1, bufferEntriesPromoted: 0 },
  };
  const impact = options.impact ?? makeImpact();
  const traffic: Traffic = { puts: [], patches: [], previews: [], profileReads: () => 0 };
  let profileReads = 0;
  traffic.profileReads = () => profileReads;
  server.use(
    http.put(QUICK_COSTS_URL, async ({ request }) => {
      const body: unknown = await request.json();
      traffic.puts.push(body);
      const detach =
        typeof body === 'object' &&
        body !== null &&
        'detachPurchaseProfiles' in body &&
        body.detachPurchaseProfiles === true;
      if (!detach) {
        const problem = problemApiError(
          CONFLICT_STATUS,
          'QUICK_COST_PURCHASE_PROFILE_CONFLICT',
          meta,
        ).problem;
        return HttpResponse.json(problem, { status: CONFLICT_STATUS });
      }
      if (options.retryGate !== undefined) await options.retryGate;
      return HttpResponse.json(retry.body, { status: retry.status });
    }),
    http.patch(PROFILE_URL, async ({ request }) => {
      traffic.patches.push(await request.json());
      return HttpResponse.json(PROFILE);
    }),
    http.get(PROFILE_URL, () => {
      profileReads += 1;
      return HttpResponse.json(PROFILE);
    }),
    http.post(IMPACT_URL, async ({ request }) => {
      traffic.previews.push(await request.json());
      if (impact === 'fail') {
        return HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 });
      }
      return HttpResponse.json(impact);
    }),
  );
  return traffic;
}

interface HarnessProps {
  mode?: QuickCostEntryMode;
  onVatRequired?: (input: QuickCostSubmitInput, detachedProfileIds: string[]) => void;
}

// Submits through the entry and mounts the dialog only while a conflict is held,
// as the cell and the popover do.
function Harness({ mode = 'SINGLE', onVatRequired = () => {} }: HarnessProps) {
  const entry = useQuickCostEntry({
    orgId: ORG_ID,
    storeId: STORE_ID,
    mode,
    variantIds: [VARIANT_ID],
  });
  return (
    <>
      <button
        type="button"
        onClick={() => void entry.submit({ amountGross: AMOUNT, vatRate: VAT_RATE })}
      >
        {SUBMIT_LABEL}
      </button>
      {entry.conflictState !== null ? (
        <QuickCostConflictDialog
          orgId={ORG_ID}
          storeId={STORE_ID}
          entry={entry}
          mode={mode}
          {...(mode === 'BULK' ? {} : { originVariantId: VARIANT_ID })}
          onVatRequired={onVatRequired}
        />
      ) : null}
    </>
  );
}

async function openDialog(props: HarnessProps = {}) {
  const rendered = render(<Harness {...props} />);
  await rendered.user.click(screen.getByRole('button', { name: SUBMIT_LABEL }));
  await screen.findByRole('dialog');
  return rendered;
}

describe('QuickCostConflictDialog with one profile', () => {
  it('shows the profile, its current amount and the rows the update reaches', async () => {
    // The reached count differs, so the note is shown to read the recalculated one.
    const traffic = serve({
      impact: makeImpact({ changedOrderCount: 5, recalculatedOrderCount: 4 }),
    });
    await openDialog();

    expect(
      await screen.findByText(
        tConflict('profileCurrent', {
          name: PROFILE_NAME,
          amount: formatCurrency(PROFILE_AMOUNT),
        }),
      ),
    ).toBeInTheDocument();
    expect(
      screen.getByText(tConflict('single.description', { name: PROFILE_NAME })),
    ).toBeInTheDocument();
    expect(
      await screen.findByText(tConflict('updateProfileImpact', { count: 2, notOnSale: 0 })),
    ).toBeInTheDocument();
    expect(screen.getByText(tImpact('note', { count: 4 }))).toBeInTheDocument();
    expect(traffic.previews).toEqual([
      { kind: 'COST_PROFILE_EDIT', profileId: PROFILE_ID, originVariantId: VARIANT_ID },
    ]);
  });

  it('counts sibling sizes on the profile: 3 linked variants read as 3 variants', async () => {
    serve({ impact: makeImpact({ linkedVariantCount: 3, otherProductCount: 0 }) });
    await openDialog();

    expect(
      await screen.findByText(tConflict('updateProfileImpact', { count: 3, notOnSale: 0 })),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(tConflict('updateProfileImpact', { count: 1, notOnSale: 0 })),
    ).not.toBeInTheDocument();
  });

  it('states the variants not on sale: 12 linked, 2 not on sale', async () => {
    serve({ impact: makeImpact({ linkedVariantCount: 12, linkedNotOnSaleVariantCount: 2 }) });
    await openDialog();

    expect(
      await screen.findByText(tConflict('updateProfileImpact', { count: 12, notOnSale: 2 })),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(tConflict('updateProfileImpact', { count: 12, notOnSale: 0 })),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/ürün kullanıyor/)).not.toBeInTheDocument();
  });

  it('hides the not-on-sale clause when every linked variant is on sale', async () => {
    serve({ impact: makeImpact({ linkedVariantCount: 3, linkedNotOnSaleVariantCount: 0 }) });
    await openDialog();

    expect(
      await screen.findByText(tConflict('updateProfileImpact', { count: 3, notOnSale: 0 })),
    ).toBeInTheDocument();
    // Read from the rendered text, not from the catalog, so a broken empty branch fails here.
    expect(screen.queryByText(/satışta değil/)).not.toBeInTheDocument();
  });

  it('one linked variant reads as only this product', async () => {
    serve({ impact: makeImpact({ linkedVariantCount: 1 }) });
    await openDialog();

    expect(
      await screen.findByText(tConflict('updateProfileImpact', { count: 1, notOnSale: 0 })),
    ).toBeInTheDocument();
  });

  it('says the profile keeps its own VAT rate', async () => {
    serve();
    await openDialog();

    expect(
      await screen.findByText(tConflict('profileVatUnchanged', { rate: PROFILE_VAT_RATE })),
    ).toBeInTheDocument();
  });

  it('Cancel has the first focus, so an Enter writes nothing', async () => {
    const traffic = serve();
    const { user } = await openDialog();
    const cancel = screen.getByRole('button', { name: tCommon('cancel') });

    await waitFor(() => expect(cancel).toHaveFocus());
    await user.keyboard('{Enter}');

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(traffic.puts).toHaveLength(1);
    expect(traffic.patches).toHaveLength(0);
  });

  it('"Only this product" sends one PUT with detach true and closes', async () => {
    const traffic = serve();
    const { user } = await openDialog();

    await user.click(screen.getByRole('button', { name: tConflict('onlyThis') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(traffic.puts).toHaveLength(2);
    expect(traffic.puts[1]).toEqual({
      target: { kind: 'VARIANTS', variantIds: [VARIANT_ID] },
      amountGross: AMOUNT,
      vatRate: VAT_RATE,
      detachPurchaseProfiles: true,
    });
    expect(traffic.patches).toHaveLength(0);
  });

  it('"Only this product" answered by a VAT refusal closes and hands the answer to the owner', async () => {
    serve({
      retry: {
        status: VALIDATION_STATUS,
        body: validationApiError([{ field: 'vatRate', code: 'QUICK_COST_VAT_RATE_REQUIRED' }])
          .problem,
      },
    });
    const onVatRequired = vi.fn();
    const { user } = await openDialog({ onVatRequired });

    await user.click(screen.getByRole('button', { name: tConflict('onlyThis') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(onVatRequired).toHaveBeenCalledTimes(1);
    expect(onVatRequired).toHaveBeenCalledWith({ amountGross: AMOUNT, vatRate: VAT_RATE }, [
      PROFILE_ID,
    ]);
  });

  it('"Only this product" answered by an amount refusal shows its message and stays open', async () => {
    serve({
      retry: {
        status: VALIDATION_STATUS,
        body: validationApiError([{ field: 'amountGross', code: 'AMOUNT_TOO_LARGE' }]).problem,
      },
    });
    const onVatRequired = vi.fn();
    const { user } = await openDialog({ onVatRequired });

    await user.click(screen.getByRole('button', { name: tConflict('onlyThis') }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      tQuickCostErrors('AMOUNT_TOO_LARGE'),
    );
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(onVatRequired).not.toHaveBeenCalled();
  });

  it('"Update the profile" sends one PATCH, no PUT, and closes without a second dialog', async () => {
    const traffic = serve();
    const { user } = await openDialog();

    const update = await screen.findByRole('button', { name: tConflict('updateProfile') });
    await waitFor(() => expect(update).toBeEnabled());
    await user.click(update);

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(traffic.patches).toEqual([{ amountGross: AMOUNT }]);
    expect(traffic.puts).toHaveLength(1);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('Cancel sends nothing and closes', async () => {
    const traffic = serve();
    const { user } = await openDialog();

    await user.click(screen.getByRole('button', { name: tCommon('cancel') }));

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(traffic.puts).toHaveLength(1);
    expect(traffic.patches).toHaveLength(0);
  });

  it('a failed preview shows the unknown-impact text and keeps the option', async () => {
    serve({ impact: 'fail' });
    await openDialog();

    expect(await screen.findByText(tEditConfirm('unknownDescription'))).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByRole('button', { name: tConflict('updateProfile') })).toBeEnabled(),
    );
  });

  it('"Update the profile" stays disabled until the preview has answered', async () => {
    let release: () => void = () => {};
    const previewGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const traffic = serve();
    server.use(
      http.post(IMPACT_URL, async () => {
        await previewGate;
        return HttpResponse.json(makeImpact());
      }),
    );
    const { user } = await openDialog();

    const update = await screen.findByRole('button', { name: tConflict('updateProfile') });
    // The profile is on screen; the impact lines are not.
    await screen.findByText(tConflict('profileVatUnchanged', { rate: PROFILE.vatRate }));
    expect(update).toBeDisabled();
    await user.click(update);
    expect(traffic.patches).toHaveLength(0);

    release();
    await waitFor(() => expect(update).toBeEnabled());
  });

  it('"Update the profile" stays disabled until the profile is on screen', async () => {
    let release: () => void = () => {};
    const profileGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const traffic = serve();
    server.use(
      http.get(PROFILE_URL, async () => {
        await profileGate;
        return HttpResponse.json(PROFILE);
      }),
    );
    const { user } = await openDialog();

    const update = await screen.findByRole('button', { name: tConflict('updateProfile') });
    expect(update).toBeDisabled();
    await user.click(update);
    expect(traffic.patches).toHaveLength(0);

    release();
    await waitFor(() => expect(update).toBeEnabled());
  });

  it('a profile that cannot be read is not offered for an update; the other choices stay', async () => {
    const traffic = serve();
    server.use(
      http.get(PROFILE_URL, () =>
        HttpResponse.json(problemApiError(500, 'INTERNAL_ERROR').problem, { status: 500 }),
      ),
    );
    await openDialog();

    expect(
      await screen.findByText(tConflict('single.descriptionNoUpdate', { count: 1 })),
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: tConflict('updateProfile') })).toBeNull();
    expect(screen.getByRole('button', { name: tConflict('onlyThis') })).toBeEnabled();
    expect(screen.getByRole('button', { name: tCommon('cancel') })).toBeEnabled();
    expect(traffic.patches).toHaveLength(0);
  });

  it('every button is disabled while a write is in flight', async () => {
    let release: () => void = () => {};
    const retryGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    serve({ retryGate });
    const { user } = await openDialog();

    await user.click(screen.getByRole('button', { name: tConflict('onlyThis') }));

    await waitFor(() =>
      expect(screen.getByRole('button', { name: tCommon('cancel') })).toBeDisabled(),
    );
    expect(screen.getByRole('button', { name: tConflict('updateProfile') })).toBeDisabled();
    expect(screen.getByRole('button', { name: tConflict('onlyThis') })).toBeDisabled();

    release();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });
});

describe('QuickCostConflictDialog without a profile update', () => {
  it('two profile ids: no update option, the no-update text, no profile or preview request', async () => {
    const traffic = serve({
      meta: { profileIds: [PROFILE_ID, SECOND_PROFILE_ID], allLinksSingleQuantity: true },
    });
    await openDialog();

    // The title counts the two purchase profiles instead of naming a single one.
    expect(
      screen.getByRole('dialog', { name: tConflict('single.title', { count: 2 }) }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(tConflict('single.descriptionNoUpdate', { count: 2 })),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: tConflict('updateProfile') }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: tConflict('onlyThis') })).toBeEnabled();
    // Give a stray profile read or preview a chance to fire before counting.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(traffic.profileReads()).toBe(0);
    expect(traffic.previews).toHaveLength(0);
  });

  it('a link with a quantity above 1: only this product is offered, no profile or preview request', async () => {
    const traffic = serve({
      meta: { profileIds: [PROFILE_ID], allLinksSingleQuantity: false },
    });
    await openDialog();

    expect(
      screen.getByRole('dialog', { name: tConflict('single.title', { count: 1 }) }),
    ).toBeInTheDocument();
    expect(
      screen.getByText(tConflict('single.descriptionNoUpdate', { count: 1 })),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: tConflict('updateProfile') }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: tConflict('onlyThis') })).toBeEnabled();
    expect(screen.getByRole('button', { name: tCommon('cancel') })).toBeEnabled();
    // Give a stray profile read or preview a chance to fire before counting.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(traffic.profileReads()).toBe(0);
    expect(traffic.previews).toHaveLength(0);
  });

  it('BULK counts the conflicting products and offers writing to all of them', async () => {
    serve({
      meta: {
        profileIds: [PROFILE_ID],
        conflictingVariantCount: 3,
        targetVariantCount: 5,
        allLinksSingleQuantity: true,
      },
    });
    await openDialog({ mode: 'BULK' });

    expect(screen.getByText(tConflict('bulk.title'))).toBeInTheDocument();
    expect(screen.getByText(tConflict('bulk.description', { count: 3 }))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: tConflict('writeToAll') })).toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: tConflict('updateProfile') }),
    ).not.toBeInTheDocument();
  });
});
