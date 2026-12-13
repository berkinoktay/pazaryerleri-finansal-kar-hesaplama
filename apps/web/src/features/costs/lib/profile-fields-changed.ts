import type { CostProfile } from '../types/cost-profile.types';
import type { CostProfileFormValues } from '../validation/cost-profile.schema';

import { pricedFieldsChanged } from './priced-fields-changed';

/**
 * True when a field an edit sends differs from the saved profile: a priced field
 * (pricedFieldsChanged), the name or the note, each compared the way the API stores it
 * (trimmed; an empty note is no note). An unchanged save sends nothing.
 */
export function profileFieldsChanged(profile: CostProfile, values: CostProfileFormValues): boolean {
  if (pricedFieldsChanged(profile, values)) return true;
  if (values.name.trim() !== profile.name) return true;
  return (values.note ?? '').trim() !== (profile.note ?? '');
}

/**
 * The note an edit sends: an empty or whitespace note is null, which clears a saved note
 * (the API keeps a note the patch leaves out).
 */
export function editedNote(note: string | null): string | null {
  return note === null || note.trim() === '' ? null : note;
}
