import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { COST_PROFILE_NAME_MAX_LENGTH, COST_PROFILE_NOTE_MAX_LENGTH } from '@pazarsync/utils';

import { CostProfileCreateDialog } from '@/features/costs/components/cost-profile-create-dialog';
import { CostChargeBasis, CostProfileType } from '@/features/costs/types/cost-profile.types';

import trMessages from '../../../../messages/tr.json';
import { validationApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import {
  chargeBasisRadio,
  pickFormVatRate,
  queryChargeBasisChoice,
} from '../../../helpers/cost-profile-form';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { render, screen, waitFor, within } from '../../../helpers/render';

// Copy comes from the catalog so the tests stay ASCII.
const tForm = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.form' });
const tCreate = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.createDialog',
});
const tQuickCostErrors = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.quickCost.errors',
});
const tErrors = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.errors',
});
const tVatRates = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.vatRates',
});
const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});
const tTypes = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.types' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const PROFILES_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles`;

// Keeps the bodies of the create requests and answers each with a created profile.
function serveCreate(): { bodies: unknown[] } {
  const bodies: unknown[] = [];
  server.use(
    http.post(PROFILES_URL, async ({ request }) => {
      bodies.push(await request.json());
      return HttpResponse.json(makeCostProfile({ type: CostProfileType.OTHER }), {
        status: 201,
      });
    }),
  );
  return { bodies };
}

/** The field shows the message under itself: marked invalid and described by it. */
function expectMessageUnder(input: HTMLElement, message: HTMLElement): void {
  expect(input).toHaveAttribute('aria-invalid', 'true');
  expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(message.id);
}

describe('CostProfileCreateDialog', () => {
  describe('without a preset type the seller picks a role', () => {
    function renderPanelCreate(): ReturnType<typeof render> {
      return render(
        <CostProfileCreateDialog
          orgId={ORG_ID}
          storeId={STORE_ID}
          open={true}
          onOpenChange={() => {}}
        />,
      );
    }

    it('a radio group named by the field label offers the two roles, product cost checked', () => {
      renderPanelCreate();

      const group = screen.getByRole('radiogroup', { name: tForm('fields.type') });
      const radios = within(group).getAllByRole('radio');
      expect(radios).toHaveLength(2);
      expect(within(group).getByRole('radio', { name: tTypes('COGS') })).toBe(radios[0]);
      expect(within(group).getByRole('radio', { name: tTypes('OTHER') })).toBe(radios[1]);
      expect(radios[0]).toBeChecked();
      expect(radios[1]).not.toBeChecked();
      // No select and no read-only note on a create.
      expect(screen.queryByRole('combobox', { name: tForm('fields.type') })).toBeNull();
      expect(screen.queryByText(tForm('fields.typeLocked'))).toBeNull();
    });

    it('each role option shows its help line, read out as its description', () => {
      renderPanelCreate();

      for (const type of Object.values(CostProfileType)) {
        const help = screen.getByText(tForm(`typeHelp.${type}`));
        const radio = screen.getByRole('radio', { name: tTypes(type) });
        expect(radio.getAttribute('aria-describedby')?.split(' ')).toContain(help.id);
      }
    });

    it('the options stack vertically and every radio is named by its label', () => {
      renderPanelCreate();

      const group = screen.getByRole('radiogroup', { name: tForm('fields.type') });
      expect(group.className).toContain('flex-col');
      for (const type of Object.values(CostProfileType)) {
        expect(screen.getByLabelText(tTypes(type))).toHaveAttribute('role', 'radio');
      }
    });

    it('picking extra expense and saving sends type OTHER', async () => {
      const { bodies } = serveCreate();
      const { user } = renderPanelCreate();

      await user.click(screen.getByRole('radio', { name: tTypes('OTHER') }));
      expect(screen.getByRole('radio', { name: tTypes('OTHER') })).toBeChecked();
      await user.type(screen.getByLabelText(tForm('fields.name')), 'Kutu');
      await user.type(screen.getByLabelText(tForm('fields.amountGross')), '30,00');
      await pickFormVatRate(user, '20');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies[0]).toMatchObject({
        type: CostProfileType.OTHER,
        chargeBasis: CostChargeBasis.PER_UNIT,
      });
    });

    it('an extra expense sends the picked PER_ORDER', async () => {
      const { bodies } = serveCreate();
      const { user } = renderPanelCreate();

      await user.click(screen.getByRole('radio', { name: tTypes('OTHER') }));
      await user.click(chargeBasisRadio(CostChargeBasis.PER_ORDER));
      await user.type(screen.getByLabelText(tForm('fields.name')), 'Kutu');
      await user.type(screen.getByLabelText(tForm('fields.amountGross')), '4,00');
      await pickFormVatRate(user, '20');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies[0]).toMatchObject({
        type: CostProfileType.OTHER,
        chargeBasis: CostChargeBasis.PER_ORDER,
        amountGross: '4.00',
      });
    });

    it('switching to product cost drops the picked basis from the request and brings back the per-unit help of the amount', async () => {
      const { bodies } = serveCreate();
      const { user } = renderPanelCreate();

      await user.click(screen.getByRole('radio', { name: tTypes('OTHER') }));
      await user.click(chargeBasisRadio(CostChargeBasis.PER_ORDER));
      expect(screen.getByText(tForm('fields.amountGrossPerOrderHelp'))).toBeInTheDocument();

      await user.click(screen.getByRole('radio', { name: tTypes('COGS') }));
      expect(queryChargeBasisChoice()).toBeNull();
      expect(screen.getByText(tForm('fields.amountGrossHelp'))).toBeInTheDocument();
      expect(screen.queryByText(tForm('fields.amountGrossPerOrderHelp'))).toBeNull();

      await user.type(screen.getByLabelText(tForm('fields.name')), 'Kutu');
      await user.type(screen.getByLabelText(tForm('fields.amountGross')), '30,00');
      await pickFormVatRate(user, '20');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      await waitFor(() => expect(bodies).toHaveLength(1));
      expect(bodies[0]).toMatchObject({ type: CostProfileType.COGS });
      expect(bodies[0]).not.toHaveProperty('chargeBasis');
    });
  });

  it.each([
    ['the cost profiles panel', undefined, 'title', 'description'],
    ['a purchase section', CostProfileType.COGS, 'purchaseTitle', 'purchaseDescription'],
    ['an extra expenses section', CostProfileType.OTHER, 'extraTitle', 'extraDescription'],
  ] as const)(
    'opened from %s, the dialog is titled and described for that origin',
    (_origin, presetType, titleKey, descriptionKey) => {
      render(
        <CostProfileCreateDialog
          orgId={ORG_ID}
          storeId={STORE_ID}
          open={true}
          onOpenChange={() => {}}
          {...(presetType === undefined ? {} : { presetType })}
        />,
      );

      const dialog = screen.getByRole('dialog', { name: tCreate(titleKey) });
      expect(within(dialog).getByText(tCreate(descriptionKey))).toBeInTheDocument();
    },
  );

  it.each([
    ['the cost profiles panel', undefined],
    ['a purchase section', CostProfileType.COGS],
  ] as const)(
    'opened from %s, a new profile starts with no VAT rate and offers only the current rates',
    async (_origin, presetType) => {
      const { user } = render(
        <CostProfileCreateDialog
          orgId={ORG_ID}
          storeId={STORE_ID}
          open={true}
          onOpenChange={() => {}}
          {...(presetType === undefined ? {} : { presetType })}
        />,
      );
      const vatSelect = screen.getByRole('combobox', { name: tForm('fields.vatRate') });

      expect(vatSelect).toHaveTextContent(tForm('fields.vatRatePlaceholder'));

      await user.click(vatSelect);
      const options = within(await screen.findByRole('listbox')).getAllByRole('option');
      expect(options.map((option) => option.textContent)).toEqual([
        tVatRates('0'),
        tVatRates('1'),
        tVatRates('10'),
        tVatRates('20'),
      ]);
    },
  );

  it('saving without a VAT rate sends nothing, asks for one and focuses the select', async () => {
    const { bodies } = serveCreate();
    const { user } = render(
      <CostProfileCreateDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
        presetType={CostProfileType.COGS}
      />,
    );
    const vatSelect = screen.getByRole('combobox', { name: tForm('fields.vatRate') });

    await user.type(screen.getByLabelText(tForm('fields.name')), 'Kutu');
    await user.type(screen.getByLabelText(tForm('fields.amountGross')), '30,00');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    const message = await screen.findByText(tPopover('vatRequired'));
    expectMessageUnder(vatSelect, message);
    await waitFor(() => expect(vatSelect).toHaveFocus());
    expect(bodies).toHaveLength(0);
  });

  it('a picked rate is sent', async () => {
    const { bodies } = serveCreate();
    const { user } = render(
      <CostProfileCreateDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
        presetType={CostProfileType.COGS}
      />,
    );

    await user.type(screen.getByLabelText(tForm('fields.name')), 'Kutu');
    await user.type(screen.getByLabelText(tForm('fields.amountGross')), '30,00');
    // A save before the pick is refused in the form, so the one body that arrives is the
    // save after the pick.
    await user.click(screen.getByRole('button', { name: tForm('submit') }));
    await screen.findByText(tPopover('vatRequired'));
    await pickFormVatRate(user, '20');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ type: CostProfileType.COGS, vatRate: 20 });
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
    await pickFormVatRate(user, '20');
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
    await pickFormVatRate(user, '20');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ type: CostProfileType.OTHER, amountGross: '12.50' });
  });

  it('refuses a note longer than the limit and sends nothing; a note at the limit is sent', async () => {
    const { bodies } = serveCreate();
    const { user } = render(
      <CostProfileCreateDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
        presetType={CostProfileType.OTHER}
      />,
    );
    const noteInput = screen.getByLabelText(tForm('fields.note'));

    await user.type(screen.getByLabelText(tForm('fields.name')), 'Kutu');
    await user.type(screen.getByLabelText(tForm('fields.amountGross')), '30,00');
    await pickFormVatRate(user, '20');
    await user.click(noteInput);
    await user.paste('x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH + 1));
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    const message = await screen.findByText(
      tForm('validation.noteTooLong', { max: COST_PROFILE_NOTE_MAX_LENGTH }),
    );
    expectMessageUnder(noteInput, message);
    await waitFor(() => expect(noteInput).toHaveFocus());
    expect(bodies).toHaveLength(0);

    await user.clear(noteInput);
    await user.paste('x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH));
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ note: 'x'.repeat(COST_PROFILE_NOTE_MAX_LENGTH) });
  });

  it('a whitespace-only note on a new profile is left out of the body', async () => {
    const { bodies } = serveCreate();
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
    await user.type(screen.getByLabelText(tForm('fields.amountGross')), '30,00');
    await pickFormVatRate(user, '20');
    await user.type(screen.getByLabelText(tForm('fields.note')), '   ');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ name: 'Kutu', amountGross: '30.00', vatRate: 20 });
    expect(bodies[0]).not.toHaveProperty('note');
  });

  it('refuses a name longer than the limit with a message naming it and sends nothing; a name at the limit is sent', async () => {
    const { bodies } = serveCreate();
    const { user } = render(
      <CostProfileCreateDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={() => {}}
        presetType={CostProfileType.OTHER}
      />,
    );
    const nameInput = screen.getByLabelText(tForm('fields.name'));

    await user.click(nameInput);
    await user.paste('x'.repeat(COST_PROFILE_NAME_MAX_LENGTH + 1));
    await user.type(screen.getByLabelText(tForm('fields.amountGross')), '30,00');
    await pickFormVatRate(user, '20');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    const message = await screen.findByText(
      tForm('validation.nameTooLong', { max: COST_PROFILE_NAME_MAX_LENGTH }),
    );
    expectMessageUnder(nameInput, message);
    await waitFor(() => expect(nameInput).toHaveFocus());
    expect(bodies).toHaveLength(0);

    await user.clear(nameInput);
    await user.paste('x'.repeat(COST_PROFILE_NAME_MAX_LENGTH));
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]).toMatchObject({ name: 'x'.repeat(COST_PROFILE_NAME_MAX_LENGTH) });
  });

  it('shows an amount the API refused under the amount and keeps the dialog open with the typed text', async () => {
    let createCalls = 0;
    const problem = validationApiError([
      { field: 'amountGross', code: 'AMOUNT_TOO_LARGE' },
    ]).problem;
    server.use(
      http.post(PROFILES_URL, () => {
        createCalls += 1;
        return HttpResponse.json(problem, {
          status: 422,
          headers: { 'content-type': 'application/problem+json' },
        });
      }),
    );
    const onOpenChange = vi.fn();
    const { user } = render(
      <CostProfileCreateDialog
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={true}
        onOpenChange={onOpenChange}
        presetType={CostProfileType.OTHER}
      />,
    );
    const amountInput = screen.getByLabelText(tForm('fields.amountGross'));

    await user.type(screen.getByLabelText(tForm('fields.name')), 'Kutu');
    await user.type(amountInput, '12,50');
    await pickFormVatRate(user, '20');
    await user.click(screen.getByRole('button', { name: tForm('submit') }));

    const message = await screen.findByText(tQuickCostErrors('AMOUNT_TOO_LARGE'));
    expectMessageUnder(amountInput, message);
    expect(amountInput).toHaveFocus();
    expect(amountInput).toHaveValue('12,50');
    expect(createCalls).toBe(1);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it.each([
    ['a field the form never shows', 'storeId', 'INVALID_STORE_ID', CostProfileType.OTHER],
    ['the type, which a preset type hides', 'type', 'INVALID_STORE_ID', CostProfileType.OTHER],
    [
      'the charge basis, which a product cost has no field for',
      'chargeBasis',
      'CHARGE_BASIS_ONLY_FOR_EXTRA_EXPENSE',
      CostProfileType.COGS,
    ],
  ])(
    'shows a form-level message when the API refuses only %s, and clears it on the next save',
    async (_label, field, code, presetType) => {
      const problem = validationApiError([{ field, code }]).problem;
      let createCalls = 0;
      server.use(
        http.post(PROFILES_URL, () => {
          createCalls += 1;
          if (createCalls === 1) {
            return HttpResponse.json(problem, {
              status: 422,
              headers: { 'content-type': 'application/problem+json' },
            });
          }
          return HttpResponse.json(makeCostProfile({ type: presetType }), { status: 201 });
        }),
      );
      const onOpenChange = vi.fn();
      const { user } = render(
        <CostProfileCreateDialog
          orgId={ORG_ID}
          storeId={STORE_ID}
          open={true}
          onOpenChange={onOpenChange}
          presetType={presetType}
        />,
      );

      await user.type(screen.getByLabelText(tForm('fields.name')), 'Kutu');
      await user.type(screen.getByLabelText(tForm('fields.amountGross')), '12,50');
      await pickFormVatRate(user, '20');
      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      const message = await screen.findByText(tErrors('VALIDATION_ERROR'));
      expect(message).toHaveAttribute('role', 'alert');
      expect(createCalls).toBe(1);
      expect(onOpenChange).not.toHaveBeenCalled();

      await user.click(screen.getByRole('button', { name: tForm('submit') }));

      await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
      expect(createCalls).toBe(2);
      expect(screen.queryByText(tErrors('VALIDATION_ERROR'))).toBeNull();
    },
  );
});
