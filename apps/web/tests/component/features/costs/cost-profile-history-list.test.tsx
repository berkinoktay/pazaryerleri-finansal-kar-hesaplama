import { NextIntlClientProvider, createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it } from 'vitest';

import { formatCurrency } from '@pazarsync/utils';

import { CostProfileHistoryList } from '@/features/costs/components/cost-profile-history-list';

import type { CostProfileVersion } from '@/features/costs/types/cost-profile.types';

import { FORMATS } from '../../../../src/i18n/formats';
import trMessages from '../../../../messages/tr.json';
import { render, screen, within, createTestQueryClient } from '../../../helpers/render';
import { QueryClientProvider } from '@tanstack/react-query';

function Wrapper({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider client={createTestQueryClient()}>
      <NextIntlClientProvider
        locale="tr"
        messages={trMessages}
        formats={FORMATS}
        timeZone="Europe/Istanbul"
      >
        {children}
      </NextIntlClientProvider>
    </QueryClientProvider>
  );
}

function renderWithIntl(ui: React.ReactElement) {
  return render(ui, { wrapper: Wrapper });
}

// Turkish copy comes from the catalog so the new tests stay ASCII.
const tTypes = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs.types' });
const tChargeBasis = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.chargeBasis',
});
const tHistory = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'costs.detail.history',
});

/** The timeline row of the event with this label. */
function eventRow(label: string): HTMLElement {
  const row = screen.getByText(label).closest('div.gap-sm.flex.items-start');
  if (!(row instanceof HTMLElement)) throw new Error(`no timeline row for ${label}`);
  return row;
}

// ─── Fixtures ────────────────────────────────────────────────────────────────

const BASE_VERSION: CostProfileVersion = {
  id: 'v1-id',
  profileId: 'profile-1',
  organizationId: 'org-1',
  version: 1,
  name: 'Flag 100x150',
  type: 'COGS',
  chargeBasis: 'PER_UNIT',
  amountGross: '25.50',
  vatRate: 18,
  note: null,
  archivedAt: null,
  changedFields: [],
  changedBy: null,
  changedByName: null,
  changedByKind: 'SYSTEM',
  changedAt: '2026-04-01T10:00:00Z',
  changeReason: null,
};

const CHANGER_ID = '7f3c2a10-5b4e-4c1d-9a8e-2f6b1c3d4e5f';

const V2_VERSION: CostProfileVersion = {
  ...BASE_VERSION,
  id: 'v2-id',
  version: 2,
  amountGross: '30.00',
  changedFields: ['amountGross'],
  changedBy: 'user-abc-123',
  changedAt: '2026-04-15T14:30:00Z',
};

// ─── Tests ────────────────────────────────────────────────────────────────────

describe('CostProfileHistoryList', () => {
  it('shows empty state when versions array is empty', () => {
    renderWithIntl(<CostProfileHistoryList versions={[]} isLoading={false} />);
    expect(screen.getByText('Geçmiş kaydı yok')).toBeInTheDocument();
  });

  it('shows skeleton while loading', () => {
    renderWithIntl(<CostProfileHistoryList versions={[]} isLoading={true} />);
    expect(screen.getByRole('status')).toBeInTheDocument();
  });

  it('renders an event label and relative time for v1', () => {
    renderWithIntl(<CostProfileHistoryList versions={[BASE_VERSION]} isLoading={false} />);
    expect(screen.getByText('Oluşturuldu')).toBeInTheDocument();
    // The relative time component renders an absolute date on SSR/first paint
    expect(screen.getByRole('time')).toBeInTheDocument();
  });

  it('renders every non-null initial field for version 1 with the new value', () => {
    renderWithIntl(<CostProfileHistoryList versions={[BASE_VERSION]} isLoading={false} />);
    // Initial create row shows the field label and the value
    expect(screen.getByText('Ad')).toBeInTheDocument();
    expect(screen.getByText('Flag 100x150')).toBeInTheDocument();
    expect(screen.getByText('Tutar')).toBeInTheDocument();
    expect(screen.getByText(formatCurrency('25.50'))).toBeInTheDocument();
  });

  it('renders inline before → after diff for an UPDATED event', () => {
    renderWithIntl(
      <CostProfileHistoryList versions={[V2_VERSION, BASE_VERSION]} isLoading={false} />,
    );
    // "25.50" appears twice in the timeline — once as the v2 diff's "before"
    // value, and once as v1's initial-create amount. Scope to the UPDATED row
    // so we assert the before → after diff specifically, not the whole list.
    const within_updated = within(eventRow(tHistory('event.updated')));
    // amount diff on v2's row: "25.50" (struck-through old) → "30.00" (new)
    const beforeValue = within_updated.getByText(formatCurrency('25.50'));
    expect(beforeValue).toBeInTheDocument();
    expect(beforeValue).toHaveClass('line-through');
    expect(within_updated.getByText(formatCurrency('30.00'))).toBeInTheDocument();
  });

  it('ignores a removed changed field (currency) and renders only the amount change', () => {
    // A legacy version row recorded `currency` among its changed fields before
    // the lira-only migration dropped the field. The list filters unknown
    // changed fields, so only the amount diff renders.
    const legacyUpdate: CostProfileVersion = {
      ...BASE_VERSION,
      id: 'v2-legacy',
      version: 2,
      amountGross: '30.00',
      changedFields: ['currency', 'amountGross'],
      changedBy: 'user-abc-123',
      changedAt: '2026-04-16T10:00:00Z',
    };
    renderWithIntl(
      <CostProfileHistoryList versions={[legacyUpdate, BASE_VERSION]} isLoading={false} />,
    );
    const within_updated = within(eventRow(tHistory('event.updated')));
    // The removed 'currency' field has no label, so it renders no diff row.
    expect(within_updated.queryByText('Para birimi')).toBeNull();
    // Only the amount change renders.
    expect(within_updated.getByText('Tutar')).toBeInTheDocument();
    expect(within_updated.getByText(formatCurrency('30.00'))).toBeInTheDocument();
  });

  it('classifies archive event when only archivedAt was set', () => {
    const archived: CostProfileVersion = {
      ...BASE_VERSION,
      id: 'v2-archive',
      version: 2,
      archivedAt: '2026-04-20T12:00:00Z',
      changedFields: ['archivedAt'],
      changedAt: '2026-04-20T12:00:00Z',
    };
    renderWithIntl(
      <CostProfileHistoryList versions={[archived, BASE_VERSION]} isLoading={false} />,
    );
    expect(screen.getByText('Arşivlendi')).toBeInTheDocument();
  });

  it('classifies restore event when archivedAt was cleared', () => {
    const restored: CostProfileVersion = {
      ...BASE_VERSION,
      id: 'v3-restore',
      version: 3,
      archivedAt: null,
      changedFields: ['archivedAt'],
      changedAt: '2026-04-21T09:00:00Z',
    };
    renderWithIntl(
      <CostProfileHistoryList versions={[restored, BASE_VERSION]} isLoading={false} />,
    );
    expect(screen.getByText('Geri yüklendi')).toBeInTheDocument();
  });

  describe('a quick amount turned into a profile', () => {
    // A version written while the profile was a quick amount has no name.
    const QUICK_CREATED: CostProfileVersion = { ...BASE_VERSION, name: null };
    const CONVERTED: CostProfileVersion = {
      ...BASE_VERSION,
      id: 'v2-converted',
      version: 2,
      changedFields: ['name', 'scope'],
      changedAt: '2026-04-22T09:00:00Z',
    };

    it('labels a version whose changed fields include scope as turned into a profile and shows the quick entry label as the previous name', () => {
      renderWithIntl(
        <CostProfileHistoryList versions={[CONVERTED, QUICK_CREATED]} isLoading={false} />,
      );

      const convertedRow = within(eventRow(tHistory('event.converted')));
      expect(convertedRow.getByText(tHistory('fields.name'))).toBeInTheDocument();
      expect(convertedRow.getByText(tHistory('quickAmountVersionName'))).toHaveClass(
        'line-through',
      );
      expect(convertedRow.getByText('Flag 100x150')).toBeInTheDocument();
      // The name is the only change shown: the amount stays the same.
      expect(convertedRow.queryByText(tHistory('fields.amountGross'))).toBeNull();
      expect(screen.queryByText(tHistory('event.updated'))).toBeNull();
    });

    it('a version-1 row with a null name shows no name row', () => {
      renderWithIntl(<CostProfileHistoryList versions={[QUICK_CREATED]} isLoading={false} />);

      const createdRow = within(eventRow(tHistory('event.created')));
      expect(createdRow.queryByText(tHistory('fields.name'))).toBeNull();
      expect(createdRow.queryByText(tHistory('quickAmountVersionName'))).toBeNull();
      expect(createdRow.getByText(tHistory('fields.amountGross'))).toBeInTheDocument();
    });
  });

  describe('the changer', () => {
    it('shows the system text for a null changedBy', () => {
      renderWithIntl(<CostProfileHistoryList versions={[BASE_VERSION]} isLoading={false} />);
      expect(screen.getByText(tHistory('system'))).toBeInTheDocument();
    });

    it('shows the changer by name, never the user id', () => {
      const named: CostProfileVersion = {
        ...BASE_VERSION,
        changedBy: CHANGER_ID,
        changedByName: 'Ayse Yilmaz',
        changedByKind: 'MEMBER',
      };
      renderWithIntl(<CostProfileHistoryList versions={[named]} isLoading={false} />);
      expect(screen.getByText(tHistory('changedBy', { name: 'Ayse Yilmaz' }))).toBeInTheDocument();
      expect(screen.queryByText(CHANGER_ID, { exact: false })).toBeNull();
      expect(screen.queryByText(tHistory('system'))).toBeNull();
    });

    it.each([
      ['SELF', 'changedBySelf'],
      ['UNDISCLOSED', 'changedByTeamMember'],
      ['FORMER_MEMBER', 'changedByFormerMember'],
    ] as const)('shows a nameless %s changer as text, never the user id', (kind, key) => {
      const unnamed: CostProfileVersion = {
        ...BASE_VERSION,
        changedBy: CHANGER_ID,
        changedByKind: kind,
      };
      renderWithIntl(<CostProfileHistoryList versions={[unnamed]} isLoading={false} />);
      expect(screen.getByText(tHistory(key))).toBeInTheDocument();
      expect(screen.queryByText(CHANGER_ID, { exact: false })).toBeNull();
      expect(screen.queryByText(tHistory('system'))).toBeNull();
    });
  });

  describe('value formatting', () => {
    it('shows a version-1 amount in lira with two decimals and VAT as a percent', () => {
      const created: CostProfileVersion = { ...BASE_VERSION, amountGross: '4.5', vatRate: 20 };
      renderWithIntl(<CostProfileHistoryList versions={[created]} isLoading={false} />);
      expect(screen.getByText(formatCurrency('4.5'))).toBeInTheDocument();
      expect(screen.getByText('%20')).toBeInTheDocument();
      expect(screen.queryByText('4.5')).toBeNull();
      expect(screen.queryByText('20')).toBeNull();
    });

    it('shows both sides of an amount and VAT diff formatted', () => {
      const created: CostProfileVersion = { ...BASE_VERSION, amountGross: '4.5', vatRate: 10 };
      const changed: CostProfileVersion = {
        ...created,
        id: 'v2-priced',
        version: 2,
        amountGross: '12',
        vatRate: 20,
        changedFields: ['amountGross', 'vatRate'],
        changedBy: CHANGER_ID,
        changedByName: 'Ayse Yilmaz',
        changedByKind: 'MEMBER',
        changedAt: '2026-04-16T10:00:00Z',
      };
      renderWithIntl(<CostProfileHistoryList versions={[changed, created]} isLoading={false} />);

      const updatedRow = within(eventRow(tHistory('event.updated')));
      expect(updatedRow.getByText(formatCurrency('4.5'))).toHaveClass('line-through');
      expect(updatedRow.getByText(formatCurrency('12'))).toBeInTheDocument();
      expect(updatedRow.getByText('%10')).toHaveClass('line-through');
      expect(updatedRow.getByText('%20')).toBeInTheDocument();
      expect(updatedRow.queryByText('12')).toBeNull();
      expect(updatedRow.queryByText('20')).toBeNull();
    });

    it('leaves the archive date out of a mixed diff, so no raw ISO date reaches the screen', () => {
      // The backend writes archive and restore as their own versions with only archivedAt
      // changed, so a mixed diff never carries it; if one did, the list drops the field and
      // shows the other changes only.
      const archivedAt = '2026-04-20T12:00:00Z';
      const mixed: CostProfileVersion = {
        ...BASE_VERSION,
        id: 'v2-mixed',
        version: 2,
        name: 'Flag 120x180',
        archivedAt,
        changedFields: ['name', 'archivedAt'],
        changedBy: CHANGER_ID,
        changedByName: 'Ayse Yilmaz',
        changedByKind: 'MEMBER',
        changedAt: archivedAt,
      };
      renderWithIntl(<CostProfileHistoryList versions={[mixed, BASE_VERSION]} isLoading={false} />);

      const updatedRow = within(eventRow(tHistory('event.updated')));
      expect(updatedRow.getByText('Flag 120x180')).toBeInTheDocument();
      expect(updatedRow.queryByText(tHistory('fields.archivedAt'))).toBeNull();
      expect(screen.queryByText(/2026-04-20T12:00/)).toBeNull();
    });
  });

  describe('the role field', () => {
    it('a version-1 row shows the role name, not the enum literal', () => {
      renderWithIntl(<CostProfileHistoryList versions={[BASE_VERSION]} isLoading={false} />);
      expect(screen.getByText(tTypes('COGS'))).toBeInTheDocument();
      expect(screen.queryByText('COGS')).toBeNull();
    });

    it('an old type change between two retired types shows no diff row', () => {
      // Both sides were retired types (packaging and shipping, say); the migration made
      // them OTHER, so the change reads OTHER to OTHER and renders nothing.
      const created: CostProfileVersion = { ...BASE_VERSION, type: 'OTHER' };
      const retyped: CostProfileVersion = {
        ...created,
        id: 'v2-retyped',
        version: 2,
        changedFields: ['type'],
        changedBy: 'user-abc-123',
        changedAt: '2026-04-16T10:00:00Z',
      };
      renderWithIntl(<CostProfileHistoryList versions={[retyped, created]} isLoading={false} />);

      const updatedRow = within(eventRow(tHistory('event.updated')));
      expect(updatedRow.queryByText(tHistory('fields.type'))).toBeNull();
      expect(updatedRow.queryByText(tTypes('OTHER'))).toBeNull();
      expect(screen.queryByText('OTHER')).toBeNull();
    });

    it('a role diff with different sides shows both role names', () => {
      const created: CostProfileVersion = { ...BASE_VERSION, type: 'OTHER' };
      const retyped: CostProfileVersion = {
        ...BASE_VERSION,
        id: 'v2-retyped',
        version: 2,
        type: 'COGS',
        changedFields: ['type'],
        changedBy: 'user-abc-123',
        changedAt: '2026-04-16T10:00:00Z',
      };
      renderWithIntl(<CostProfileHistoryList versions={[retyped, created]} isLoading={false} />);

      const updatedRow = within(eventRow(tHistory('event.updated')));
      expect(updatedRow.getByText(tHistory('fields.type'))).toBeInTheDocument();
      expect(updatedRow.getByText(tTypes('OTHER'))).toHaveClass('line-through');
      expect(updatedRow.getByText(tTypes('COGS'))).toBeInTheDocument();
    });
  });

  describe('the charge basis field', () => {
    const EXPENSE_CREATED: CostProfileVersion = { ...BASE_VERSION, type: 'OTHER' };

    it('a basis change reads from the old label to the new one', () => {
      const rebased: CostProfileVersion = {
        ...EXPENSE_CREATED,
        id: 'v2-rebased',
        version: 2,
        chargeBasis: 'PER_ORDER',
        changedFields: ['chargeBasis'],
        changedBy: 'user-abc-123',
        changedAt: '2026-04-16T10:00:00Z',
      };
      renderWithIntl(
        <CostProfileHistoryList versions={[rebased, EXPENSE_CREATED]} isLoading={false} />,
      );

      const updatedRow = within(eventRow(tHistory('event.updated')));
      expect(updatedRow.getByText(tHistory('fields.chargeBasis'))).toBeInTheDocument();
      expect(updatedRow.getByText(tChargeBasis('PER_UNIT'))).toHaveClass('line-through');
      expect(updatedRow.getByText(tChargeBasis('PER_ORDER'))).not.toHaveClass('line-through');
      expect(updatedRow.queryByText(tHistory('fields.amountGross'))).toBeNull();
      expect(screen.queryByText('PER_ORDER')).toBeNull();
    });

    it('a created extra expense shows its basis', () => {
      renderWithIntl(<CostProfileHistoryList versions={[EXPENSE_CREATED]} isLoading={false} />);

      const createdRow = within(eventRow(tHistory('event.created')));
      expect(createdRow.getByText(tHistory('fields.chargeBasis'))).toBeInTheDocument();
      expect(createdRow.getByText(tChargeBasis('PER_UNIT'))).toBeInTheDocument();
    });

    it('a created product cost shows no basis row', () => {
      renderWithIntl(<CostProfileHistoryList versions={[BASE_VERSION]} isLoading={false} />);

      const createdRow = within(eventRow(tHistory('event.created')));
      expect(createdRow.getByText(tTypes('COGS'))).toBeInTheDocument();
      expect(createdRow.queryByText(tHistory('fields.chargeBasis'))).toBeNull();
      expect(createdRow.queryByText(tChargeBasis('PER_UNIT'))).toBeNull();
    });
  });
});
