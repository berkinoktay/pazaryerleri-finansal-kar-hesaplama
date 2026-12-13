import { describe, expect, it, vi } from 'vitest';

import {
  CommissionTariffsToolbar,
  type CommissionTariffsToolbarProps,
} from '@/features/campaigns/components/commission-tariffs-toolbar';
import type { TariffFilterState } from '@/features/campaigns/lib/bulk-actions';

import trMessages from '../../../../messages/tr.json';
import { render, screen } from '../../../helpers/render';

const SMART_SELECT = trMessages.commissionTariffsPage.smartSelect;

const NO_FILTERS: TariffFilterState = {
  query: '',
  category: null,
  brand: null,
  minMarginPct: null,
  profit: 'all',
  selection: 'all',
};

/** Renders the toolbar and opens the smart-select popover. */
async function openSmartSelect() {
  const onTargetMargin = vi.fn<CommissionTariffsToolbarProps['onTargetMargin']>();
  const utils = render(
    <CommissionTariffsToolbar
      searchValue=""
      onSearchChange={vi.fn()}
      categories={[]}
      brands={[]}
      filters={NO_FILTERS}
      onFiltersChange={vi.fn()}
      onBestAll={vi.fn()}
      onProfitableOnly={vi.fn()}
      onTargetMargin={onTargetMargin}
      onClearSelections={vi.fn()}
    />,
  );
  await utils.user.click(screen.getByRole('button', { name: SMART_SELECT.label }));
  const target = await screen.findByRole('textbox', { name: SMART_SELECT.targetLabel });
  const apply = screen.getByRole('button', { name: SMART_SELECT.apply });
  return { ...utils, onTargetMargin, target, apply };
}

/** Replaces the target field's text and presses Apply. */
async function applyTarget(text: string) {
  const opened = await openSmartSelect();
  await opened.user.clear(opened.target);
  await opened.user.type(opened.target, text);
  await opened.user.click(opened.apply);
  return opened;
}

describe('CommissionTariffsToolbar - smart select by target margin', () => {
  it('starts at 10', async () => {
    const { user, apply, onTargetMargin } = await openSmartSelect();

    await user.click(apply);

    expect(onTargetMargin).toHaveBeenCalledTimes(1);
    expect(onTargetMargin.mock.lastCall?.[0].toString()).toBe('10');
    expect(onTargetMargin.mock.lastCall?.[1]).toBe('least-drop');
  });

  it('applies "12,5" as a 12.5 target', async () => {
    const { onTargetMargin } = await applyTarget('12,5');

    expect(onTargetMargin).toHaveBeenCalledTimes(1);
    expect(onTargetMargin.mock.lastCall?.[0].toString()).toBe('12.5');
  });

  it('applies "12.5" as a 12.5 target', async () => {
    const { onTargetMargin } = await applyTarget('12.5');

    expect(onTargetMargin).toHaveBeenCalledTimes(1);
    expect(onTargetMargin.mock.lastCall?.[0].toString()).toBe('12.5');
  });

  it('applies "1.250" as a 1250 target (a dot before three digits groups thousands)', async () => {
    const { onTargetMargin } = await applyTarget('1.250');

    expect(onTargetMargin).toHaveBeenCalledTimes(1);
    expect(onTargetMargin.mock.lastCall?.[0].toString()).toBe('1250');
  });

  it('applies "-5" as a -5 target (a negative target is kept, not made positive)', async () => {
    const { onTargetMargin } = await applyTarget('-5');

    expect(onTargetMargin).toHaveBeenCalledTimes(1);
    expect(onTargetMargin.mock.lastCall?.[0].toString()).toBe('-5');
  });

  it('disables Apply while the target is empty and sends nothing', async () => {
    const { user, target, apply, onTargetMargin } = await openSmartSelect();

    await user.clear(target);

    expect(apply).toBeDisabled();
    await user.click(apply);
    expect(onTargetMargin).not.toHaveBeenCalled();
  });
});
