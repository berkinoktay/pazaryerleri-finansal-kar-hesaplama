'use client';

import { useQueryStates, type Values } from 'nuqs';
import * as React from 'react';

import { productsFiltersParsers, type ProductsFilters } from '../lib/products-filter-parsers';

type FiltersUpdater = Partial<Values<typeof productsFiltersParsers>>;

/**
 * URL ↔ filter state binding via nuqs. Page back/forward replays the
 * exact view; deep links reproduce filtered tables; filter changes
 * navigate via `history.push` so the browser back button works. The
 * search box writes `q` once per settled edit (the page debounces it),
 * so a search is one history entry, not one per keystroke.
 *
 * Setters that touch any non-pagination filter automatically reset
 * `page` to 1 — otherwise the user clicks "brand: Modline" while on
 * page 4, lands on a 12-row dataset that has no page 4, and sees an
 * empty table.
 *
 * Both setters keep their identity across renders, so a caller that
 * depends on them (the search debounce, the page step-back effect) is
 * not restarted by an unrelated re-render.
 */
export function useProductsFilters(): {
  filters: ProductsFilters;
  setFilters: (next: FiltersUpdater) => Promise<URLSearchParams>;
  replacePage: (page: number) => Promise<URLSearchParams>;
} {
  const [filters, setRaw] = useQueryStates(productsFiltersParsers, { history: 'push' });

  // Stable while the nuqs setter is, so a caller that depends on it (the search debounce)
  // is not restarted by an unrelated re-render.
  const setFilters = React.useCallback(
    async (next: FiltersUpdater): Promise<URLSearchParams> => {
      const touchesNonPaginationFilter =
        'q' in next || 'overrideMissing' in next || 'filters' in next || 'sort' in next;
      // Any deliberate filter change clears a deep-link productId — landing
      // on /products?productId=X is meant as a starting view, not a sticky
      // pin. If the caller is itself setting productId (e.g. the deep link
      // navigator), respect their value.
      const clearsProductId = touchesNonPaginationFilter && !('productId' in next);
      return setRaw({
        ...next,
        ...(touchesNonPaginationFilter && next.page === undefined ? { page: 1 } : {}),
        ...(clearsProductId ? { productId: '' } : {}),
      });
    },
    [setRaw],
  );

  // Corrects an out-of-range page in place: the corrected URL takes over the
  // stale entry's history slot, so Back never returns to the empty page (a
  // push would bounce Back straight into another correction).
  const replacePage = React.useCallback(
    (page: number): Promise<URLSearchParams> => setRaw({ page }, { history: 'replace' }),
    [setRaw],
  );

  return { filters, setFilters, replacePage };
}
