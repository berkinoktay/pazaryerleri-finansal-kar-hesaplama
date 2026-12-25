import type { CostProfile, UpdateCostProfileInput } from '../types/cost-profile.types';
import type { CostProfileFormValues } from '../validation/cost-profile.schema';

import { chargeBasisToSend } from './charge-basis';
import { editedNote } from './edited-note';
import { sameAmount } from './quick-amount-draft';

/**
 * The body of an edit: only the fields that differ from the profile the form was loaded
 * with. The API keeps a field the patch leaves out, and the loaded values may be out of date,
 * so sending an untouched one would undo a change made in another tab without asking.
 *
 * `values.amountGross` is a dot decimal. The role is fixed at creation and is never sent; a
 * cleared note is sent as null. An unchanged form gives an empty body.
 */
export function editedProfileFields(
  loaded: CostProfile,
  values: CostProfileFormValues,
): UpdateCostProfileInput {
  const body: UpdateCostProfileInput = {};
  // The API trims the name, so a padded one is the same name.
  if (values.name.trim() !== loaded.name.trim()) body.name = values.name;
  if (values.chargeBasis !== loaded.chargeBasis) {
    const chargeBasis = chargeBasisToSend(loaded.type, values.chargeBasis);
    if (chargeBasis !== undefined) body.chargeBasis = chargeBasis;
  }
  if (!sameAmount(values.amountGross, loaded.amountGross)) body.amountGross = values.amountGross;
  if (values.vatRate !== loaded.vatRate) body.vatRate = values.vatRate;
  const note = editedNote(values.note);
  if (note !== editedNote(loaded.note)) body.note = note;
  return body;
}
