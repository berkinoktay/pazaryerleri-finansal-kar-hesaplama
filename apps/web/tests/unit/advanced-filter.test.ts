import { describe, expect, it } from 'vitest';

import { ProductVariantStatus } from '@pazarsync/db/enums';

import {
  filterRowsToProductParams,
  filtersToListProductsArgs,
  PRODUCT_FILTER_FIELDS,
} from '@/features/products/lib/products-filter-fields';
import {
  parseProductFilterRows,
  PRODUCT_STATUS_FILTERS,
  type ProductsFilters,
} from '@/features/products/lib/products-filter-parsers';
import {
  convertRowValue,
  DATATYPE_OPERATORS,
  defaultOperatorFor,
  emptyValueFor,
  isFilterRowComplete,
  parseFilterRows,
  rangeBounds,
  type FilterRow,
} from '@/lib/advanced-filter';

function row(
  partial: Partial<FilterRow> & Pick<FilterRow, 'field' | 'operator' | 'value'>,
): FilterRow {
  return { id: partial.id ?? 'r1', ...partial };
}

describe('rangeBounds', () => {
  it('between → both bounds', () => {
    expect(rangeBounds(row({ field: 'x', operator: 'between', value: ['50', '90'] }))).toEqual([
      '50',
      '90',
    ]);
  });
  it('gte → min only', () => {
    expect(rangeBounds(row({ field: 'x', operator: 'gte', value: '50' }))).toEqual([
      '50',
      undefined,
    ]);
  });
  it('lte → max only', () => {
    expect(rangeBounds(row({ field: 'x', operator: 'lte', value: '90' }))).toEqual([
      undefined,
      '90',
    ]);
  });
  it('eq → both equal', () => {
    expect(rangeBounds(row({ field: 'x', operator: 'eq', value: '20' }))).toEqual(['20', '20']);
  });
  it('blank sides collapse to undefined (open range)', () => {
    expect(rangeBounds(row({ field: 'x', operator: 'between', value: ['', '90'] }))).toEqual([
      undefined,
      '90',
    ]);
  });
});

describe('filterRowsToProductParams', () => {
  it.each(PRODUCT_STATUS_FILTERS)('maps a %s status row to the status param', (status) => {
    expect(
      filterRowsToProductParams([
        row({ field: PRODUCT_FILTER_FIELDS.status, operator: 'eq', value: status }),
      ]),
    ).toEqual({ status });
  });

  it.each(['onSale', 'archived', 'bogus'])('drops an unknown status value %s', (value) => {
    expect(
      filterRowsToProductParams([
        row({ field: PRODUCT_FILTER_FIELDS.status, operator: 'eq', value }),
      ]),
    ).toEqual({});
  });

  it('maps a salePrice between to min+max decimal strings', () => {
    expect(
      filterRowsToProductParams([
        row({ field: PRODUCT_FILTER_FIELDS.salePrice, operator: 'between', value: ['50', '90'] }),
      ]),
    ).toEqual({ salePriceMin: '50', salePriceMax: '90' });
  });

  it('maps a salePrice gte to min only', () => {
    expect(
      filterRowsToProductParams([
        row({ field: PRODUCT_FILTER_FIELDS.salePrice, operator: 'gte', value: '50' }),
      ]),
    ).toEqual({ salePriceMin: '50' });
  });

  it('maps a stock range to numbers', () => {
    expect(
      filterRowsToProductParams([
        row({ field: PRODUCT_FILTER_FIELDS.stock, operator: 'between', value: ['10', '100'] }),
      ]),
    ).toEqual({ stockMin: 10, stockMax: 100 });
  });

  it('joins multi-selects to comma-separated strings (vat / brand / category)', () => {
    expect(
      filterRowsToProductParams([
        row({ field: PRODUCT_FILTER_FIELDS.vatRate, operator: 'in', value: ['10', '20'] }),
        row({ field: PRODUCT_FILTER_FIELDS.brand, operator: 'in', value: ['100', '200'] }),
        row({ field: PRODUCT_FILTER_FIELDS.category, operator: 'in', value: ['5'] }),
      ]),
    ).toEqual({ vatRateIn: '10,20', brandIdIn: '100,200', categoryIdIn: '5' });
  });

  it('contributes nothing for an incomplete (empty) chip', () => {
    expect(
      filterRowsToProductParams([
        row({ field: PRODUCT_FILTER_FIELDS.salePrice, operator: 'between', value: ['', ''] }),
        row({ field: PRODUCT_FILTER_FIELDS.vatRate, operator: 'in', value: [] }),
      ]),
    ).toEqual({});
  });

  it('drops a non-finite stock bound', () => {
    expect(
      filterRowsToProductParams([
        row({ field: PRODUCT_FILTER_FIELDS.stock, operator: 'gte', value: 'abc' }),
      ]),
    ).toEqual({});
  });
});

describe('parseFilterRows', () => {
  it('keeps valid rows', () => {
    const input = [{ id: 'a', field: 'salePrice', operator: 'between', value: ['50', '90'] }];
    expect(parseFilterRows(input)).toEqual(input);
  });

  it('drops entries with an unknown operator or non-string value member', () => {
    const input = [
      { id: 'a', field: 'x', operator: 'between', value: ['50'] },
      { id: 'b', field: 'x', operator: 'NOPE', value: '1' },
      { id: 'c', field: 'x', operator: 'in', value: [1, 2] },
      { id: 'd', field: 'x', operator: 'gte' }, // no value
    ];
    expect(parseFilterRows(input).map((r) => r.id)).toEqual(['a']);
  });

  it('returns [] for non-array input (hostile/stale URL)', () => {
    expect(parseFilterRows('garbage')).toEqual([]);
    expect(parseFilterRows(null)).toEqual([]);
  });
});

describe('isFilterRowComplete', () => {
  it('flag is complete when isTrue', () => {
    expect(isFilterRowComplete(row({ field: 'f', operator: 'isTrue', value: '' }), 'flag')).toBe(
      true,
    );
  });
  it('multi-select is complete only with a value', () => {
    expect(
      isFilterRowComplete(row({ field: 'f', operator: 'in', value: ['1'] }), 'enumMulti'),
    ).toBe(true);
    expect(isFilterRowComplete(row({ field: 'f', operator: 'in', value: [] }), 'enumMulti')).toBe(
      false,
    );
  });
  it('range is complete with at least one bound', () => {
    expect(isFilterRowComplete(row({ field: 'f', operator: 'gte', value: '5' }), 'money')).toBe(
      true,
    );
    expect(
      isFilterRowComplete(row({ field: 'f', operator: 'between', value: ['', ''] }), 'money'),
    ).toBe(false);
  });

  it('rejects a non-numeric money/number bound (would 422 the API silently)', () => {
    expect(isFilterRowComplete(row({ field: 'f', operator: 'gte', value: 'abc' }), 'money')).toBe(
      false,
    );
    expect(
      isFilterRowComplete(row({ field: 'f', operator: 'between', value: ['1.2.3', ''] }), 'money'),
    ).toBe(false);
    expect(
      isFilterRowComplete(row({ field: 'f', operator: 'between', value: ['50,90', ''] }), 'number'),
    ).toBe(false);
    expect(
      isFilterRowComplete(row({ field: 'f', operator: 'between', value: ['10', '100'] }), 'number'),
    ).toBe(true);
  });

  it('accepts a date bound without numeric validation', () => {
    expect(
      isFilterRowComplete(row({ field: 'd', operator: 'gte', value: '2026-01-01' }), 'date'),
    ).toBe(true);
  });

  it('single-select is complete only with a non-empty scalar', () => {
    expect(
      isFilterRowComplete(row({ field: 'f', operator: 'eq', value: 'archived' }), 'enumSingle'),
    ).toBe(true);
    expect(isFilterRowComplete(row({ field: 'f', operator: 'eq', value: '' }), 'enumSingle')).toBe(
      false,
    );
  });
});

describe('parseProductFilterRows (products URL reviver)', () => {
  it('drops a status row with an enum-invalid value so the chip cannot lie', () => {
    expect(
      parseProductFilterRows([
        { id: 'a', field: 'status', operator: 'eq', value: 'Archived' },
        { id: 'b', field: 'status', operator: 'eq', value: ProductVariantStatus.ARCHIVED },
        { id: 'c', field: 'brand', operator: 'in', value: ['2032'] },
      ]),
    ).toEqual([
      { id: 'b', field: 'status', operator: 'eq', value: ProductVariantStatus.ARCHIVED },
      { id: 'c', field: 'brand', operator: 'in', value: ['2032'] },
    ]);
  });

  it.each(['onSale', 'archived', 'locked', 'blacklisted'])(
    'drops a status row carrying the retired value %s (a link saved before the change)',
    (value) => {
      expect(
        parseProductFilterRows([{ id: 'old', field: 'status', operator: 'eq', value }]),
      ).toEqual([]);
    },
  );

  it('keeps a status row for every current status filter value', () => {
    const rows = PRODUCT_STATUS_FILTERS.map((value) => ({
      id: `row-${value}`,
      field: 'status',
      operator: 'eq',
      value,
    }));
    expect(parseProductFilterRows(rows)).toEqual(rows);
  });
});

describe('filtersToListProductsArgs (products page request)', () => {
  const DEFAULT_FILTERS: ProductsFilters = {
    q: '',
    productId: '',
    costProfileId: '',
    overrideMissing: null,
    filters: [],
    page: 1,
    perPage: 25,
    sort: '-platformCreatedAt',
  };

  it('sends no status for the default page state, so the backend listing scope applies', () => {
    const args = filtersToListProductsArgs('org-1', 'store-1', DEFAULT_FILTERS);
    expect(args).not.toHaveProperty('status');
    expect(args).toEqual({
      orgId: 'org-1',
      storeId: 'store-1',
      page: 1,
      perPage: 25,
      sort: '-platformCreatedAt',
    });
  });

  it('takes the status only from a status chip, DELISTED included', () => {
    const args = filtersToListProductsArgs('org-1', 'store-1', {
      ...DEFAULT_FILTERS,
      filters: [row({ field: PRODUCT_FILTER_FIELDS.status, operator: 'eq', value: 'DELISTED' })],
    });
    expect(args.status).toBe('DELISTED');
  });

  it('forwards search, the deep-linked product and the missing-cost tab', () => {
    const args = filtersToListProductsArgs('org-1', 'store-1', {
      ...DEFAULT_FILTERS,
      q: 'linen',
      productId: 'product-1',
      overrideMissing: 'cost',
    });
    expect(args).toMatchObject({ q: 'linen', productId: 'product-1', overrideMissing: 'cost' });
  });

  it('sends the cost profile when one is set and none when it is empty', () => {
    const filtered = filtersToListProductsArgs('org-1', 'store-1', {
      ...DEFAULT_FILTERS,
      costProfileId: 'profile-1',
    });
    expect(filtered.costProfileId).toBe('profile-1');

    const unfiltered = filtersToListProductsArgs('org-1', 'store-1', DEFAULT_FILTERS);
    expect(unfiltered.costProfileId).toBeUndefined();
  });

  // The API rejects a search that is empty once trimmed.
  it('sends the search trimmed and no search at all for spaces only', () => {
    const padded = filtersToListProductsArgs('org-1', 'store-1', {
      ...DEFAULT_FILTERS,
      q: '  linen ',
    });
    expect(padded.q).toBe('linen');

    const spacesOnly = filtersToListProductsArgs('org-1', 'store-1', {
      ...DEFAULT_FILTERS,
      q: '   ',
    });
    expect(spacesOnly.q).toBeUndefined();
  });
});

describe('enumSingle dataType contract', () => {
  it('offers only the eq operator and starts from an empty scalar', () => {
    expect(DATATYPE_OPERATORS.enumSingle).toEqual(['eq']);
    expect(defaultOperatorFor('enumSingle')).toBe('eq');
    expect(emptyValueFor('enumSingle')).toBe('');
  });
});

describe('convertRowValue (operator change preserves bound POSITION, never flips it)', () => {
  it('lte → between keeps the value as the MAX bound, not the min', () => {
    expect(convertRowValue(row({ field: 'p', operator: 'lte', value: '90' }), 'between')).toEqual([
      '',
      '90',
    ]);
  });

  it('gte → between keeps the value as the MIN bound', () => {
    expect(convertRowValue(row({ field: 'p', operator: 'gte', value: '50' }), 'between')).toEqual([
      '50',
      '',
    ]);
  });

  it('between → gte keeps the min; between → lte keeps the max', () => {
    const between = row({ field: 'p', operator: 'between', value: ['20', '400'] });
    expect(convertRowValue(between, 'gte')).toBe('20');
    expect(convertRowValue(between, 'lte')).toBe('400');
  });

  it('drops a bound that has no counterpart in the target shape (lte→gte, gte→lte)', () => {
    expect(convertRowValue(row({ field: 'p', operator: 'lte', value: '90' }), 'gte')).toBe('');
    expect(convertRowValue(row({ field: 'p', operator: 'gte', value: '50' }), 'lte')).toBe('');
  });

  it('eq → between expands to a closed [v, v] range', () => {
    expect(convertRowValue(row({ field: 'p', operator: 'eq', value: '20' }), 'between')).toEqual([
      '20',
      '20',
    ]);
  });

  it('text operators carry the raw scalar across the change', () => {
    expect(convertRowValue(row({ field: 't', operator: 'contains', value: 'abc' }), 'equals')).toBe(
      'abc',
    );
  });
});
