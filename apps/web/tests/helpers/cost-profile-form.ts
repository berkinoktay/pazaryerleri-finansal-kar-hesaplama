import type { UserEvent } from '@testing-library/user-event';
import { createTranslator } from 'next-intl';

import type { VatRateLabelKey } from '@/features/costs/lib/quick-amount-draft';

import trMessages from '../../messages/tr.json';

import { screen } from './render';

const tForm = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.form' });
const tVatRates = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.vatRates',
});

/**
 * Picks a current VAT rate in the cost profile form's VAT select. A new profile starts with
 * no rate and refuses to save without one, so every create flow picks a rate first.
 */
export async function pickFormVatRate(user: UserEvent, rate: VatRateLabelKey): Promise<void> {
  await user.click(screen.getByRole('combobox', { name: tForm('fields.vatRate') }));
  await user.click(await screen.findByRole('option', { name: tVatRates(rate) }));
}
