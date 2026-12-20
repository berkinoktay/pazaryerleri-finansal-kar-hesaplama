import { type ColumnDef } from '@tanstack/react-table';
import { describe, expect, it } from 'vitest';

import { DataTable } from '@/components/patterns/data-table';
import { DataTableToolbar } from '@/components/patterns/data-table-toolbar';

import trMessages from '../../messages/tr.json';
import { render, screen, within } from '../helpers/render';

interface Row {
  id: string;
  name: string;
  cost: string;
}

// Column order is fixed: index 0 is the plain column, index 1 the phone-hidden one.
const NAME_INDEX = 0;
const COST_INDEX = 1;

const COLUMNS: ColumnDef<Row>[] = [
  { accessorKey: 'name', header: 'Name', meta: { label: 'Name' } },
  { accessorKey: 'cost', header: 'Cost', meta: { label: 'Cost', phoneHidden: true } },
];

const ROWS: Row[] = [
  { id: 'r1', name: 'Mug', cost: '42' },
  { id: 'r2', name: 'Lamp', cost: '17' },
];

const PHONE_HIDDEN_CLASS = 'phone:hidden';

function bodyRows(): HTMLElement[] {
  // The first row is the header row.
  return screen.getAllByRole('row').slice(1);
}

function cellsOfColumn(index: number): HTMLElement[] {
  return bodyRows().map((row) => {
    const cell = within(row).getAllByRole('cell')[index];
    if (cell === undefined) throw new Error(`row has no cell at index ${String(index)}`);
    return cell;
  });
}

function expectPhoneHidden(element: HTMLElement): void {
  expect(element).toHaveAttribute('data-phone-hidden');
  expect(element).toHaveClass(PHONE_HIDDEN_CLASS);
}

function expectNotPhoneHidden(element: HTMLElement): void {
  expect(element).not.toHaveAttribute('data-phone-hidden');
  expect(element).not.toHaveClass(PHONE_HIDDEN_CLASS);
}

describe('DataTable meta.phoneHidden', () => {
  it('marks the header and every body cell of a phone-hidden column', () => {
    render(<DataTable columns={COLUMNS} data={ROWS} getRowId={(row) => row.id} />);

    expectPhoneHidden(screen.getByRole('columnheader', { name: /Cost/ }));
    expectNotPhoneHidden(screen.getByRole('columnheader', { name: /Name/ }));

    const costCells = cellsOfColumn(COST_INDEX);
    expect(costCells).toHaveLength(ROWS.length);
    expect(costCells.map((cell) => cell.textContent)).toEqual(['42', '17']);
    costCells.forEach(expectPhoneHidden);

    const nameCells = cellsOfColumn(NAME_INDEX);
    expect(nameCells.map((cell) => cell.textContent)).toEqual(['Mug', 'Lamp']);
    nameCells.forEach(expectNotPhoneHidden);
  });

  it('marks the loading skeleton cells too', () => {
    render(<DataTable columns={COLUMNS} data={[]} getRowId={(row) => row.id} loading />);

    expectPhoneHidden(screen.getByRole('columnheader', { name: /Cost/ }));

    const skeletonCostCells = cellsOfColumn(COST_INDEX);
    expect(skeletonCostCells.length).toBeGreaterThan(0);
    skeletonCostCells.forEach(expectPhoneHidden);

    cellsOfColumn(NAME_INDEX).forEach(expectNotPhoneHidden);
  });

  it('keeps a phone-hidden column in the column-visibility menu', async () => {
    const { user } = render(
      <DataTable
        columns={COLUMNS}
        data={ROWS}
        getRowId={(row) => row.id}
        toolbar={(table) => <DataTableToolbar table={table} />}
      />,
    );

    expectPhoneHidden(screen.getByRole('columnheader', { name: /Cost/ }));

    await user.click(
      screen.getByRole('button', { name: trMessages.common.dataTable.toolbar.toggleColumns }),
    );
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('checkbox', { name: 'Cost' })).toBeChecked();
    expect(within(menu).getByRole('checkbox', { name: 'Name' })).toBeChecked();
  });
});
