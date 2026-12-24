import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { CostProfileForm } from '@/features/costs/components/cost-profile-form';
import { CostChargeBasis, CostProfileType } from '@/features/costs/types/cost-profile.types';
import type { CostProfileFormValues } from '@/features/costs/validation/cost-profile.schema';

import trMessages from '../../../../messages/tr.json';
import { chargeBasisRadio, queryChargeBasisChoice } from '../../../helpers/cost-profile-form';
import { render, screen, within } from '../../../helpers/render';

// Copy comes from the catalog so the tests stay ASCII.
const tForm = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.form' });
// A stored rate outside the current rates is labelled with the cost editor's VAT option copy.
const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});
const tTypes = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.types' });

const SAVED_VALUES: CostProfileFormValues = {
  name: 'Hammadde COGS',
  type: CostProfileType.COGS,
  chargeBasis: CostChargeBasis.PER_UNIT,
  amountGross: '25.50',
  vatRate: 18,
  note: null,
};

/** The amount field's help text is `text`, read out as the field's description. */
function expectAmountHelp(text: string): void {
  const help = screen.getByText(text);
  const input = screen.getByLabelText(tForm('fields.amountGross'));
  expect(input.getAttribute('aria-describedby')?.split(' ')).toContain(help.id);
}

describe('CostProfileForm', () => {
  it('keeps offering the rate its field holds when the parent re-renders it with a refetched rate', async () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const { user, rerender } = render(
      <CostProfileForm initialValues={SAVED_VALUES} onSubmit={onSubmit} onCancel={onCancel} />,
    );

    // A refetch after another session changed the rate: the form is not remounted, so its
    // fields keep the first defaults.
    rerender(
      <CostProfileForm
        initialValues={{ ...SAVED_VALUES, vatRate: 20 }}
        onSubmit={onSubmit}
        onCancel={onCancel}
      />,
    );

    const storedLabel = tPopover('vatOption', { rate: 18 });
    const vatSelect = screen.getByRole('combobox', { name: tForm('fields.vatRate') });
    expect(vatSelect).toHaveTextContent(storedLabel);

    await user.click(vatSelect);
    const listbox = await screen.findByRole('listbox');
    expect(within(listbox).getByRole('option', { name: storedLabel })).toBeInTheDocument();
  });

  describe('the choice of how an extra expense is charged', () => {
    it('is absent for a product cost and appears when extra expense is picked, with per unit selected', async () => {
      const { user } = render(<CostProfileForm onSubmit={vi.fn()} onCancel={vi.fn()} />);
      expect(queryChargeBasisChoice()).toBeNull();

      await user.click(screen.getByRole('radio', { name: tTypes('OTHER') }));

      const choice = queryChargeBasisChoice();
      if (choice === null) throw new Error('The form shows no charge basis choice');
      expect(within(choice).getAllByRole('radio')).toEqual([
        chargeBasisRadio(CostChargeBasis.PER_UNIT),
        chargeBasisRadio(CostChargeBasis.PER_ORDER),
      ]);
      expect(chargeBasisRadio(CostChargeBasis.PER_UNIT)).toBeChecked();
      expect(chargeBasisRadio(CostChargeBasis.PER_ORDER)).not.toBeChecked();
      for (const basis of Object.values(CostChargeBasis)) {
        const help = within(choice).getByText(tForm(`chargeBasisHelp.${basis}`));
        expect(chargeBasisRadio(basis).getAttribute('aria-describedby')).toBe(help.id);
      }

      await user.click(screen.getByRole('radio', { name: tTypes('COGS') }));
      expect(queryChargeBasisChoice()).toBeNull();
    });

    it('is shown when the role is fixed to extra expense, and not when it is fixed to product cost', () => {
      const { unmount } = render(
        <CostProfileForm
          lockedType={CostProfileType.OTHER}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(queryChargeBasisChoice()).toBeInTheDocument();
      expect(chargeBasisRadio(CostChargeBasis.PER_UNIT)).toBeChecked();
      unmount();

      render(
        <CostProfileForm lockedType={CostProfileType.COGS} onSubmit={vi.fn()} onCancel={vi.fn()} />,
      );
      expect(queryChargeBasisChoice()).toBeNull();
    });

    it('starts on the saved basis on an edit; the edit of a product cost has no choice', () => {
      const { unmount } = render(
        <CostProfileForm
          initialValues={{
            ...SAVED_VALUES,
            type: CostProfileType.OTHER,
            chargeBasis: CostChargeBasis.PER_ORDER,
          }}
          savedType={CostProfileType.OTHER}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(chargeBasisRadio(CostChargeBasis.PER_ORDER)).toBeChecked();
      expect(chargeBasisRadio(CostChargeBasis.PER_UNIT)).not.toBeChecked();
      expectAmountHelp(tForm('fields.amountGrossPerOrderHelp'));
      unmount();

      render(
        <CostProfileForm
          initialValues={SAVED_VALUES}
          savedType={CostProfileType.COGS}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expect(queryChargeBasisChoice()).toBeNull();
    });

    it("the amount's help text follows the basis", async () => {
      const { user } = render(
        <CostProfileForm
          lockedType={CostProfileType.OTHER}
          onSubmit={vi.fn()}
          onCancel={vi.fn()}
        />,
      );
      expectAmountHelp(tForm('fields.amountGrossHelp'));

      await user.click(chargeBasisRadio(CostChargeBasis.PER_ORDER));
      expectAmountHelp(tForm('fields.amountGrossPerOrderHelp'));
      expect(screen.queryByText(tForm('fields.amountGrossHelp'))).toBeNull();

      await user.click(chargeBasisRadio(CostChargeBasis.PER_UNIT));
      expectAmountHelp(tForm('fields.amountGrossHelp'));
      expect(screen.queryByText(tForm('fields.amountGrossPerOrderHelp'))).toBeNull();
    });
  });
});
