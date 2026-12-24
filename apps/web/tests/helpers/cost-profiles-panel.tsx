import type { QueryClient } from '@tanstack/react-query';
import { createTranslator } from 'next-intl';
import * as React from 'react';
import { vi } from 'vitest';

import { CostProfilesPanel } from '@/features/costs/components/cost-profiles-panel';
import {
  CostProfileType,
  isCostChargeBasis,
  type CostProfile,
  type CostProfileListItem,
} from '@/features/costs/types/cost-profile.types';
import type { TodayOrderImpact } from '@/lib/today-order-impact/today-order-impact.api';

import trMessages from '../../messages/tr.json';

import { makeCostProfile } from './cost-fixtures';
import { TestScope, type TestScopeProps } from './current-scope';
import { HttpResponse, http, server } from './msw';
import { render, screen } from './render';

// The cost profiles panel's test bench: the API it reads and writes, the panel in a host that
// owns its open state, and the controls the tests look for. A test file that uses it mocks
// `next/navigation`, `@/i18n/navigation` and the two active-scope actions itself, since a
// `vi.mock` is hoisted only in the file that calls it.

// Expected copy comes from the catalog so the tests stay ASCII.
const tCosts = createTranslator({ locale: 'tr', messages: trMessages, namespace: 'costs' });
// The in-row amount editor speaks the cost popover's words.
const tPopover = createTranslator({
  locale: 'tr',
  messages: trMessages,
  namespace: 'products.costCell.popover',
});

export const ORG_ID = '00000000-0000-0000-0000-000000000001';
export const STORE_ID = '00000000-0000-0000-0000-0000000000a1';
const API = 'http://localhost:3001/v1';
export const LIST_URL = `${API}/organizations/${ORG_ID}/cost-profiles`;
export const IMPACT_URL = `${API}/organizations/${ORG_ID}/stores/${STORE_ID}/live-performance/today-order-impact`;

export const FLAG: CostProfileListItem = {
  ...makeCostProfile({
    id: '00000000-0000-0000-0000-0000000000c1',
    name: 'Flag 100x150',
    type: CostProfileType.COGS,
    amountGross: '25.00',
    vatRate: 20,
  }),
  attachedVariantCount: 3,
};
export const BAG: CostProfileListItem = {
  ...makeCostProfile({
    id: '00000000-0000-0000-0000-0000000000c2',
    name: 'Shipping bag',
    type: CostProfileType.OTHER,
    amountGross: '4.50',
    vatRate: 20,
  }),
  attachedVariantCount: 0,
};

export const OWN_IMPACT: TodayOrderImpact = {
  businessDate: '2026-01-01',
  changedOrderCount: 0,
  uncalculableOrderCount: 0,
  recalculatedOrderCount: 0,
  linkedProductCount: 1,
  linkedVariantCount: 1,
  linkedNotOnSaleVariantCount: 0,
  otherProductCount: 0,
  sharedAcrossProducts: false,
  otherProducts: [],
};
export const SHARED_IMPACT: TodayOrderImpact = {
  ...OWN_IMPACT,
  linkedProductCount: 2,
  linkedVariantCount: 2,
  otherProductCount: 2,
  sharedAcrossProducts: true,
  otherProducts: [
    { productId: 'product-a', title: 'Blue shirt', imageUrl: null },
    { productId: 'product-b', title: 'Red shirt', imageUrl: null },
  ],
};

export type User = ReturnType<typeof render>['user'];

/** The filter params of one list request; null where the request carried none. */
export interface ListRequest {
  q: string | null;
  type: string | null;
  archived: string | null;
  cursor: string | null;
}

export interface ServedProfiles {
  lists: ListRequest[];
  patches: unknown[];
  creates: unknown[];
  /** Archives (a timestamp) or restores (null) a profile for every later list read. */
  setArchivedAt: (profileId: string, archivedAt: string | null) => CostProfileListItem;
}

/** The amount and the charge basis a PATCH body carries. */
function pricedChangesOf(body: unknown): Partial<Pick<CostProfile, 'amountGross' | 'chargeBasis'>> {
  if (typeof body !== 'object' || body === null) return {};
  return {
    ...('amountGross' in body && typeof body.amountGross === 'string'
      ? { amountGross: body.amountGross }
      : {}),
    ...('chargeBasis' in body &&
    typeof body.chargeBasis === 'string' &&
    isCostChargeBasis(body.chargeBasis)
      ? { chargeBasis: body.chargeBasis }
      : {}),
  };
}

/**
 * Serves the profile list from `rows`, filtered by the search, the role and the archive state
 * as the API does, and keeps the writes: a PATCH changes its row, a POST adds one. Records
 * every request.
 */
export function serveProfiles(rows: CostProfileListItem[]): ServedProfiles {
  let current = rows;
  const lists: ListRequest[] = [];
  const patches: unknown[] = [];
  const creates: unknown[] = [];
  server.use(
    http.get(LIST_URL, ({ request }) => {
      const params = new URL(request.url).searchParams;
      const q = params.get('q');
      const type = params.get('type');
      const archived = params.get('archived');
      lists.push({ q, type, archived, cursor: params.get('cursor') });
      return HttpResponse.json({
        data: current.filter(
          (profile) =>
            (q === null || profile.name.toLowerCase().includes(q.toLowerCase())) &&
            (type === null || profile.type === type) &&
            (archived === 'true') === (profile.archivedAt !== null),
        ),
        meta: { nextCursor: null, hasMore: false },
      });
    }),
    http.patch(`${LIST_URL}/:profileId`, async ({ request, params }) => {
      const body: unknown = await request.json();
      patches.push(body);
      const changes = pricedChangesOf(body);
      current = current.map((profile) =>
        profile.id === params['profileId'] ? { ...profile, ...changes } : profile,
      );
      const patched = current.find((profile) => profile.id === params['profileId']);
      return HttpResponse.json(patched ?? FLAG);
    }),
    http.post(LIST_URL, async ({ request }) => {
      creates.push(await request.json());
      const created = { ...BAG, id: '00000000-0000-0000-0000-0000000000c9', name: 'Gift card' };
      current = [created, ...current];
      return HttpResponse.json(created, { status: 201 });
    }),
  );
  function setArchivedAt(profileId: string, archivedAt: string | null): CostProfileListItem {
    const profile = current.find((row) => row.id === profileId);
    if (profile === undefined) throw new Error(`No profile ${profileId}`);
    const changed = { ...profile, archivedAt };
    current = current.map((row) => (row.id === profileId ? changed : row));
    return changed;
  }
  return { lists, patches, creates, setArchivedAt };
}

/** Answers every impact preview with `impact` and keeps the changes that were asked about. */
export function serveImpact(impact: TodayOrderImpact): unknown[] {
  const changes: unknown[] = [];
  server.use(
    http.post(IMPACT_URL, async ({ request }) => {
      changes.push(await request.json());
      return HttpResponse.json(impact);
    }),
  );
  return changes;
}

/** Owns the open state as the products page does, with the button that opens the panel. */
function PanelHost({
  onShowProducts,
}: {
  onShowProducts: (profile: CostProfileListItem) => void;
}): React.ReactElement {
  const [open, setOpen] = React.useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open panel
      </button>
      <CostProfilesPanel
        orgId={ORG_ID}
        storeId={STORE_ID}
        open={open}
        onOpenChange={setOpen}
        onShowProducts={onShowProducts}
      />
    </>
  );
}

/** `queryClient` replaces the default one, which keeps no list once its view is left. */
export function renderPanel(
  role: NonNullable<TestScopeProps['role']> = 'OWNER',
  queryClient?: QueryClient,
): {
  user: User;
  onShowProducts: ReturnType<typeof vi.fn>;
} {
  const onShowProducts = vi.fn();
  const { user } = render(
    <TestScope role={role} orgId={ORG_ID} storeId={STORE_ID}>
      <PanelHost onShowProducts={onShowProducts} />
    </TestScope>,
    { queryClient },
  );
  return { user, onShowProducts };
}

export const panel = (): HTMLElement => screen.getByRole('dialog', { name: tCosts('panel.title') });
export const searchBox = (): HTMLElement =>
  screen.getByRole('textbox', { name: tCosts('panel.searchPlaceholder') });
export const newButton = (): HTMLElement =>
  screen.getByRole('button', { name: tCosts('panel.new') });
export const nameButton = (name: string): HTMLElement =>
  screen.getByRole('button', { name: tCosts('panel.editAria', { name }) });
export const amountButton = (name: string): HTMLElement =>
  screen.getByRole('button', { name: tCosts('panel.editAmountAria', { name }) });
/** The row's actions menu button. */
export const menuButton = (name: string): HTMLElement =>
  screen.getByRole('button', { name: tCosts('panel.rowActionsAria', { name }) });
export const amountInput = (): HTMLElement => screen.getByLabelText(tPopover('amountInputLabel'));

export function rowOf(name: string): HTMLElement {
  const row = screen.getByText(name).closest('li');
  if (row === null) throw new Error(`No row shows ${name}`);
  return row;
}

/** Opens the row's actions menu. */
export async function openRowMenu(user: User, name: string): Promise<HTMLElement> {
  await user.click(menuButton(name));
  return screen.findByRole('menu');
}

/** Opens the row's amount editor and types `amount` over the saved one. */
export async function typeRowAmount(user: User, name: string, amount: string): Promise<void> {
  await user.click(amountButton(name));
  await user.clear(amountInput());
  await user.type(amountInput(), amount);
}

export const saveAmount = (user: User): Promise<void> =>
  user.click(screen.getByRole('button', { name: tPopover('saveAmount') }));
