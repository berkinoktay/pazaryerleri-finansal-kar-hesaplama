import { type ColumnDef } from '@tanstack/react-table';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it } from 'vitest';

import { DataTable } from '@/components/patterns/data-table';
import { DataTablePagination } from '@/components/patterns/data-table-pagination';
import { DataTableToolbar } from '@/components/patterns/data-table-toolbar';

import trMessages from '../../messages/tr.json';
import { render, screen } from '../helpers/render';

interface Row {
  id: string;
  name: string;
}

const COLUMNS: ColumnDef<Row>[] = [{ accessorKey: 'name', header: 'Ürün' }];

function makeRows(n: number): Row[] {
  return Array.from({ length: n }, (_, i) => ({ id: `r${i + 1}`, name: `Ürün ${i + 1}` }));
}

/**
 * Mirrors a feature detail-client: rows live in state and a button forces a re-render that
 * hands the table a BRAND-NEW array with identical content — exactly what
 * `data={[...rows]}` produces every time an unrelated piece of parent state (e.g. a live
 * what-if estimate) changes. The regression: that reference churn must NOT bounce the
 * seller off their current page.
 */
function Harness(): React.ReactElement {
  const base = React.useMemo(() => makeRows(25), []); // 3 pages at pageSize 10
  const [, force] = React.useState(0);
  return (
    <div>
      <button type="button" onClick={() => force((n) => n + 1)}>
        churn
      </button>
      <DataTable<Row, unknown>
        columns={COLUMNS}
        // New array identity on every render — same content, fresh reference.
        data={[...base]}
        getRowId={(row) => row.id}
        pagination={(table) => <DataTablePagination table={table} />}
      />
    </div>
  );
}

describe('DataTable — client pagination survives a data-reference churn (Bug A regression)', () => {
  it('stays on page 2 when an unrelated re-render hands it a new-reference data array', async () => {
    const { user } = render(<Harness />);

    // Go to page 2 (rows 11–20).
    await user.click(screen.getByRole('button', { name: 'Sayfa 2' }));
    expect(screen.getByText('Ürün 11')).toBeInTheDocument();
    expect(screen.queryByText('Ürün 1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sayfa 2' })).toHaveAttribute('aria-current', 'page');

    // Force a re-render → DataTable receives a fresh `[...base]` array (new identity, same
    // content). With autoResetPageIndex left at TanStack's default this snapped back to
    // page 1; the fix keeps the seller on page 2.
    await user.click(screen.getByRole('button', { name: 'churn' }));

    expect(screen.getByText('Ürün 11')).toBeInTheDocument();
    expect(screen.queryByText('Ürün 1')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sayfa 2' })).toHaveAttribute('aria-current', 'page');
  });
});

/**
 * Mirrors a feature that filters its rows client-side (search / chips) and hands DataTable the
 * narrowed set. The regression: with autoResetPageIndex off, a set that shrinks below the
 * current page left the table PAST its last page — an empty body that read as "no matching
 * rows" while the matches sat on page 1.
 */
function ShrinkHarness(): React.ReactElement {
  const base = React.useMemo(() => makeRows(25), []); // 3 pages at pageSize 10
  const [size, setSize] = React.useState(25);
  return (
    <div>
      <button type="button" onClick={() => setSize(12)}>
        two pages
      </button>
      <button type="button" onClick={() => setSize(3)}>
        one page
      </button>
      <DataTable<Row, unknown>
        columns={COLUMNS}
        data={base.slice(0, size)}
        getRowId={(row) => row.id}
        hasActiveFilters={size < 25}
        pagination={(table) => <DataTablePagination table={table} />}
      />
    </div>
  );
}

describe('DataTable — a shrinking client-side set never strands the table past its last page', () => {
  it('steps back to the last page that still exists', async () => {
    const { user } = render(<ShrinkHarness />);

    await user.click(screen.getByRole('button', { name: 'Sayfa 3' }));
    expect(screen.getByText('Ürün 21')).toBeInTheDocument();

    // 12 rows = 2 pages: page 3 no longer exists, so the table lands on page 2.
    await user.click(screen.getByRole('button', { name: 'two pages' }));
    expect(screen.getByText('Ürün 11')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sayfa 2' })).toHaveAttribute('aria-current', 'page');

    // 3 rows = 1 page: the matches show instead of a "no matching rows" state.
    await user.click(screen.getByRole('button', { name: 'one page' }));
    expect(screen.getByText('Ürün 1')).toBeInTheDocument();
    expect(screen.getByText('Ürün 3')).toBeInTheDocument();
  });
});

const tNav = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.pagination',
});

/** The numbered page button of DataTablePagination, by its catalog label. */
function pageButton(page: number): HTMLElement {
  return screen.getByRole('button', { name: tNav('page', { page: String(page) }) });
}

const NAMED_COLUMNS: ColumnDef<Row>[] = [{ accessorKey: 'name', header: 'Name' }];

function makeNamedRows(prefix: string, n: number): Row[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `${prefix}-${i + 1}`,
    name: `${prefix} ${i + 1}`,
  }));
}

/**
 * A client-paginated table whose row set identity comes from the parent, the way a feature
 * passes its store / tab / search / filter inputs as `rowSetKey`.
 */
function KeyedTable({ rowSetKey, rows }: { rowSetKey?: string; rows: Row[] }): React.ReactElement {
  return (
    <DataTable<Row, unknown>
      columns={NAMED_COLUMNS}
      data={rows}
      getRowId={(row) => row.id}
      rowSetKey={rowSetKey}
      pagination={(table) => <DataTablePagination table={table} />}
    />
  );
}

describe('DataTable - a new rowSetKey returns a client-paginated table to page 1', () => {
  it('lands on page 1 when the new rows arrive in the same render as the new key', async () => {
    const { user, rerender } = render(
      <KeyedTable rowSetKey="a" rows={makeNamedRows('Alpha', 25)} />,
    );
    await user.click(pageButton(3));
    expect(screen.getByText('Alpha 21')).toBeInTheDocument();

    rerender(<KeyedTable rowSetKey="b" rows={makeNamedRows('Beta', 25)} />);

    expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('Beta 1')).toBeInTheDocument();
    expect(screen.queryByText('Beta 21')).not.toBeInTheDocument();
  });

  it('lands on page 1 when the new key first renders an empty (loading) set', async () => {
    const { user, rerender } = render(
      <KeyedTable rowSetKey="a" rows={makeNamedRows('Alpha', 25)} />,
    );
    await user.click(pageButton(3));
    expect(screen.getByText('Alpha 21')).toBeInTheDocument();

    rerender(<KeyedTable rowSetKey="b" rows={[]} />);
    rerender(<KeyedTable rowSetKey="b" rows={makeNamedRows('Beta', 25)} />);

    expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('Beta 1')).toBeInTheDocument();
    expect(screen.queryByText('Beta 21')).not.toBeInTheDocument();
  });

  it('lands on page 1, not the new last page, when the new key also shrinks the set', async () => {
    const { user, rerender } = render(
      <KeyedTable rowSetKey="a" rows={makeNamedRows('Alpha', 25)} />,
    );
    await user.click(pageButton(3));
    expect(screen.getByText('Alpha 21')).toBeInTheDocument();

    // 15 rows = 2 pages: the shrink clamp alone would stop on page 2.
    rerender(<KeyedTable rowSetKey="b" rows={makeNamedRows('Beta', 15)} />);

    expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('Beta 1')).toBeInTheDocument();
    expect(screen.queryByText('Beta 11')).not.toBeInTheDocument();
  });

  it('keeps the page when the key stays the same and only the data array is new', async () => {
    const { user, rerender } = render(
      <KeyedTable rowSetKey="a" rows={makeNamedRows('Alpha', 25)} />,
    );
    await user.click(pageButton(3));
    expect(screen.getByText('Alpha 21')).toBeInTheDocument();

    // A refetch: same key, a fresh array of the same rows.
    rerender(<KeyedTable rowSetKey="a" rows={makeNamedRows('Alpha', 25)} />);

    expect(pageButton(3)).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('Alpha 21')).toBeInTheDocument();
  });
});

describe('DataTable - a sort change returns a client-paginated table to page 1', () => {
  it('goes back to page 1 when a sortable column header is clicked', async () => {
    const { user } = render(<KeyedTable rows={makeNamedRows('Alpha', 25)} />);
    await user.click(pageButton(3));
    expect(pageButton(3)).toHaveAttribute('aria-current', 'page');

    await user.click(screen.getByRole('button', { name: /^Name/ }));

    expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
  });
});

describe("DataTable - the table's own column filter returns a client-paginated table to page 1", () => {
  it('goes back to page 1 when the toolbar search changes', async () => {
    const { user } = render(
      <DataTable<Row, unknown>
        columns={NAMED_COLUMNS}
        data={makeNamedRows('Alpha', 25)}
        getRowId={(row) => row.id}
        toolbar={(table) => <DataTableToolbar table={table} searchColumn="name" />}
        pagination={(table) => <DataTablePagination table={table} />}
      />,
    );
    await user.click(pageButton(3));
    expect(screen.getByText('Alpha 21')).toBeInTheDocument();

    // Every row matches, so page 3 still exists: only the filter reset can move the page.
    await user.type(screen.getByRole('textbox'), 'Alpha');

    expect(pageButton(1)).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('Alpha 1')).toBeInTheDocument();
  });
});
