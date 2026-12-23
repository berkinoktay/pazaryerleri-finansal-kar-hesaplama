import { describe, expect, it } from 'vitest';

import { MAX_COST_LINK_QUANTITY } from '../src/index';

describe('cost link quantity limit', () => {
  it('is 9999, a whole number the web field and the API bound a link quantity with', () => {
    expect(MAX_COST_LINK_QUANTITY).toBe(9999);
    expect(Number.isInteger(MAX_COST_LINK_QUANTITY)).toBe(true);
  });
});
