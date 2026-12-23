import { describe, expect, it } from 'vitest';

import { parseCostPins, sameCostPins } from '../cost-pins';

const VERSION_A = '11111111-1111-4111-8111-111111111111';
const VERSION_B = '22222222-2222-4222-8222-222222222222';

describe('parseCostPins', () => {
  it('reads an empty list as an empty list', () => {
    expect(parseCostPins([])).toEqual([]);
  });

  it('returns a valid list in the stored order', () => {
    const stored: unknown = JSON.parse(
      JSON.stringify([
        { versionId: VERSION_B, quantity: 10 },
        { versionId: VERSION_A, quantity: 1 },
      ]),
    );

    expect(parseCostPins(stored)).toEqual([
      { versionId: VERSION_B, quantity: 10 },
      { versionId: VERSION_A, quantity: 1 },
    ]);
  });

  it.each<[string, unknown]>([
    ['null', null],
    ['undefined', undefined],
    ['an object', { versionId: VERSION_A, quantity: 1 }],
    ['a string', '[]'],
  ])('throws on a value that is not an array: %s', (_label, value) => {
    expect(() => parseCostPins(value)).toThrow(RangeError);
  });

  it.each<[string, unknown]>([
    ['a bare version id', VERSION_A],
    ['a null element', null],
    ['a missing versionId', { quantity: 1 }],
    ['a versionId that is not a string', { versionId: 7, quantity: 1 }],
    ['a missing quantity', { versionId: VERSION_A }],
    ['quantity 0', { versionId: VERSION_A, quantity: 0 }],
    ['a negative quantity', { versionId: VERSION_A, quantity: -1 }],
    ['quantity 1.5', { versionId: VERSION_A, quantity: 1.5 }],
    ['quantity as text', { versionId: VERSION_A, quantity: '1' }],
  ])('throws on a malformed element next to a valid one: %s', (_label, element) => {
    expect(() => parseCostPins([{ versionId: VERSION_B, quantity: 1 }, element])).toThrow(
      RangeError,
    );
  });
});

describe('sameCostPins', () => {
  it('two empty lists are the same', () => {
    expect(sameCostPins([], [])).toBe(true);
  });

  it('is true for equal lists in a different order', () => {
    expect(
      sameCostPins(
        [
          { versionId: VERSION_B, quantity: 10 },
          { versionId: VERSION_A, quantity: 1 },
        ],
        [
          { versionId: VERSION_A, quantity: 1 },
          { versionId: VERSION_B, quantity: 10 },
        ],
      ),
    ).toBe(true);
  });

  it('is false when only a quantity differs', () => {
    expect(
      sameCostPins(
        [{ versionId: VERSION_A, quantity: 1 }],
        [{ versionId: VERSION_A, quantity: 10 }],
      ),
    ).toBe(false);
  });

  it('is false when the quantities are swapped between two versions', () => {
    expect(
      sameCostPins(
        [
          { versionId: VERSION_A, quantity: 1 },
          { versionId: VERSION_B, quantity: 10 },
        ],
        [
          { versionId: VERSION_A, quantity: 10 },
          { versionId: VERSION_B, quantity: 1 },
        ],
      ),
    ).toBe(false);
  });

  it('is false for another version with the same quantity', () => {
    expect(
      sameCostPins(
        [{ versionId: VERSION_A, quantity: 1 }],
        [{ versionId: VERSION_B, quantity: 1 }],
      ),
    ).toBe(false);
  });

  it('is false for lists of different lengths', () => {
    expect(
      sameCostPins(
        [{ versionId: VERSION_A, quantity: 1 }],
        [
          { versionId: VERSION_A, quantity: 1 },
          { versionId: VERSION_B, quantity: 1 },
        ],
      ),
    ).toBe(false);
    expect(sameCostPins([{ versionId: VERSION_A, quantity: 1 }], [])).toBe(false);
  });

  it('leaves the lists it compares in their order', () => {
    const stored = [
      { versionId: VERSION_B, quantity: 1 },
      { versionId: VERSION_A, quantity: 1 },
    ];
    sameCostPins(stored, stored);
    expect(stored.map((pin) => pin.versionId)).toEqual([VERSION_B, VERSION_A]);
  });
});
