import { describe, expect, it } from 'vitest';

import { MAX_COST_LINK_QUANTITY } from '@pazarsync/utils';

import { parseLinkQuantity } from '@/features/costs/lib/link-quantity';

describe('parseLinkQuantity', () => {
  it.each([
    ['1', 1],
    ['10', 10],
    [' 7 ', 7],
    [String(MAX_COST_LINK_QUANTITY), MAX_COST_LINK_QUANTITY],
  ])('reads %j as %d', (text, expected) => {
    expect(parseLinkQuantity(text)).toBe(expected);
  });

  it.each([
    ['nothing', ''],
    ['only spaces', '   '],
    ['zero', '0'],
    ['a minus sign', '-1'],
    ['a plus sign', '+1'],
    ['a decimal comma', '1,5'],
    ['a decimal dot', '1.5'],
    ['a thousands dot', '1.000'],
    ['a trailing letter', '10e'],
    ['an exponent', '1e2'],
    ['a hexadecimal number', '0x10'],
    ['a unit after the number', '10 adet'],
    ['two numbers', '1 0'],
    ['one above the highest quantity', String(MAX_COST_LINK_QUANTITY + 1)],
    ['more digits than a number holds', '9'.repeat(400)],
  ])('refuses %s', (_reason, text) => {
    expect(parseLinkQuantity(text)).toBeNull();
  });
});
