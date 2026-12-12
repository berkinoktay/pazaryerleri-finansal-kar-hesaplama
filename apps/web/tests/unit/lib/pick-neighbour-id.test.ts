import { describe, expect, it } from 'vitest';

import { pickNeighbourId } from '@/lib/pick-neighbour-id';

describe('pickNeighbourId', () => {
  it('picks the next row', () => {
    expect(pickNeighbourId(['a', 'b', 'c'], 'b')).toBe('c');
  });

  it('picks the previous row when the removed row is last', () => {
    expect(pickNeighbourId(['a', 'b', 'c'], 'c')).toBe('b');
  });

  it('gives null when the removed row is alone', () => {
    expect(pickNeighbourId(['a'], 'a')).toBeNull();
  });

  it('gives null for an id that is not in the list', () => {
    expect(pickNeighbourId(['a', 'b'], 'z')).toBeNull();
  });
});
