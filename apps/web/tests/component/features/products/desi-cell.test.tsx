import { describe, expect, it, vi } from 'vitest';
import { screen, within } from '@testing-library/react';

import { DesiCell, ReadOnlyDesi } from '@/features/products/components/desi-cell';
import { EM_DASH } from '@/lib/format-percent';

import trMessages from '../../../../messages/tr.json';
import {
  MISSING_DESI_FIELDS,
  makeVariantSummary as makeVariant,
} from '../../../helpers/product-fixtures';
import { render } from '../../../helpers/render';

// Turkish copy comes from the catalog so this file stays ASCII.
const desiCell = trMessages.products.desiCell;

describe('DesiCell', () => {
  it('shows the "Desi gir" call to action for a variant the backend flags as missing desi', () => {
    // The wire shape of a variant Trendyol sent no desi for: effective and
    // synced are null, no override, and the backend's missing flag is set.
    render(<DesiCell variant={makeVariant(MISSING_DESI_FIELDS)} />);
    expect(screen.getByRole('button', { name: desiCell.addDesi })).toBeInTheDocument();
    expect(screen.queryByText('0')).toBeNull();
  });

  it('renders the synced value in Turkish format without the override marker', () => {
    render(
      <DesiCell
        variant={makeVariant({
          dimensionalWeight: '1.20',
          syncedDimensionalWeight: '1.20',
          isDimensionalWeightOverridden: false,
        })}
      />,
    );
    const btn = screen.getByRole('button');
    expect(btn).toHaveTextContent('1,2');
    expect(btn).not.toHaveAccessibleName(desiCell.overrideAria);
    expect(screen.queryByRole('button', { name: desiCell.addDesi })).toBeNull();
  });

  it('renders an override with the override marker in Turkish format', () => {
    render(
      <DesiCell
        variant={makeVariant({
          dimensionalWeight: '5.00',
          syncedDimensionalWeight: '1.20',
          isDimensionalWeightOverridden: true,
        })}
      />,
    );
    const btn = screen.getByRole('button', { name: desiCell.overrideAria });
    expect(btn).toHaveTextContent('5');
    expect(btn).not.toHaveTextContent('5.00');
  });

  it('an overridden desi puts its dot before the number', () => {
    render(
      <DesiCell
        variant={makeVariant({
          dimensionalWeight: '5.00',
          syncedDimensionalWeight: '1.20',
          isDimensionalWeightOverridden: true,
        })}
      />,
    );
    const btn = screen.getByRole('button', { name: desiCell.overrideAria });
    // The column is right-aligned, so the number must be the cell's last node:
    // overridden and plain digits then end on the same line.
    expect(btn.firstElementChild).toBe(within(btn).getByText('●'));
    expect(btn.lastChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(btn.lastChild?.textContent).toBe('5');
  });

  it('treats an explicit override of 0 as a real value, not as missing desi', () => {
    render(
      <DesiCell
        variant={makeVariant({
          dimensionalWeight: '0',
          syncedDimensionalWeight: '0',
          isDimensionalWeightOverridden: true,
          isDimensionalWeightMissing: false,
        })}
      />,
    );
    const btn = screen.getByRole('button', { name: desiCell.overrideAria });
    expect(btn).toHaveTextContent('0');
    expect(screen.queryByRole('button', { name: desiCell.addDesi })).toBeNull();
  });

  it('renders a stored synced desi of 0 as a real value, not as missing desi', () => {
    render(
      <DesiCell
        variant={makeVariant({
          dimensionalWeight: '0',
          syncedDimensionalWeight: '0',
          isDimensionalWeightOverridden: false,
          isDimensionalWeightMissing: false,
        })}
      />,
    );
    expect(screen.getByRole('button')).toHaveTextContent('0');
    expect(screen.queryByRole('button', { name: desiCell.addDesi })).toBeNull();
  });

  it('shows the call to action for an empty desi the backend does not flag (a digital variant)', () => {
    // A digital variant needs no desi, so the backend does not flag it missing;
    // with no value to show, the call to action is still the honest rendering.
    render(
      <DesiCell
        variant={makeVariant({
          dimensionalWeight: null,
          syncedDimensionalWeight: null,
          isDimensionalWeightOverridden: false,
          isDimensionalWeightMissing: false,
        })}
      />,
    );
    expect(screen.getByRole('button', { name: desiCell.addDesi })).toBeInTheDocument();
  });

  it('calls onClick when the cell is clicked', async () => {
    const onClick = vi.fn();
    const { user } = render(
      <DesiCell
        variant={makeVariant({
          dimensionalWeight: '1.20',
          syncedDimensionalWeight: '1.20',
          isDimensionalWeightOverridden: false,
        })}
        onClick={onClick}
      />,
    );
    await user.click(screen.getByRole('button'));
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it('keeps one button element across the value and "Desi gir" faces', () => {
    const { rerender } = render(
      <DesiCell
        variant={makeVariant({
          dimensionalWeight: '5.00',
          syncedDimensionalWeight: null,
          isDimensionalWeightOverridden: true,
          isDimensionalWeightMissing: false,
        })}
      />,
    );
    const valueButton = screen.getByRole('button', { name: desiCell.overrideAria });
    valueButton.focus();

    // A cleared seller desi with no Trendyol desi turns the cell into the call to action.
    rerender(<DesiCell variant={makeVariant(MISSING_DESI_FIELDS)} />);

    const addButton = screen.getByRole('button', { name: desiCell.addDesi });
    expect(addButton).toBe(valueButton);
    expect(addButton).toHaveFocus();
  });
});

// Decision K3: a member who cannot write sees the desi as text, with no button.
describe('ReadOnlyDesi', () => {
  it('a flagged missing desi reads "no desi" and offers no button', () => {
    render(<ReadOnlyDesi variant={makeVariant(MISSING_DESI_FIELDS)} />);
    expect(screen.getByText(desiCell.missingReadOnly)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a synced value is plain text', () => {
    render(
      <ReadOnlyDesi
        variant={makeVariant({
          dimensionalWeight: '1.20',
          syncedDimensionalWeight: '1.20',
          isDimensionalWeightOverridden: false,
          isDimensionalWeightMissing: false,
        })}
      />,
    );
    expect(screen.getByText('1,2')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('an override is tinted text with the marker', () => {
    render(
      <ReadOnlyDesi
        variant={makeVariant({
          dimensionalWeight: '5.00',
          syncedDimensionalWeight: '1.20',
          isDimensionalWeightOverridden: true,
          isDimensionalWeightMissing: false,
        })}
      />,
    );
    const value = screen.getByText('5');
    expect(value).toHaveClass('text-primary');
    // The leading filled dot (U+25CF) marks the override; it is decorative.
    expect(within(value).getByText('●')).toHaveAttribute('aria-hidden');
    // A screen reader hears a neutral "set manually", not the writer's "you set this".
    expect(within(value).getByText(desiCell.overrideReadOnly)).toHaveClass('sr-only');
    expect(screen.queryByText(desiCell.overrideAria)).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('an overridden desi puts its dot before the number', () => {
    render(
      <ReadOnlyDesi
        variant={makeVariant({
          dimensionalWeight: '5.00',
          syncedDimensionalWeight: '1.20',
          isDimensionalWeightOverridden: true,
          isDimensionalWeightMissing: false,
        })}
      />,
    );
    const value = screen.getByText('5');
    // The dot and its screen-reader line both come first, so the number stays
    // the last node and the digits end where a plain desi's digits end.
    expect(value.firstElementChild).toBe(within(value).getByText('●'));
    expect(value.lastChild?.nodeType).toBe(Node.TEXT_NODE);
    expect(value.lastChild?.textContent).toBe('5');
  });

  it('a stored 0 is a value', () => {
    render(
      <ReadOnlyDesi
        variant={makeVariant({
          dimensionalWeight: '0',
          syncedDimensionalWeight: '0',
          isDimensionalWeightOverridden: false,
          isDimensionalWeightMissing: false,
        })}
      />,
    );
    expect(screen.getByText('0')).toBeInTheDocument();
    expect(screen.queryByText(desiCell.missingReadOnly)).toBeNull();
  });

  it('an empty desi the backend does not flag shows a dash', () => {
    // A digital variant needs no desi, so the backend does not flag it missing.
    render(
      <ReadOnlyDesi
        variant={makeVariant({
          dimensionalWeight: null,
          syncedDimensionalWeight: null,
          isDimensionalWeightOverridden: false,
          isDimensionalWeightMissing: false,
        })}
      />,
    );
    expect(screen.getByText(EM_DASH)).toBeInTheDocument();
    expect(screen.queryByText(desiCell.missingReadOnly)).toBeNull();
  });
});
