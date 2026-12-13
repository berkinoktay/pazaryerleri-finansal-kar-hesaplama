import * as React from 'react';
import { describe, expect, it, vi } from 'vitest';

import { CommissionSettings } from '@/features/stores/components/commission-settings';

import trMessages from '../../../../messages/tr.json';
import { TestScope, type TestScopeProps } from '../../../helpers/current-scope';
import { render, screen } from '../../../helpers/render';

// The draft gates its actions with `useCan`, so every render mounts `TestScope` (the real
// `CurrentScopeProvider`), which imports the router and two server actions.
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock('@/lib/active-store-actions', () => ({ setActiveStoreIdAction: vi.fn() }));
vi.mock('@/lib/active-org-actions', () => ({ setActiveOrgIdAction: vi.fn() }));

const T = trMessages.settings.commission;

type Role = NonNullable<TestScopeProps['role']>;

function renderSettings(role: Role) {
  return render(
    <TestScope role={role}>
      <CommissionSettings />
    </TestScope>,
  );
}

describe('CommissionSettings', () => {
  it.each<Role>(['MEMBER', 'VIEWER'])(
    'a %s sees the commission draft without save or import and a locked seller level',
    (role) => {
      renderSettings(role);

      // The reference table stays readable.
      expect(screen.getByText(T.categoryRates.categories.electronics)).toBeInTheDocument();

      expect(
        screen.queryByRole('button', { name: T.categoryRates.saveButton }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: T.categoryRates.importButton }),
      ).not.toBeInTheDocument();
      expect(screen.getByRole('combobox', { name: T.sellerLevel.label })).toBeDisabled();
    },
  );

  it('an admin keeps both save actions, the import action and an editable seller level', () => {
    renderSettings('ADMIN');

    expect(screen.getAllByRole('button', { name: T.categoryRates.saveButton })).toHaveLength(2);
    expect(screen.getByRole('button', { name: T.categoryRates.importButton })).toBeEnabled();
    expect(screen.getByRole('combobox', { name: T.sellerLevel.label })).toBeEnabled();
  });
});
