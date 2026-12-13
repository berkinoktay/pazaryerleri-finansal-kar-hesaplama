import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { CostProfileForm } from '@/features/costs/components/cost-profile-form';
import { CostProfileType } from '@/features/costs/types/cost-profile.types';
import type { CostProfileFormValues } from '@/features/costs/validation/cost-profile.schema';

import trMessages from '../../../../messages/tr.json';
import { render, screen, within } from '../../../helpers/render';

// Copy comes from the catalog so the tests stay ASCII.
const tForm = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.form' });
// A stored rate outside the current rates is labelled with the cost editor's VAT option copy.
const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});

const SAVED_VALUES: CostProfileFormValues = {
  name: 'Hammadde COGS',
  type: CostProfileType.COGS,
  amountGross: '25.50',
  vatRate: 18,
  note: null,
};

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
});
