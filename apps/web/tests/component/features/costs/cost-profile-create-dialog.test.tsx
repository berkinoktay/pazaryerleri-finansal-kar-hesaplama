import { createTranslator } from 'next-intl';
import { describe, expect, it } from 'vitest';

import { CostProfileCreateDialog } from '@/features/costs/components/cost-profile-create-dialog';
import { CostProfileType } from '@/features/costs/types/cost-profile.types';

import trMessages from '../../../../messages/tr.json';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { render, screen, waitFor } from '../../../helpers/render';

// Copy comes from the catalog so the tests stay ASCII.
const tForm = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.form' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILES_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles`;

describe('CostProfileCreateDialog', () => {
  it('without a preset type the seller picks the type', () => {
    render(
      <CostProfileCreateDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
      />,
    );

    // The legacy costs page keeps its six-type select.
    expect(screen.getByText(tForm('fields.type'))).toBeInTheDocument();
  });

  it('with a preset type the select is hidden and the profile is created with that type', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.post(PROFILES_URL, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(makeCostProfile({ type: CostProfileType.OTHER }), {
          status: 201,
        });
      }),
    );
    const { user } = render(
      <CostProfileCreateDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
        presetType={CostProfileType.OTHER}
      />,
    );

    expect(screen.queryByText(tForm('fields.type'))).toBeNull();
    await user.type(screen.getByLabelText(tForm('fields.name')), 'Kutu');
    await user.type(screen.getByLabelText(tForm('fields.amountGross')), '30,00');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({
      type: CostProfileType.OTHER,
      name: 'Kutu',
      amountGross: '30.00',
      storeId: STORE_ID,
    });
  });

  it('reads a dot followed by two digits as the decimal separator', async () => {
    const bodies: unknown[] = [];
    server.use(
      http.post(PROFILES_URL, async ({ request }) => {
        bodies.push(await request.json());
        return HttpResponse.json(makeCostProfile({ type: CostProfileType.OTHER }), {
          status: 201,
        });
      }),
    );
    const { user } = render(
      <CostProfileCreateDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
        presetType={CostProfileType.OTHER}
      />,
    );

    await user.type(screen.getByLabelText(tForm('fields.name')), 'Kutu');
    await user.type(screen.getByLabelText(tForm('fields.amountGross')), '12.50');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ type: CostProfileType.OTHER, amountGross: '12.50' });
  });
});
