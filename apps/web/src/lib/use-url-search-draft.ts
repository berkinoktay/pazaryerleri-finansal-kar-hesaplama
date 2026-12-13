'use client';

import * as React from 'react';

/** Idle time after the last keystroke before the typed search is written to the URL. */
export const SEARCH_DEBOUNCE_MS = 250;

export interface UrlSearchDraft {
  /** The URL search, trimmed: what the list queries and what "a search is active" reads. */
  search: string;
  /** What the search box shows: the typed text, spaces included. */
  draft: string;
  setDraft: (next: string) => void;
}

/**
 * A search box over a URL search param. The box keeps its own text so a keystroke pushes no
 * history entry; the trimmed text is written after SEARCH_DEBOUNCE_MS idle. An all-space text
 * counts as an empty search: it clears an active search and writes nothing when none is set.
 * A change of the URL search this hook did not write (Back, Forward, a link) replaces the box
 * text and drops an edit still waiting for its debounce.
 *
 * `writeSearch` should keep its identity across renders: the debounce restarts whenever it
 * changes, so a new function on every render delays the write until renders pause.
 *
 * `writeSearch` must update the value read back as `urlSearch` in the same call (nuqs
 * useQueryStates setters do: they emit the new state synchronously, before the throttled URL
 * write), so the hook's own write lands in the same render as its `seenSearch` record.
 */
export function useUrlSearchDraft(
  urlSearch: string,
  writeSearch: (search: string) => void,
): UrlSearchDraft {
  // Trimmed on read: an untrimmed URL (an old history entry, a bookmark) queries the same
  // cache key as its trimmed form and is never rewritten by the debounce below.
  const search = urlSearch.trim();
  const [draft, setDraft] = React.useState(search);
  // The URL search the box last agreed with. The hook's own write records it in the same
  // batch as the URL update, so only an outside change differs from it.
  const [seenSearch, setSeenSearch] = React.useState(search);
  if (search !== seenSearch) {
    setSeenSearch(search);
    setDraft(search);
  }

  React.useEffect(() => {
    // Trimmed: the API rejects a search that is empty once trimmed.
    const settled = draft.trim();
    if (settled === search) return;
    const handle = window.setTimeout(() => {
      setSeenSearch(settled);
      writeSearch(settled);
    }, SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(handle);
  }, [draft, search, writeSearch]);

  return { search, draft, setDraft };
}
