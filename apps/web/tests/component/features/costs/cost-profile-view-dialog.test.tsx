import { formatCurrency } from '@pazarsync/utils';
import { createTranslator } from 'next-intl';
import { describe, expect, it, vi } from 'vitest';

import { CostProfileViewDialog } from '@/features/costs/components/cost-profile-view-dialog';
import {
  CostChargeBasis,
  CostProfileType,
  type CostProfile,
  type CostProfileVersion,
} from '@/features/costs/types/cost-profile.types';
import { EM_DASH } from '@/lib/format-percent';

import enMessages from '../../../../messages/en.json';
import trMessages from '../../../../messages/tr.json';
import { problemApiError } from '../../../helpers/api-error';
import { makeCostProfile } from '../../../helpers/cost-fixtures';
import { HttpResponse, http, server } from '../../../helpers/msw';
import { render, screen, within } from '../../../helpers/render';

// Expected copy comes from the catalog so these tests stay ASCII.
const tCosts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs' });
const tCommon = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'common' });

const ORG_ID = '00000000-0000-0000-0000-000000000001';
const PROFILE = makeCostProfile({
  id: '00000000-0000-0000-0000-0000000000c1',
  name: 'Flag 100x150',
  type: CostProfileType.OTHER,
  amountGross: '25.50',
  vatRate: 18,
  note: 'Bought in bulk',
});
const VERSIONS_URL = `http://localhost:3001/v1/organizations/${ORG_ID}/cost-profiles/${PROFILE.id}/versions`;

const CREATED: CostProfileVersion = {
  id: 'version-1',
  profileId: PROFILE.id,
  organizationId: ORG_ID,
  version: 1,
  name: PROFILE.name,
  type: PROFILE.type,
  chargeBasis: PROFILE.chargeBasis,
  amountGross: '19.90',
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

/** Serves the profile's one version and counts the reads. */
function serveVersions(): { reads: () => number } {
  let reads = 0;
  server.use(
    http.get(VERSIONS_URL, () => {
      reads += 1;
      return HttpResponse.json({
        data: [CREATED],
        meta: { cursor: null, hasMore: false, total: 1 },
      });
    }),
  );
  return { reads: () => reads };
}

function renderDialog(profile: CostProfile = PROFILE): ReturnType<typeof render>['user'] {
  const { user } = render(
    <CostProfileViewDialog orgId={ORG_ID} profile={profile} open onOpenChange={vi.fn()} />,
  );
  return user;
}

const dialog = (): HTMLElement => screen.getByRole('dialog', { name: tCosts('panel.viewTitle') });
const historyTrigger = (): HTMLElement =>
  within(dialog()).getByRole('button', { name: tCosts('panel.history') });

describe('CostProfileViewDialog', () => {
  it('shows name, role, amount, VAT rate and note as text, with no input and no save button', () => {
    renderDialog();

    const view = within(dialog());
    expect(dialog()).toHaveAccessibleDescription(tCosts('panel.viewDescription'));
    expect(view.getByText(PROFILE.name)).toBeInTheDocument();
    expect(view.getByText(tCosts('types.OTHER'))).toBeInTheDocument();
    expect(view.getByText(tCosts('form.fields.amountGross'))).toBeInTheDocument();
    expect(view.getByText(formatCurrency('25.50'))).toBeInTheDocument();
    expect(view.getByText('%18')).toBeInTheDocument();
    expect(view.getByText('Bought in bulk')).toBeInTheDocument();

    for (const role of ['textbox', 'combobox', 'radiogroup', 'spinbutton']) {
      expect(view.queryByRole(role)).toBeNull();
    }
    // The history section and the close button are the only controls.
    expect(view.getAllByRole('button')).toEqual([
      historyTrigger(),
      view.getByRole('button', { name: tCommon('close') }),
    ]);
  });

  it.each([CostChargeBasis.PER_UNIT, CostChargeBasis.PER_ORDER])(
    'shows the charge basis of an extra expense (%s)',
    (chargeBasis) => {
      renderDialog({ ...PROFILE, chargeBasis });

      const term = within(dialog()).getByText(tCosts('form.fields.chargeBasis'));
      expect(term.nextElementSibling).toHaveTextContent(tCosts(`chargeBasis.${chargeBasis}`));
    },
  );

  it('shows no charge basis for a product cost', () => {
    renderDialog({ ...PROFILE, type: CostProfileType.COGS });

    const view = within(dialog());
    expect(view.getByText(tCosts('types.COGS'))).toBeInTheDocument();
    expect(view.queryByText(tCosts('form.fields.chargeBasis'))).toBeNull();
    expect(view.queryByText(tCosts('chargeBasis.PER_UNIT'))).toBeNull();
  });

  it('the description states the same-day rule, with the 00:00 close, in both catalogs', () => {
    renderDialog();

    expect(dialog()).toHaveAccessibleDescription(/00:00/);
    expect(enMessages.costs.panel.viewDescription).toMatch(/00:00/);
    expect(enMessages.costs.panel.viewDescription).toMatch(/today/i);
  });

  it.each([null, ''])('an empty note shows a dash (%j)', (note) => {
    renderDialog({ ...PROFILE, note });

    expect(within(dialog()).getByText(EM_DASH)).toBeInTheDocument();
  });

  it('an archived profile carries the archived badge', () => {
    renderDialog({ ...PROFILE, archivedAt: '2026-05-01T12:00:00Z' });

    expect(within(dialog()).getByText(tCosts('panel.archivedBadge'))).toBeInTheDocument();
  });

  it('an active profile carries no archived badge', () => {
    renderDialog();

    expect(within(dialog()).queryByText(tCosts('panel.archivedBadge'))).toBeNull();
  });

  it('the history section is collapsed, and opening it loads the versions', async () => {
    const versions = serveVersions();
    const user = renderDialog();
    expect(historyTrigger()).toHaveAttribute('aria-expanded', 'false');
    expect(within(dialog()).queryByText(tCosts('detail.history.event.created'))).toBeNull();
    expect(versions.reads()).toBe(0);

    await user.click(historyTrigger());

    expect(
      await within(dialog()).findByText(tCosts('detail.history.event.created')),
    ).toBeInTheDocument();
    expect(within(dialog()).getByText(formatCurrency('19.90'))).toBeInTheDocument();
    expect(versions.reads()).toBe(1);
  });

  it('a failed history read offers a retry', async () => {
    const problem = problemApiError(500, 'INTERNAL_ERROR').problem;
    server.use(http.get(VERSIONS_URL, () => HttpResponse.json(problem, { status: 500 })));
    const user = renderDialog();

    await user.click(historyTrigger());
    const retry = await within(dialog()).findByRole('button', { name: tCommon('retry') });
    expect(within(dialog()).queryByText(tCosts('detail.history.empty.title'))).toBeNull();

    serveVersions();
    await user.click(retry);

    expect(
      await within(dialog()).findByText(tCosts('detail.history.event.created')),
    ).toBeInTheDocument();
  });
});
