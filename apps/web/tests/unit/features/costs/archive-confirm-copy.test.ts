import { describe, expect, it } from 'vitest';

import en from '../../../../messages/en.json';
import tr from '../../../../messages/tr.json';

// The list page and the profile detail page archive through two catalog keys. They tell the
// seller the same rule (what an archive and a later restore do to today's orders), so a change
// to one must reach the other.
describe('archive confirm copy', () => {
  it.each([
    ['tr', tr],
    ['en', en],
  ])('the list and the detail archive confirms say the same thing in %s', (_locale, catalog) => {
    expect(catalog.costs.detail.archiveConfirm.description).toBe(
      catalog.costs.archive.confirmDescription,
    );
  });
});
