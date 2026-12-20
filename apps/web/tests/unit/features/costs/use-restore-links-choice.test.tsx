import { act, renderHook } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { useRestoreLinksChoice } from '@/features/costs/hooks/use-restore-links-choice';

describe('useRestoreLinksChoice', () => {
  it('starts with the links kept', () => {
    const { result } = renderHook(() => useRestoreLinksChoice());

    expect(result.current.links).toBe('KEEP');
    expect(result.current.readLinks()).toBe('KEEP');
  });

  it('setLinks updates both the rendered choice and the value the action reads', () => {
    const { result } = renderHook(() => useRestoreLinksChoice());

    act(() => {
      result.current.setLinks('REMOVE');
    });

    expect(result.current.links).toBe('REMOVE');
    expect(result.current.readLinks()).toBe('REMOVE');
  });

  it('an action captured before the choice reads the choice made since', () => {
    const { result } = renderHook(() => useRestoreLinksChoice());
    // The gate holds the action from the run, before the seller picks a mode.
    const captured = result.current.readLinks;

    act(() => {
      result.current.setLinks('REMOVE');
    });

    expect(captured()).toBe('REMOVE');
  });

  it('reset returns both to keeping the links', () => {
    const { result } = renderHook(() => useRestoreLinksChoice());
    act(() => {
      result.current.setLinks('REMOVE');
    });

    act(() => {
      result.current.reset();
    });

    expect(result.current.links).toBe('KEEP');
    expect(result.current.readLinks()).toBe('KEEP');
  });

  it('readLinks, setLinks and reset keep their identity across renders', () => {
    const { result, rerender } = renderHook(() => useRestoreLinksChoice());
    const first = result.current;

    act(() => {
      result.current.setLinks('REMOVE');
    });
    rerender();

    expect(result.current.readLinks).toBe(first.readLinks);
    expect(result.current.setLinks).toBe(first.setLinks);
    expect(result.current.reset).toBe(first.reset);
  });
});
