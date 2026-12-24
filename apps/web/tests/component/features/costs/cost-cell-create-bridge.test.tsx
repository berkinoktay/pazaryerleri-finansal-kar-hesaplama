import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it, vi } from 'vitest';

import { CostCellCreateBridge } from '@/features/costs/components/cost-cell-create-bridge';
import { costsKeys } from '@/features/costs/hooks/costs-keys';
import {
  CostChargeBasis,
  CostProfileType,
  type ListVariantCostProfilesResponse,
} from '@/features/costs/types/cost-profile.types';

import trMessages from '../../../../messages/tr.json';
import { makeCostProfile, makeVariantCostProfilesResponse } from '../../../helpers/cost-fixtures';
import { chargeBasisRadio, pickFormVatRate } from '../../../helpers/cost-profile-form';
import { render, screen, waitFor } from '../../../helpers/render';
import { server, http, HttpResponse } from '../../../helpers/msw';

// Turkish copy comes from the catalog so the new tests stay ASCII.
const costForm = trMessages.costs.form;

// ─── Constants ───────────────────────────────────────────────────────────────

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const VARIANT_ID = 'variant-uuid-001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const NEW_PROFILE_ID = 'new-profile-uuid-001';
const TEST_API_BASE = 'http://localhost:3001';

const newProfile = {
  id: NEW_PROFILE_ID,
  organizationId: ORG_ID,
  storeId: STORE_ID,
  name: 'Yeni Maliyet',
  type: 'COGS',
  amountGross: '30.00',
  vatRate: 18,
  note: null,
  archivedAt: null,
  createdBy: null,
  updatedBy: null,
  createdAt: '2026-05-09T00:00:00Z',
  updatedAt: '2026-05-09T00:00:00Z',
};

// ─── Tests ───────────────────────────────────────────────────────────────────

describe('CostCellCreateBridge', () => {
  it('opens the create dialog when open=true', () => {
    render(
      <CostCellCreateBridge
        orgId={ORG_ID}
        variantId={VARIANT_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
      />,
    );
    // The dialog renders with the create title
    expect(screen.getByText('Yeni maliyet profili')).toBeInTheDocument();
  });

  it('with the extra expense type preset, the dialog is titled for a new extra expense', () => {
    render(
      <CostCellCreateBridge
        orgId={ORG_ID}
        variantId={VARIANT_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
        presetType={CostProfileType.OTHER}
      />,
    );

    expect(
      screen.getByRole('dialog', { name: trMessages.costs.createDialog.extraTitle }),
    ).toBeInTheDocument();
  });

  it('does not render dialog content when open=false', () => {
    render(
      <CostCellCreateBridge
        orgId={ORG_ID}
        variantId={VARIANT_ID}
        storeId={STORE_ID}
        open={false}
        onOpenChange={() => {}}
      />,
    );
    expect(screen.queryByText('Yeni maliyet profili')).toBeNull();
  });

  it('after dialog success, calls attach mutation with new profile id + variant id', async () => {
    let attachPayload: { profileIds: string[]; variantIds: string[] } | null = null;

    server.use(
      http.post(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(newProfile, { status: 201 }),
      ),
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/attach`,
        async ({ request }) => {
          attachPayload = (await request.json()) as { profileIds: string[]; variantIds: string[] };
          return HttpResponse.json({ attached: 1, changedVariantCount: 1 });
        },
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json({
          data: [newProfile],
          meta: { nextCursor: null, hasMore: false },
        }),
      ),
    );

    const { user } = render(
      <CostCellCreateBridge
        orgId={ORG_ID}
        variantId={VARIANT_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
      />,
    );

    // Fill in the required fields: name, amount and VAT rate (the type has a default)
    const nameInput = screen.getByLabelText('Maliyet adı');
    await user.clear(nameInput);
    await user.type(nameInput, 'Yeni Maliyet');

    const amountInput = screen.getByLabelText('Maliyet (KDV dahil)');
    await user.clear(amountInput);
    await user.type(amountInput, '30,00');
    await pickFormVatRate(user, '20');

    // Submit
    const submitButton = screen.getByRole('button', { name: 'Kaydet' });
    await user.click(submitButton);

    await waitFor(() => {
      expect(attachPayload).not.toBeNull();
      expect(attachPayload?.profileIds).toContain(NEW_PROFILE_ID);
      expect(attachPayload?.variantIds).toContain(VARIANT_ID);
    });
  });

  it('calls onChanged after create-and-attach', async () => {
    let attachCalls = 0;
    server.use(
      http.post(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json(newProfile, { status: 201 }),
      ),
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/attach`,
        () => {
          attachCalls += 1;
          return HttpResponse.json({ attached: 1, changedVariantCount: 1 });
        },
      ),
      http.get(`${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`, () =>
        HttpResponse.json({
          data: [newProfile],
          meta: { nextCursor: null, hasMore: false },
        }),
      ),
    );
    const onChanged = vi.fn();

    const { user } = render(
      <CostCellCreateBridge
        orgId={ORG_ID}
        variantId={VARIANT_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
        onChanged={onChanged}
      />,
    );

    const nameInput = screen.getByLabelText(costForm.fields.name);
    await user.clear(nameInput);
    await user.type(nameInput, 'Yeni Maliyet');

    const amountInput = screen.getByLabelText(costForm.fields.amountGross);
    await user.clear(amountInput);
    await user.type(amountInput, '30,00');
    await pickFormVatRate(user, '20');

    await user.click(screen.getByRole('button', { name: costForm.submit }));

    await waitFor(() => expect(onChanged).toHaveBeenCalledTimes(1));
    expect(attachCalls).toBe(1);
  });

  it("the popover's new extra expense creates and attaches a per-order profile", async () => {
    const createdBodies: unknown[] = [];
    const attachBodies: unknown[] = [];
    server.use(
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`,
        async ({ request }) => {
          createdBodies.push(await request.json());
          return HttpResponse.json(
            makeCostProfile({
              id: NEW_PROFILE_ID,
              name: 'Kutu',
              type: CostProfileType.OTHER,
              chargeBasis: CostChargeBasis.PER_ORDER,
              amountGross: '4.00',
            }),
            { status: 201 },
          );
        },
      ),
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/attach`,
        async ({ request }) => {
          attachBodies.push(await request.json());
          return HttpResponse.json({ attached: 1, changedVariantCount: 1 });
        },
      ),
    );
    const { user } = render(
      <CostCellCreateBridge
        orgId={ORG_ID}
        variantId={VARIANT_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
        presetType={CostProfileType.OTHER}
      />,
    );

    await user.click(chargeBasisRadio(CostChargeBasis.PER_ORDER));
    await user.type(screen.getByLabelText(costForm.fields.name), 'Kutu');
    await user.type(screen.getByLabelText(costForm.fields.amountGross), '4,00');
    await pickFormVatRate(user, '20');
    await user.click(screen.getByRole('button', { name: costForm.submit }));

    await waitFor(() => expect(attachBodies).toHaveLength(1));
    expect(createdBodies).toHaveLength(1);
    expect(createdBodies[0]).toMatchObject({
      type: CostProfileType.OTHER,
      chargeBasis: CostChargeBasis.PER_ORDER,
      amountGross: '4.00',
    });
    expect(attachBodies[0]).toMatchObject({
      profileIds: [NEW_PROFILE_ID],
      variantIds: [VARIANT_ID],
    });
  });

  it('with a preset type, the created profile is in the cached attachments before the attach answers', async () => {
    const created = makeCostProfile({
      id: NEW_PROFILE_ID,
      name: 'Kutu',
      type: CostProfileType.OTHER,
      amountGross: '30.00',
    });
    let releaseAttach = (): void => {};
    const attachHeld = new Promise<void>((resolve) => {
      releaseAttach = resolve;
    });
    const createdBodies: unknown[] = [];
    let attachCalls = 0;
    server.use(
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profiles`,
        async ({ request }) => {
          createdBodies.push(await request.json());
          return HttpResponse.json(created, { status: 201 });
        },
      ),
      http.post(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/cost-profile-attachments/attach`,
        async () => {
          attachCalls += 1;
          await attachHeld;
          return HttpResponse.json({ attached: 1, changedVariantCount: 1 });
        },
      ),
      http.get(
        `${TEST_API_BASE}/v1/organizations/${ORG_ID}/variants/${VARIANT_ID}/cost-profiles`,
        () => HttpResponse.json(makeVariantCostProfilesResponse({ data: [created] })),
      ),
    );
    // A cache that keeps an entry without observers, as an open popover's would be.
    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, gcTime: 60_000, staleTime: 0 },
        mutations: { retry: false },
      },
    });
    queryClient.setQueryData(
      costsKeys.variantAttachments(VARIANT_ID),
      makeVariantCostProfilesResponse(),
    );

    const { user } = render(
      <CostCellCreateBridge
        orgId={ORG_ID}
        variantId={VARIANT_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
        presetType={CostProfileType.OTHER}
      />,
      { queryClient },
    );

    // The preset hides the type select.
    expect(screen.queryByText(costForm.fields.type)).toBeNull();
    await user.type(screen.getByLabelText(costForm.fields.name), 'Kutu');
    await user.type(screen.getByLabelText(costForm.fields.amountGross), '30,00');
    await pickFormVatRate(user, '20');

    try {
      await user.click(screen.getByRole('button', { name: costForm.submit }));
      await waitFor(() => expect(attachCalls).toBe(1));

      expect(createdBodies[0]).toMatchObject({ type: CostProfileType.OTHER });
      const cached = queryClient.getQueryData<ListVariantCostProfilesResponse>(
        costsKeys.variantAttachments(VARIANT_ID),
      );
      expect(cached?.data.map((profile) => profile.id)).toEqual([NEW_PROFILE_ID]);
    } finally {
      releaseAttach();
    }
  });
});
