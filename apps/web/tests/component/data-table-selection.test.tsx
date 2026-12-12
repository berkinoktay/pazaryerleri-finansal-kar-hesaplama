import { type ColumnDef, type PaginationState } from '@tanstack/react-table';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it } from 'vitest';

import { DataTable } from '@/components/patterns/data-table';
import { DataTablePagination } from '@/components/patterns/data-table-pagination';
import { DataTableToolbar } from '@/components/patterns/data-table-toolbar';
import { Checkbox } from '@/components/ui/checkbox';

import trMessages from '../../messages/tr.json';
import { render, screen } from '../helpers/render';

interface Row {
  id: string;
  name: string;
  children?: Row[];
}

const tTable = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.dataTable',
});
const tNav = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'common.pagination',
});

/** The sr-only live region text DataTable announces for a selection of `count` rows. */
function selectedText(count: number): string {
  return tTable('selection.selectedCount', { count });
}

function pageButton(page: number): HTMLElement {
  return screen.getByRole('button', { name: tNav('page', { page: String(page) }) });
}

function rowCheckbox(name: string): HTMLElement {
  return screen.getByRole('checkbox', { name: `Select ${name}` });
}

const COLUMNS: ColumnDef<Row>[] = [
  {
    id: 'select',
    enableSorting: false,
    cell: ({ row }) => (
      <Checkbox
        checked={row.getIsSelected()}
        onCheckedChange={(value) => row.toggleSelected(value === true)}
        aria-label={`Select ${row.original.name}`}
      />
    ),
  },
  { accessorKey: 'name', header: 'Name' },
];

function makeRows(n: number): Row[] {
  return Array.from({ length: n }, (_, i) => ({ id: `r${i + 1}`, name: `Row ${i + 1}` }));
}

function PagedTable({ rowSetKey, rows }: { rowSetKey?: string; rows: Row[] }): React.ReactElement {
  return (
    <DataTable<Row, unknown>
      columns={COLUMNS}
      data={rows}
      getRowId={(row) => row.id}
      enableRowSelection
      rowSetKey={rowSetKey}
      pagination={(table) => <DataTablePagination table={table} />}
    />
  );
}

/** A server-paginated table: the parent owns the page and hands DataTable one page of rows. */
function ControlledPagedTable({
  rowSetKey,
  rows,
}: {
  rowSetKey?: string;
  rows: Row[];
}): React.ReactElement {
  const [paginationState, setPaginationState] = React.useState<PaginationState>({
    pageIndex: 0,
    pageSize: 10,
  });
  const start = paginationState.pageIndex * paginationState.pageSize;
  return (
    <DataTable<Row, unknown>
      columns={COLUMNS}
      data={rows.slice(start, start + paginationState.pageSize)}
      getRowId={(row) => row.id}
      enableRowSelection
      rowSetKey={rowSetKey}
      paginationState={paginationState}
      onPaginationChange={setPaginationState}
      pageCount={Math.ceil(rows.length / paginationState.pageSize)}
      rowCount={rows.length}
      pagination={(table) => <DataTablePagination table={table} />}
    />
  );
}

/** A table that filters inside DataTable: the toolbar search writes the `name` column filter. */
function SearchableTable({ rows }: { rows: Row[] }): React.ReactElement {
  return (
    <DataTable<Row, unknown>
      columns={COLUMNS}
      data={rows}
      getRowId={(row) => row.id}
      enableRowSelection
      toolbar={(table) => <DataTableToolbar table={table} searchColumn="name" />}
      pagination={(table) => <DataTablePagination table={table} />}
    />
  );
}

describe('DataTable - selected-count announcement', () => {
  it('counts a selected parent once, not with the sub-rows selected along with it', async () => {
    const tree: Row[] = [
      {
        id: 'p1',
        name: 'Parent',
        children: [
          { id: 'p1-c1', name: 'Child 1' },
          { id: 'p1-c2', name: 'Child 2' },
          { id: 'p1-c3', name: 'Child 3' },
        ],
      },
      { id: 'p2', name: 'Other' },
    ];
    const { user } = render(
      <DataTable<Row, unknown>
        columns={COLUMNS}
        data={tree}
        getRowId={(row) => row.id}
        getSubRows={(row) => row.children}
        enableRowSelection
      />,
    );

    await user.click(rowCheckbox('Parent'));

    expect(screen.getByText(selectedText(1))).toBeInTheDocument();
    expect(screen.queryByText(selectedText(4))).not.toBeInTheDocument();
  });
});

describe('DataTable - a selection is valid only on the visible page', () => {
  it('clears the selection when the user moves to another page', async () => {
    const { user } = render(<PagedTable rows={makeRows(25)} />);
    await user.click(rowCheckbox('Row 1'));
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    await user.click(pageButton(2));
    expect(screen.queryByText(selectedText(1))).not.toBeInTheDocument();

    await user.click(pageButton(1));
    expect(rowCheckbox('Row 1')).not.toBeChecked();
    expect(screen.queryByText(selectedText(1))).not.toBeInTheDocument();
  });

  it('clears the selection when the set shrinks and the page steps back', async () => {
    const { user, rerender } = render(<PagedTable rows={makeRows(25)} />);
    await user.click(pageButton(3));
    await user.click(rowCheckbox('Row 21'));
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    // Rows 1-10 leave (a refetch): 15 rows, 2 pages; page 3 no longer exists and Row 21 is
    // still in the data, now on page 2.
    rerender(<PagedTable rows={makeRows(25).slice(10)} />);

    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
    expect(rowCheckbox('Row 21')).not.toBeChecked();
    expect(screen.queryByText(selectedText(1))).not.toBeInTheDocument();
  });

  it('clears the selection when rowSetKey changes', async () => {
    const rows = makeRows(25);
    const { user, rerender } = render(<PagedTable rowSetKey="a" rows={rows} />);
    await user.click(rowCheckbox('Row 1'));
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    rerender(<PagedTable rowSetKey="b" rows={rows} />);

    expect(rowCheckbox('Row 1')).not.toBeChecked();
    expect(screen.queryByText(selectedText(1))).not.toBeInTheDocument();
  });

  it.each([
    ['no rowSetKey', undefined],
    ['the same rowSetKey', 'a'],
  ])('keeps the selection when only the data array is new (%s)', async (_label, rowSetKey) => {
    const rows = makeRows(25);
    const { user, rerender } = render(<PagedTable rowSetKey={rowSetKey} rows={rows} />);
    await user.click(rowCheckbox('Row 1'));
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    // A refetch: a fresh array of the same rows, under the same key.
    rerender(<PagedTable rowSetKey={rowSetKey} rows={[...rows]} />);

    expect(rowCheckbox('Row 1')).toBeChecked();
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();
  });

  it('clears the selection when a sortable column header is clicked', async () => {
    const { user } = render(<PagedTable rows={makeRows(25)} />);
    await user.click(rowCheckbox('Row 1'));
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: /^Name/ }));

    expect(screen.queryByText(selectedText(1))).not.toBeInTheDocument();
  });

  it('clears the selection when the toolbar search filters the rows', async () => {
    const { user } = render(<SearchableTable rows={makeRows(25)} />);
    await user.click(rowCheckbox('Row 1'));
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    // "Row 2" hides Row 1; a selection the user can no longer see must not survive.
    await user.type(screen.getByRole('textbox'), 'Row 2');

    expect(screen.queryByRole('checkbox', { name: 'Select Row 1' })).not.toBeInTheDocument();
    expect(screen.queryByText(selectedText(1))).not.toBeInTheDocument();
  });
});

describe('DataTable - selection with a controlled (server) page', () => {
  it('clears the selection when the user moves to another page', async () => {
    const { user } = render(<ControlledPagedTable rows={makeRows(25)} />);
    await user.click(rowCheckbox('Row 1'));
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    await user.click(pageButton(2));
    await user.click(pageButton(1));

    expect(rowCheckbox('Row 1')).not.toBeChecked();
    expect(screen.queryByText(selectedText(1))).not.toBeInTheDocument();
  });

  it("clears the selection on a new rowSetKey and leaves the parent's page alone", async () => {
    const rows = makeRows(25);
    const { user, rerender } = render(<ControlledPagedTable rowSetKey="a" rows={rows} />);
    await user.click(pageButton(2));
    await user.click(rowCheckbox('Row 11'));
    expect(screen.getByText(selectedText(1))).toBeInTheDocument();

    rerender(<ControlledPagedTable rowSetKey="b" rows={rows} />);

    expect(pageButton(2)).toHaveAttribute('aria-current', 'page');
    expect(rowCheckbox('Row 11')).not.toBeChecked();
    expect(screen.queryByText(selectedText(1))).not.toBeInTheDocument();
  });
});
