import { describe, expect, it } from 'vitest';

import { editedNote } from '@/features/costs/lib/edited-note';

describe('editedNote', () => {
  it('an empty or whitespace note is sent as null, which clears the saved note', () => {
    expect(editedNote(null)).toBeNull();
    expect(editedNote('')).toBeNull();
    expect(editedNote('   ')).toBeNull();
  });

  it('a written note is sent as typed', () => {
    expect(editedNote('Fabric and sewing')).toBe('Fabric and sewing');
  });
});
