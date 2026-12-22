import { NextIntlClientProvider, createTranslator } from 'next-intl';
import * as React from 'react';
import { describe, expect, it } from 'vitest';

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
  amountGross: '25.50',
  vatRate: 18,
  note: null,
  archivedAt: null,
  changedFields: [],
  changedBy: null,
  changedAt: '2026-04-01T10:00:00Z',
  changeReason: null,
};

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
    expect(screen.getByText('25.50')).toBeInTheDocument();
  });

  it('renders inline before → after diff for an UPDATED event', () => {
    renderWithIntl(
      <CostProfileHistoryList versions={[V2_VERSION, BASE_VERSION]} isLoading={false} />,
    );
    // "25.50" appears twice in the timeline — once as the v2 diff's "before"
    // value, and once as v1's initial-create amount. Scope to the UPDATED row
    // so we assert the before → after diff specifically, not the whole list.
    const updatedRow = screen.getByText('Düzenlendi').closest('div.gap-sm.flex.items-start');
    expect(updatedRow).not.toBeNull();
    const within_updated = within(updatedRow as HTMLElement);
    // amount diff on v2's row: "25.50" (struck-through old) → "30.00" (new)
    const beforeValue = within_updated.getByText('25.50');
    expect(beforeValue).toBeInTheDocument();
    expect(beforeValue).toHaveClass('line-through');
    expect(within_updated.getByText('30.00')).toBeInTheDocument();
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
    const updatedRow = screen.getByText('Düzenlendi').closest('div.gap-sm.flex.items-start');
    expect(updatedRow).not.toBeNull();
    const within_updated = within(updatedRow as HTMLElement);
    // The removed 'currency' field has no label, so it renders no diff row.
    expect(within_updated.queryByText('Para birimi')).toBeNull();
    // Only the amount change renders.
    expect(within_updated.getByText('Tutar')).toBeInTheDocument();
    expect(within_updated.getByText('30.00')).toBeInTheDocument();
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

  it('renders "Sistem" for null changedBy', () => {
    renderWithIntl(<CostProfileHistoryList versions={[BASE_VERSION]} isLoading={false} />);
    expect(screen.getByText('Sistem')).toBeInTheDocument();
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
});
