import type { CostProfile } from '../types/cost-profile.types';
import type { CostProfileFormInput } from '../validation/cost-profile.schema';

import { readAmountDraft, sameAmount } from './quick-amount-draft';

/**
 * True when the amount, the VAT rate or the charge basis differs from the saved
 * profile; name and note never count, and neither does the type: a profile's role
 * is fixed at creation and an edit never sends it. Only a priced change
 * recalculates today's orders with a different cost, so only such an edit goes
 * through the shared-profile confirm (a name-only save re-pins a version with
 * unchanged totals).
 *
 * The amount is read like the form field: '45', '45,00' and '45.00' are the
 * same. Unreadable text counts as a change: the confirm asks rather than skips.
 * A VAT rate not yet picked differs from any saved rate, so it counts too.
 */
export function pricedFieldsChanged(profile: CostProfile, values: CostProfileFormInput): boolean {
  if (values.vatRate !== profile.vatRate) return true;
  if (values.chargeBasis !== profile.chargeBasis) return true;
  const amount = readAmountDraft(values.amountGross);
  return !amount.ok || !sameAmount(amount.amountGross, profile.amountGross);
}
