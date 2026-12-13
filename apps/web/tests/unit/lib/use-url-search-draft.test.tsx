// Hook test for useUrlSearchDraft. The harness stands in for nuqs: a `useState` URL feeds the
// hook, and the writer updates it in the same call (as a nuqs setter emits its new state
// synchronously). `navigate` changes the URL without the hook, the way Back or Forward does.

import { act, renderHook } from '@testing-library/react';
import * as React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  SEARCH_DEBOUNCE_MS,
  useUrlSearchDraft,
  type UrlSearchDraft,
} from '@/lib/use-url-search-draft';

interface Harness extends UrlSearchDraft {
  url: string;
  navigate: (url: string) => void;
}

function renderSearchDraft(initialUrl: string): {
  result: { current: Harness };
  writes: string[];
} {
  const writes: string[] = [];
  const { result } = renderHook((): Harness => {
    const [url, setUrl] = React.useState(initialUrl);
    const writeSearch = React.useCallback((search: string): void => {
      writes.push(search);
      setUrl(search);
    }, []);
    const searchDraft = useUrlSearchDraft(url, writeSearch);
    return { ...searchDraft, url, navigate: setUrl };
  });
  return { result, writes };
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe('useUrlSearchDraft', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('shows the URL search when the URL changes from outside', () => {
    const { result, writes } = renderSearchDraft('pack');
    expect(result.current.draft).toBe('pack');

    act(() => result.current.navigate('box'));
    expect(result.current.draft).toBe('box');

    act(() => result.current.navigate(''));
    expect(result.current.draft).toBe('');

    advance(SEARCH_DEBOUNCE_MS * 2);
    // The navigation is not undone by writing the old search back.
    expect(writes).toEqual([]);
    expect(result.current.url).toBe('');
  });

  it('drops an edit still waiting for its debounce when the URL changes from outside', () => {
    const { result, writes } = renderSearchDraft('');

    act(() => result.current.setDraft('boxes'));
    advance(SEARCH_DEBOUNCE_MS - 50);
    act(() => result.current.navigate('pack'));
    expect(result.current.draft).toBe('pack');

    advance(SEARCH_DEBOUNCE_MS * 2);
    expect(writes).toEqual([]);
    expect(result.current.url).toBe('pack');
  });

  it('keeps the typed text, spaces included, when its own write lands', () => {
    const { result, writes } = renderSearchDraft('');

    act(() => result.current.setDraft('red '));
    advance(SEARCH_DEBOUNCE_MS);
    expect(writes).toEqual(['red']);
    expect(result.current.url).toBe('red');
    expect(result.current.draft).toBe('red ');

    act(() => result.current.setDraft('red shoe'));
    advance(SEARCH_DEBOUNCE_MS);
    expect(writes).toEqual(['red', 'red shoe']);
    expect(result.current.draft).toBe('red shoe');
  });

  it('writes the trimmed text once typing settles, and nothing for spaces only', () => {
    const { result, writes } = renderSearchDraft('');

    act(() => result.current.setDraft('   '));
    advance(SEARCH_DEBOUNCE_MS * 2);
    expect(writes).toEqual([]);
    expect(result.current.draft).toBe('   ');

    act(() => result.current.setDraft('  pack '));
    advance(SEARCH_DEBOUNCE_MS - 1);
    expect(writes).toEqual([]);

    advance(1);
    expect(writes).toEqual(['pack']);
    expect(result.current.search).toBe('pack');
  });

  it('reads an untrimmed URL search trimmed and never rewrites it', () => {
    const { result, writes } = renderSearchDraft('pack ');

    expect(result.current.search).toBe('pack');
    expect(result.current.draft).toBe('pack');

    advance(SEARCH_DEBOUNCE_MS * 2);
    expect(writes).toEqual([]);
  });
});
