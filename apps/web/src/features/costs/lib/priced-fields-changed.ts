import Decimal from 'decimal.js';

import type { CostProfile } from '../types/cost-profile.types';
import type { CostProfileFormValues } from '../validation/cost-profile.schema';

/**
 * True when the amount, the VAT rate or the type differs from the saved
 * profile; name and note never count. Only a priced change recalculates
 * today's orders with a different cost, so only such an edit goes through the
 * shared-profile confirm (a name-only save re-pins a version with unchanged
 * totals).
 *
 * The amount is compared as a Decimal, so '45' equals '45.00'. An amount that
 * does not parse counts as a change: the confirm asks rather than skips.
 */
export function pricedFieldsChanged(profile: CostProfile, values: CostProfileFormValues): boolean {
  if (values.type !== profile.type) return true;
  if (values.vatRate !== profile.vatRate) return true;
  return !sameAmount(profile.amountGross, values.amountGross);
}

function sameAmount(saved: string, edited: string): boolean {
  try {
    return new Decimal(edited).eq(saved);
  } catch {
    // Not a number: treated as a change (see above).
    return false;
  }
}
