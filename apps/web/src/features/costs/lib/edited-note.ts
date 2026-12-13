/**
 * The note a save sends: an empty or whitespace note is null. An edit sends the null, which
 * clears a saved note (the API keeps a note the patch leaves out); a create leaves it out.
 */
export function editedNote(note: string | null): string | null {
  return note === null || note.trim() === '' ? null : note;
}
