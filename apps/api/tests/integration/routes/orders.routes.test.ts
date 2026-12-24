import { Decimal } from 'decimal.js';
import { randomUUID } from 'node:crypto';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '@pazarsync/db';
import {
  BufferEntryStatus,
  OrderStatus,
  ProfitRecomputeReason,
  ProfitStatementView,
} from '@pazarsync/db/enums';
import {
  buildStatementBreakdown,
  computeParcelProfit,
  recomputeParcelProfit,
  statementTotalsFromStatement,
} from '@pazarsync/profit';
import { getBusinessDate, getBusinessDateAnchor } from '@pazarsync/utils';

import { createApp } from '../../../src/app';
import { FINALIZING_MAX_RECOMPUTE_ATTEMPTS } from '../../../src/lib/completed-days';
import {
  OPEN_DAY_MATCH_LIMIT,
  getOrdersSummary,
  listOrders,
} from '../../../src/services/order.service';
import {
  OrderDetailSchema,
  type OrderDetailResponse,
  type OrderItemCostComponents,
} from '../../../src/validators/order.validator';
import { bearer, createAuthenticatedTestUser } from '../../helpers/auth';
import { businessDayEdges } from '../../helpers/business-day-edges';
import { seedCalculableTrendyolOrder } from '../../helpers/calculable-order';
import { completedBusinessDayInstant, openBusinessDayInstant } from '../../helpers/completed-day';
import { ensureDbReachable, truncateAll } from '../../helpers/db';
import {
  COST_FIXTURE_EPOCH,
  createBufferEntry,
  createCostProfile,
  createMembership,
  createMemberStoreAccess,
  createOrder,
  createOrderClaim,
  createOrderClaimItem,
  createOrderItem,
  createOrganization,
  createProduct,
  createProductVariant,
  createProfitLine,
  createProfitStatement,
  createQuickCost,
  createStore,
} from '../../helpers/factories';
import {
  perOrderExpenseRuleFrom,
  purchaseCostRuleFrom,
  returnRuleFrom,
} from '../../helpers/profit-rule-cutovers';
import { ensureFeeDefinitions } from '../../helpers/seed-fee-definitions';

describe('Order routes', () => {
  const app = createApp();

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  // ─── Seed helpers ─────────────────────────────────────────────────────────

  // Seeds an order plus its estimate + best-known statements (net 60, margin 25
  // by default) so the list reads its profit fields from the statements, not the
  // legacy columns. Overrides shape the best-known view the list surfaces. The
  // order sits on a completed business day unless the test dates it: the list and
  // the summary show completed days only.
  async function seedSimpleOrder(
    orgId: string,
    storeId: string,
    overrides: {
      status?: 'DELIVERED' | 'PROCESSING' | 'CANCELLED' | 'RETURNED' | 'SHIPPED' | 'PENDING';
      platformOrderNumber?: string;
      orderDate?: Date;
      netProfit?: string;
      saleMarginPct?: string;
      costMarkupPct?: string | null;
    } = {},
  ) {
    const base = await createOrder(orgId, storeId, { status: overrides.status ?? 'DELIVERED' });
    const order = await prisma.order.update({
      where: { id: base.id },
      data: {
        platformOrderNumber: overrides.platformOrderNumber ?? `ON-${randomUUID().slice(0, 6)}`,
        orderDate: overrides.orderDate ?? completedBusinessDayInstant(),
        // GROSS konvansiyon: saleGross = KDV-dahil satış (eski net 200 + KDV 40).
        saleGross: new Decimal('240.00'),
        saleVat: new Decimal('40.00'),
      },
    });

    const netProfit = overrides.netProfit ?? '60.00';
    const saleMarginPct = overrides.saleMarginPct ?? '25.00';
    await createProfitStatement(order.id, orgId, storeId, {
      view: 'ESTIMATE',
      status: 'ESTIMATED',
      saleGross: '240.00',
      netProfit,
      saleMarginPct,
    });
    await createProfitStatement(order.id, orgId, storeId, {
      view: 'BEST_KNOWN',
      status: 'ESTIMATED',
      saleGross: '240.00',
      netProfit,
      saleMarginPct,
      costMarkupPct: overrides.costMarkupPct ?? null,
    });

    return order;
  }

  // ─── GET /v1/organizations/:orgId/stores/:storeId/orders ──────────────────

  describe('GET /v1/organizations/:orgId/stores/:storeId/orders', () => {
    it('returns 401 without a token', async () => {
      const org = await createOrganization();
      const store = await createStore(org.id);
      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`);
      expect(res.status).toBe(401);
    });

    it('returns costMarkupPct (ROI) on list items', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      await seedSimpleOrder(org.id, store.id, { costMarkupPct: '38.40' });

      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(200);
      const body = await res.json();
      // ROI reads the best-known statement's cost markup.
      expect(body.data[0].costMarkupPct).toBe('38.4');
    });

    it('lossOnly=true returns only orders whose consumed net profit is negative', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const profitable = await seedSimpleOrder(org.id, store.id);
      const losing = await seedSimpleOrder(org.id, store.id, { netProfit: '-50.00' });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?lossOnly=true`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      const ids = body.data.map((o: { id: string }) => o.id);
      expect(ids).toContain(losing.id);
      expect(ids).not.toContain(profitable.id);
    });

    it('lossOnly ignores an excluded order with no net profit', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const losing = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      await createProfitStatement(losing.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '240.00',
        netProfit: '-30.00',
        saleMarginPct: '-12.50',
      });
      // Excluded order: the best-known net profit is null, so the lossOnly filter
      // (best-known net < 0) must never match it, even though it carries no profit.
      const excluded = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      await prisma.order.update({
        where: { id: excluded.id },
        data: { profitExcludedAt: new Date(), profitExclusionReason: 'COST_DEADLINE_MISSED' },
      });
      await createProfitStatement(excluded.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'EXCLUDED',
        saleGross: '240.00',
        netProfit: null,
        saleMarginPct: null,
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?lossOnly=true`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      const ids = body.data.map((o) => o.id);
      expect(ids).toContain(losing.id);
      expect(ids).not.toContain(excluded.id);
    });

    it('returns 403 when caller is not a member of the org', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      const store = await createStore(org.id);
      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(403);
    });

    it('returns 404 when the store does not belong to the org', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const otherOrg = await createOrganization();
      const otherStore = await createStore(otherOrg.id);

      const res = await app.request(`/v1/organizations/${org.id}/stores/${otherStore.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(404);
    });

    it('returns an empty page for a store with no orders', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: unknown[];
        pagination: { page: number; perPage: number; total: number; totalPages: number };
      };
      expect(body.data).toEqual([]);
      expect(body.pagination.total).toBe(0);
      expect(body.pagination.totalPages).toBe(0);
    });

    it('returns orders sorted by orderDate desc with itemCount', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const older = await seedSimpleOrder(org.id, store.id, {
        orderDate: new Date('2026-04-01T10:00:00Z'),
      });
      const newer = await seedSimpleOrder(org.id, store.id, {
        orderDate: new Date('2026-04-15T10:00:00Z'),
      });

      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: { id: string; orderDate: string; itemCount: number }[];
      };
      expect(body.data.map((o) => o.id)).toEqual([newer.id, older.id]);
      expect(body.data[0]?.itemCount).toBe(0);
    });

    it('exposes saleMarginPct from the best-known statement', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const a = await seedSimpleOrder(org.id, store.id, {
        orderDate: new Date('2026-04-02T10:00:00Z'),
        saleMarginPct: '18.50',
      });
      const b = await seedSimpleOrder(org.id, store.id, {
        orderDate: new Date('2026-04-01T10:00:00Z'),
        saleMarginPct: '17.25',
      });

      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string; saleMarginPct: string | null }[] };
      const byId = new Map(body.data.map((o) => [o.id, o.saleMarginPct]));
      expect(byId.get(a.id)).toBe('18.5');
      expect(byId.get(b.id)).toBe('17.25');
    });

    it('serves promotionDisplays on list rows (null when the order has no promotion)', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const withPromo = await createOrder(org.id, store.id, {
        orderDate: new Date('2026-04-02T10:00:00Z'),
        promotionDisplays: [{ displayName: 'Sepette İndirim', amountGross: '20.00' }],
      });
      const noPromo = await createOrder(org.id, store.id, {
        orderDate: new Date('2026-04-01T10:00:00Z'),
      });

      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: {
          id: string;
          promotionDisplays: { displayName: string; amountGross: string }[] | null;
        }[];
      };
      const byId = new Map(body.data.map((o) => [o.id, o.promotionDisplays]));
      expect(byId.get(withPromo.id)).toEqual([
        { displayName: 'Sepette İndirim', amountGross: '20.00' },
      ]);
      // No promotion → null (the frontend hides the indicator).
      expect(byId.get(noPromo.id)).toBeNull();
    });

    it('flags an export order with isExportSale on the list row and the detail', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const exportOrder = await createOrder(org.id, store.id, {
        orderDate: new Date('2026-04-02T10:00:00Z'),
        isExportSale: true,
      });
      const domestic = await createOrder(org.id, store.id, {
        orderDate: new Date('2026-04-01T10:00:00Z'),
      });

      const list = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(list.status).toBe(200);
      const listBody = await list.json();
      expect(listBody.data).toEqual([
        expect.objectContaining({ id: exportOrder.id, isExportSale: true }),
        expect.objectContaining({ id: domestic.id, isExportSale: false }),
      ]);

      const detail = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${exportOrder.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(detail.status).toBe(200);
      expect(await detail.json()).toEqual(
        expect.objectContaining({ id: exportOrder.id, isExportSale: true }),
      );
    });

    it('sorts by saleMarginPct ascending and descending via sort=marginPct', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const low = await seedSimpleOrder(org.id, store.id, { saleMarginPct: '5.00' });
      const mid = await seedSimpleOrder(org.id, store.id, { saleMarginPct: '15.00' });
      const high = await seedSimpleOrder(org.id, store.id, { saleMarginPct: '40.00' });

      const asc = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?sort=marginPct`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      const ascBody = (await asc.json()) as { data: { id: string }[] };
      expect(ascBody.data.map((o) => o.id)).toEqual([low.id, mid.id, high.id]);

      const desc = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?sort=-marginPct`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      const descBody = (await desc.json()) as { data: { id: string }[] };
      expect(descBody.data.map((o) => o.id)).toEqual([high.id, mid.id, low.id]);
    });

    it('returns the estimated and settled net profit from the two statements', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // Reconciliation started → settled net profit surfaces (the best-known net).
      const settled = await createOrder(org.id, store.id, {
        orderDate: new Date('2026-04-02T10:00:00Z'),
      });
      await createProfitStatement(settled.id, org.id, store.id, {
        view: 'ESTIMATE',
        status: 'ESTIMATED',
        saleGross: '240.00',
        netProfit: '60.00',
      });
      await createProfitStatement(settled.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'PARTIALLY_SETTLED',
        saleGross: '240.00',
        netProfit: '55.00',
        reconciliationStatus: 'PARTIALLY_SETTLED',
      });

      // Best-known still NOT_SETTLED → settled net profit stays null (decision 1).
      const unsettled = await createOrder(org.id, store.id, {
        orderDate: new Date('2026-04-01T10:00:00Z'),
      });
      await createProfitStatement(unsettled.id, org.id, store.id, {
        view: 'ESTIMATE',
        status: 'ESTIMATED',
        saleGross: '240.00',
        netProfit: '70.00',
      });
      await createProfitStatement(unsettled.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'ESTIMATED',
        saleGross: '240.00',
        netProfit: '70.00',
        reconciliationStatus: 'NOT_SETTLED',
      });

      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        data: { id: string; estimatedNetProfit: string | null; settledNetProfit: string | null }[];
      };
      const byId = new Map(body.data.map((o) => [o.id, o]));
      expect(byId.get(settled.id)?.estimatedNetProfit).toBe('60');
      expect(byId.get(settled.id)?.settledNetProfit).toBe('55');
      expect(byId.get(unsettled.id)?.estimatedNetProfit).toBe('70');
      expect(byId.get(unsettled.id)?.settledNetProfit).toBeNull();
    });

    it('filters by reconciliationStatus from the best-known statement', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const partial = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      await createProfitStatement(partial.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '240.00',
        netProfit: '55.00',
        reconciliationStatus: 'PARTIALLY_SETTLED',
      });
      const notSettled = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      await createProfitStatement(notSettled.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '240.00',
        netProfit: '60.00',
        reconciliationStatus: 'NOT_SETTLED',
      });
      const noStatement = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });

      const notSettledRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?reconciliationStatus=NOT_SETTLED`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      const notSettledBody = (await notSettledRes.json()) as { data: { id: string }[] };
      const notSettledIds = notSettledBody.data.map((o) => o.id);
      // NOT_SETTLED includes the statement-less order (decision 2).
      expect(notSettledIds).toContain(notSettled.id);
      expect(notSettledIds).toContain(noStatement.id);
      expect(notSettledIds).not.toContain(partial.id);

      const partialRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?reconciliationStatus=PARTIALLY_SETTLED`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      const partialBody = (await partialRes.json()) as { data: { id: string }[] };
      expect(partialBody.data.map((o) => o.id)).toEqual([partial.id]);
    });

    it('filters by reconciliationStatus FULLY_SETTLED', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const fully = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      await createProfitStatement(fully.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'SETTLED',
        saleGross: '240.00',
        netProfit: '50.00',
        reconciliationStatus: 'FULLY_SETTLED',
      });
      const partial = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      await createProfitStatement(partial.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '240.00',
        netProfit: '55.00',
        reconciliationStatus: 'PARTIALLY_SETTLED',
      });
      const notSettled = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      await createProfitStatement(notSettled.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '240.00',
        netProfit: '60.00',
        reconciliationStatus: 'NOT_SETTLED',
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?reconciliationStatus=FULLY_SETTLED`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      // Only the fully-settled best-known statement matches; partial and not-settled drop.
      expect(body.data.map((o) => o.id)).toEqual([fully.id]);
    });

    it('breaks equal margins by order id across the segment boundary', async () => {
      // Three orders share the same best-known margin, so segment 1 falls back to
      // its order-id-descending tiebreaker; a fourth order has no statement and
      // lands in segment 2 (also order id descending). perPage 2 forces the two
      // segments to meet mid-page, proving the tiebreaker is stable across the
      // boundary with no repeat or gap.
      const org = await createOrganization();
      const store = await createStore(org.id);

      const withStatement: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const order = await createOrder(org.id, store.id, {
          orderDate: completedBusinessDayInstant(),
        });
        await createProfitStatement(order.id, org.id, store.id, {
          view: 'BEST_KNOWN',
          saleGross: '100.00',
          netProfit: '10.00',
          saleMarginPct: '10.00',
        });
        withStatement.push(order.id);
      }
      const noStatement = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });

      // Segment 1 shares one margin → order id descending; segment 2 follows.
      const expected = [...[...withStatement].sort().reverse(), noStatement.id];

      for (const sort of ['marginPct', '-marginPct'] as const) {
        const paged: string[] = [];
        for (let page = 1; page <= 2; page += 1) {
          const result = await listOrders(org.id, store.id, { page, perPage: 2, sort });
          for (const row of result.data) paged.push(row.id);
        }
        expect(paged).toEqual(expected);
        expect(new Set(paged).size).toBe(4);
      }
    });

    it('pages a margin sort across orders with and without a statement', async () => {
      // perPage 2 forces the segment-1 (has a statement) / segment-2 (none)
      // boundary mid-page, so it exercises listOrders directly (the wire schema
      // locks perPage to {10,25,50,100}).
      const org = await createOrganization();
      const store = await createStore(org.id);

      const m5 = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      await createProfitStatement(m5.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '100.00',
        netProfit: '5.00',
        saleMarginPct: '5.00',
      });
      const m15 = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      await createProfitStatement(m15.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '100.00',
        netProfit: '15.00',
        saleMarginPct: '15.00',
      });
      const mNull = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      await createProfitStatement(mNull.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '100.00',
        netProfit: null,
        saleMarginPct: null,
      });
      const noStmtA = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      const noStmtB = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });

      // Segment 2 is ordered by order id descending in both directions.
      const segment2Desc = [noStmtA.id, noStmtB.id].sort().reverse();

      for (const sort of ['marginPct', '-marginPct'] as const) {
        const segment1 =
          sort === 'marginPct' ? [m5.id, m15.id, mNull.id] : [m15.id, m5.id, mNull.id];
        const expected = [...segment1, ...segment2Desc];

        const paged: string[] = [];
        for (let page = 1; page <= 3; page += 1) {
          const result = await listOrders(org.id, store.id, { page, perPage: 2, sort });
          for (const row of result.data) paged.push(row.id);
        }
        expect(paged).toEqual(expected);
        expect(new Set(paged).size).toBe(5);
      }
    });

    it('reports the best-known sale and zero for a cancelled order', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // Return-adjusted order → the best-known statement's sale wins.
      const withReturn = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
        saleGross: '240.00',
      });
      await createProfitStatement(withReturn.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '180.00',
        netProfit: '40.00',
      });
      // Cancelled order, no statement → sale is 0 (rule B5).
      const cancelled = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
        saleGross: '240.00',
      });
      // Plain order, no statement → its own sale.
      const plain = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
        saleGross: '150.00',
      });

      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string; saleGross: string | null }[] };
      const byId = new Map(body.data.map((o) => [o.id, o.saleGross]));
      expect(byId.get(withReturn.id)).toBe('180');
      expect(byId.get(cancelled.id)).toBe('0');
      expect(byId.get(plain.id)).toBe('150');
    });

    it('never shows a profit for an excluded order', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const normal = await seedSimpleOrder(org.id, store.id); // best-known net 60, sale 240
      const excluded = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
        saleGross: '100.00',
      });
      await prisma.order.update({
        where: { id: excluded.id },
        data: { profitExcludedAt: new Date(), profitExclusionReason: 'COST_DEADLINE_MISSED' },
      });
      await createProfitStatement(excluded.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'EXCLUDED',
        saleGross: '100.00',
        netProfit: null,
        saleMarginPct: null,
        costMarkupPct: null,
      });

      const listRes = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      const listBody = (await listRes.json()) as {
        data: {
          id: string;
          estimatedNetProfit: string | null;
          settledNetProfit: string | null;
          saleMarginPct: string | null;
          costMarkupPct: string | null;
          saleGross: string | null;
        }[];
      };
      const row = listBody.data.find((o) => o.id === excluded.id);
      expect(row?.estimatedNetProfit).toBeNull();
      expect(row?.settledNetProfit).toBeNull();
      expect(row?.saleMarginPct).toBeNull();
      expect(row?.costMarkupPct).toBeNull();
      // Revenue still counts even though profit is excluded.
      expect(row?.saleGross).toBe('100');

      const summaryRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/summary`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      const summaryBody = (await summaryRes.json()) as {
        totalRevenueGross: string;
        netProfitGross: string;
      };
      // Net profit excludes the stamped order (null net); revenue includes it.
      expect(summaryBody.netProfitGross).toBe('60');
      expect(summaryBody.totalRevenueGross).toBe('340');
      expect(normal.id).not.toBe(excluded.id);
    });

    it('hides the profit of a cancelled order without a penalty line', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // Cancelled with no penalty: both views are CANCELLED with a zero net profit.
      // Reconciliation has finished, so without the rule the settled net would show 0.
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
        saleGross: '240.00',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'ESTIMATE',
        status: 'CANCELLED',
        saleGross: '0',
        netProfit: '0',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'CANCELLED',
        saleGross: '0',
        netProfit: '0',
        reconciliationStatus: 'FULLY_SETTLED',
      });

      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(200);
      const body: {
        data: {
          id: string;
          estimatedNetProfit: string | null;
          settledNetProfit: string | null;
          saleGross: string | null;
        }[];
      } = await res.json();
      const row = body.data.find((o) => o.id === order.id);
      expect(row?.estimatedNetProfit).toBeNull();
      expect(row?.settledNetProfit).toBeNull();
      expect(row?.saleGross).toBe('0');
    });

    it('shows the profit of a cancelled order that carries a penalty', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // The engine writes no estimate line for a cancellation, so the estimate view is a
      // zero-net CANCELLED view. The penalty arrives with the settlement on the best-known
      // view: its non-zero net profit stays visible as the settled profit.
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
        saleGross: '240.00',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'ESTIMATE',
        status: 'CANCELLED',
        saleGross: '0',
        netProfit: '0',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'CANCELLED',
        saleGross: '0',
        netProfit: '-15.00',
        reconciliationStatus: 'FULLY_SETTLED',
      });

      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(200);
      const body: {
        data: { id: string; estimatedNetProfit: string | null; settledNetProfit: string | null }[];
      } = await res.json();
      const row = body.data.find((o) => o.id === order.id);
      expect(row?.estimatedNetProfit).toBeNull();
      expect(row?.settledNetProfit).toBe('-15');
    });

    it('reads the sale VAT from the best-known statement', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // The order column holds the pre-return VAT (36.06); the best-known statement's
      // output VAT (12.73) is what remains after the return, alongside its sale (140).
      const withStatement = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
        saleGross: '240.00',
        saleVat: '36.06',
      });
      await createProfitStatement(withStatement.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '140.00',
        vatOutput: '12.73',
        netProfit: '20.00',
      });
      // Cancelled, no statement: VAT is 0 like its sale (rule B5).
      const cancelled = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
        saleGross: '240.00',
        saleVat: '36.06',
      });
      // Open, no statement: the order's own VAT column.
      const open = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'PROCESSING',
        saleGross: '240.00',
        saleVat: '36.06',
      });

      const listRes = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(listRes.status).toBe(200);
      const listBody: { data: { id: string; saleGross: string | null; saleVat: string | null }[] } =
        await listRes.json();
      const byId = new Map(listBody.data.map((o) => [o.id, o]));
      expect(byId.get(withStatement.id)?.saleGross).toBe('140');
      expect(byId.get(withStatement.id)?.saleVat).toBe('12.73');
      expect(byId.get(cancelled.id)?.saleVat).toBe('0');
      expect(byId.get(open.id)?.saleVat).toBe('36.06');

      const detailRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${withStatement.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(detailRes.status).toBe(200);
      const detailBody: { saleVat: string | null } = await detailRes.json();
      expect(detailBody.saleVat).toBe('12.73');
    });

    it('filters by status', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const delivered = await seedSimpleOrder(org.id, store.id, { status: 'DELIVERED' });
      await seedSimpleOrder(org.id, store.id, { status: 'CANCELLED' });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?status=DELIVERED`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      expect(body.data.map((o) => o.id)).toEqual([delivered.id]);
    });

    it('filters by orderDate range', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const inWindow = await seedSimpleOrder(org.id, store.id, {
        orderDate: new Date('2026-04-10T10:00:00Z'),
      });
      await seedSimpleOrder(org.id, store.id, {
        orderDate: new Date('2026-03-01T10:00:00Z'),
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?from=2026-04-01&to=2026-04-30`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      expect(body.data.map((o) => o.id)).toEqual([inWindow.id]);
    });

    it('to=<day> lists an order placed at 23:30 Istanbul on that day', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const edges = businessDayEdges();

      const lateInDay = await seedSimpleOrder(org.id, store.id, { orderDate: edges.lateInDay });
      await seedSimpleOrder(org.id, store.id, { orderDate: edges.nextDayEarly });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?from=${edges.day}&to=${edges.day}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body: { data: { id: string }[]; pagination: { total: number } } = await res.json();
      // The 00:10 order of the next day stays out.
      expect(body.data.map((o) => o.id)).toEqual([lateInDay.id]);
      expect(body.pagination.total).toBe(1);
    });

    it('from=<day> lists an order placed at 00:30 Istanbul on that day', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const edges = businessDayEdges();

      const earlyInDay = await seedSimpleOrder(org.id, store.id, { orderDate: edges.earlyInDay });
      await seedSimpleOrder(org.id, store.id, { orderDate: edges.prevDayLate });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?from=${edges.day}&to=${edges.day}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body: { data: { id: string }[]; pagination: { total: number } } = await res.json();
      // The 23:30 order of the previous day stays out.
      expect(body.data.map((o) => o.id)).toEqual([earlyInDay.id]);
      expect(body.pagination.total).toBe(1);
    });

    it('filters by substring search on platformOrderNumber', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const match = await seedSimpleOrder(org.id, store.id, {
        platformOrderNumber: 'TY-2024-AB',
      });
      await seedSimpleOrder(org.id, store.id, { platformOrderNumber: 'HB-9999' });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?q=TY-2024`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { data: { id: string }[] };
      expect(body.data.map((o) => o.id)).toEqual([match.id]);
    });

    it('paginates with page + perPage', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // Seed 7 orders with descending orderDate so the natural sort matches index order.
      const orders = [];
      for (let i = 0; i < 7; i += 1) {
        orders.push(
          await seedSimpleOrder(org.id, store.id, {
            orderDate: new Date(`2026-04-${(20 - i).toString().padStart(2, '0')}T10:00:00Z`),
          }),
        );
      }

      const page1 = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?page=1&perPage=10`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      const body1 = (await page1.json()) as {
        data: { id: string }[];
        pagination: { total: number; totalPages: number };
      };
      expect(body1.pagination.total).toBe(7);
      expect(body1.pagination.totalPages).toBe(1);
      expect(body1.data).toHaveLength(7);
    });

    it('costStatus=excluded returns only profit-excluded orders; costStatus=calculated only profit-known', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const calc = await seedSimpleOrder(org.id, store.id, { platformOrderNumber: 'CALC-1' });
      const excluded = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await prisma.order.update({
        where: { id: excluded.id },
        data: { profitExcludedAt: new Date(), profitExclusionReason: 'COST_DEADLINE_MISSED' },
      });

      const excludedRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?costStatus=excluded`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(excludedRes.status).toBe(200);
      const excludedBody = (await excludedRes.json()) as { data: { id: string }[] };
      expect(excludedBody.data.map((o) => o.id)).toEqual([excluded.id]);

      const calcRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?costStatus=calculated`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      const calcBody = (await calcRes.json()) as { data: { id: string }[] };
      expect(calcBody.data.map((o) => o.id)).toEqual([calc.id]);
    });

    it('returns counts honoring sibling filters but ignoring costStatus', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      await seedSimpleOrder(org.id, store.id, { status: 'DELIVERED' }); // calc + delivered
      const exDelivered = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      const exCancelled = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
      });
      await prisma.order.updateMany({
        where: { id: { in: [exDelivered.id, exCancelled.id] } },
        data: { profitExcludedAt: new Date(), profitExclusionReason: 'LATE_UNCOSTED_ARRIVAL' },
      });

      const allRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?costStatus=calculated`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      const allBody = (await allRes.json()) as {
        counts: { calculated: number; excluded: number };
        data: unknown[];
      };
      expect(allBody.counts).toEqual({ calculated: 1, excluded: 2 });
      expect(allBody.data).toHaveLength(1);

      const deliveredRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?costStatus=excluded&status=DELIVERED`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      const deliveredBody = (await deliveredRes.json()) as {
        counts: { calculated: number; excluded: number };
        data: unknown[];
      };
      expect(deliveredBody.counts).toEqual({ calculated: 1, excluded: 1 });
      expect(deliveredBody.data).toHaveLength(1);

      // Flipping ONLY the segment (same scope, no sibling filter change) must
      // leave the counts identical — the user-facing invariant "both tabs show
      // the same honest totals regardless of which segment is active".
      const excludedRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?costStatus=excluded`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      const excludedBody = (await excludedRes.json()) as {
        counts: { calculated: number; excluded: number };
        data: unknown[];
      };
      expect(excludedBody.counts).toEqual(allBody.counts);
      expect(excludedBody.data).toHaveLength(2);
    });

    it('rejects an invalid perPage value at the Zod boundary', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders?perPage=7`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(422);
    });

    it('returns the blocking causes of a not-computable best-known statement as profitBlockers', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const carrierIssue = {
        code: 'CARRIER_NOT_RECOGNIZED',
        orderItemId: null,
        detail: 'Alternative Delivery',
      };

      // The list row reads its best-known view, the same view as the detail.
      // Blocked: a Trendyol-contract order with a cost whose carrier name is not
      // recognized, so the carrier is the only blocking cause. A warning stored beside it
      // does not block and stays out of profitBlockers.
      const blocked = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await prisma.order.update({
        where: { id: blocked.id },
        data: { cargoProviderName: 'Alternative Delivery' },
      });
      await createProfitStatement(blocked.id, org.id, store.id, {
        view: 'ESTIMATE',
        status: 'NOT_COMPUTABLE',
        saleGross: '240.00',
        netProfit: null,
        issues: [carrierIssue],
      });
      await createProfitStatement(blocked.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'NOT_COMPUTABLE',
        saleGross: '240.00',
        netProfit: null,
        issues: [
          carrierIssue,
          { code: 'AMBIGUOUS_RECORD_MATCH', orderItemId: null, detail: 'rec-1' },
        ],
      });
      // Computed: an estimated statement still carrying the retired
      // SELLER_CARGO_AGREEMENT_ESTIMATE warning (an engine before version 13 wrote it) reads
      // fine and has no blockers.
      const computed = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await createProfitStatement(computed.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'ESTIMATED',
        saleGross: '240.00',
        netProfit: '60.00',
        issues: [{ code: 'SELLER_CARGO_AGREEMENT_ESTIMATE', orderItemId: null, detail: null }],
      });
      // The status is the gate, not the code: an estimated statement that still carries a
      // blocking code (an engine before version 12 wrote such rows) has no blockers.
      const staleWarned = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await createProfitStatement(staleWarned.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'ESTIMATED',
        saleGross: '240.00',
        netProfit: '60.00',
        issues: [carrierIssue],
      });
      // Excluded from profit: its EXCLUDED statement has no blockers.
      const excluded = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await prisma.order.update({
        where: { id: excluded.id },
        data: { profitExcludedAt: new Date(), profitExclusionReason: 'COST_DEADLINE_MISSED' },
      });
      await createProfitStatement(excluded.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'EXCLUDED',
        saleGross: '240.00',
        netProfit: null,
        issues: [{ code: 'MISSING_COST', orderItemId: null, detail: null }],
      });
      // Cancelled (even one still missing reference data), and an order with no statement
      // yet: no blockers either.
      const cancelled = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
      });
      await createProfitStatement(cancelled.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'CANCELLED',
        saleGross: '0',
        netProfit: '0',
        issues: [{ code: 'REFERENCE_DATA_MISSING', orderItemId: null, detail: 'FEE:SHIPPING' }],
      });
      const fresh = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });

      const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(res.status).toBe(200);
      const body: { data: { id: string; profitBlockers: unknown }[] } = await res.json();
      const blockersOf = (orderId: string): unknown =>
        body.data.find((row) => row.id === orderId)?.profitBlockers;

      expect(blockersOf(blocked.id)).toEqual([
        { code: 'CARRIER_NOT_RECOGNIZED', detail: 'Alternative Delivery' },
      ]);
      expect(blockersOf(computed.id)).toEqual([]);
      expect(blockersOf(staleWarned.id)).toEqual([]);
      expect(blockersOf(excluded.id)).toEqual([]);
      expect(blockersOf(cancelled.id)).toEqual([]);
      expect(blockersOf(fresh.id)).toEqual([]);
    });

    it('reads the list row and the detail blockers from the best-known view: an invoiced order whose estimate stays blocked has none', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const carrierIssue = {
        code: 'CARRIER_NOT_RECOGNIZED',
        orderItemId: null,
        detail: 'Yeni Kargo Marketplace',
      };

      // A Trendyol-agreement order whose carrier name is not recognized, after its cargo
      // invoice landed: the estimate view (the order-time estimate) is still blocked on the
      // carrier, while the best-known view is computed from the invoice. The order's profit
      // is computable, so neither surface lists a blocker: the list row's estimate cell is
      // a plain empty value and its settled profit and margin are filled.
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await prisma.order.update({
        where: { id: order.id },
        data: { cargoProviderName: 'Yeni Kargo Marketplace' },
      });
      await createProfitLine(order.id, org.id, store.id, {
        orderItemId: null,
        type: 'SHIPPING',
        level: 'PARCEL',
        certainty: 'ACTUAL',
        source: 'CARGO_INVOICE',
        amountGross: '98.34',
        amountVat: '16.39',
        vatRatePct: '20',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'ESTIMATE',
        status: 'NOT_COMPUTABLE',
        saleGross: '240.00',
        netProfit: null,
        issues: [carrierIssue],
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'PARTIALLY_SETTLED',
        reconciliationStatus: 'PARTIALLY_SETTLED',
        saleGross: '240.00',
        netProfit: '60.00',
        saleMarginPct: '25.00',
      });

      const listRes = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(listRes.status).toBe(200);
      const list: {
        data: {
          id: string;
          estimatedNetProfit: string | null;
          settledNetProfit: string | null;
          saleMarginPct: string | null;
          profitBlockers: unknown;
        }[];
      } = await listRes.json();
      const row = list.data.find((item) => item.id === order.id);
      expect(row?.estimatedNetProfit).toBeNull();
      expect(row?.settledNetProfit).toBe('60');
      expect(row?.saleMarginPct).toBe('25');
      expect(row?.profitBlockers).toEqual([]);

      const detailRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(detailRes.status).toBe(200);
      const detail: { profitBlockers: unknown; profitBreakdown: unknown } = await detailRes.json();
      expect(detail.profitBlockers).toEqual([]);
      expect(detail.profitBreakdown).not.toBeNull();
    });

    it('keeps the list up when stored issues are corrupt: those rows read no blockers', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // Two not-computable best-known statements (the view the list row reads) whose stored
      // issues the reader rejects (an unknown code, and a value that is not an array),
      // beside a healthy blocked order.
      const unknownCode = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await createProfitStatement(unknownCode.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'NOT_COMPUTABLE',
        saleGross: '240.00',
        netProfit: null,
        issues: [{ code: 'NOT_A_REAL_CODE', orderItemId: null, detail: null }],
      });
      const notArray = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await createProfitStatement(notArray.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'NOT_COMPUTABLE',
        saleGross: '240.00',
        netProfit: null,
        issues: { broken: true },
      });
      const healthy = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await createProfitStatement(healthy.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'NOT_COMPUTABLE',
        saleGross: '240.00',
        netProfit: null,
        issues: [{ code: 'MISSING_COST', orderItemId: null, detail: null }],
      });

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
          headers: { Authorization: bearer(user.accessToken) },
        });
        expect(res.status).toBe(200);
        const body: { data: { id: string; profitBlockers: unknown }[] } = await res.json();
        const blockersOf = (orderId: string): unknown =>
          body.data.find((row) => row.id === orderId)?.profitBlockers;

        expect(body.data).toHaveLength(3);
        expect(blockersOf(unknownCode.id)).toEqual([]);
        expect(blockersOf(notArray.id)).toEqual([]);
        expect(blockersOf(healthy.id)).toEqual([{ code: 'MISSING_COST', detail: null }]);

        // One [profit-read] line for the request, counting both failed rows (owner
        // decision 2026-11-04: the page opens, the error is logged).
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
          '[profit-read] in-request profit computation failed',
          expect.objectContaining({
            surface: 'order-list',
            organizationId: org.id,
            failedCount: 2,
          }),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });
  });

  // ─── GET /v1/organizations/:orgId/stores/:storeId/orders/:orderId ─────────

  describe('GET /v1/organizations/:orgId/stores/:storeId/orders/:orderId', () => {
    it('returns 404 for an unknown order id', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${randomUUID()}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(404);
    });

    it('returns the order with its claims and no fee or payment-order fields', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const order = await seedSimpleOrder(org.id, store.id);

      const claim = await createOrderClaim(org.id, store.id, order.id, { resolved: false });
      await createOrderClaimItem(claim.id, {
        reasonCode: 'DAMAGEDITEM',
        reasonName: 'Üründe hasar var',
        status: 'WaitingInAction',
        acceptedBySeller: false,
        resolved: false,
      });

      // Unmatched line (PR-1 always-persist): variant null, item-level barcode
      // is the only product trace until variant resolution links it (#315).
      await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: '8680000000001',
          platformLineId: 9001n,
          quantity: 1,
        },
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        id: string;
        store: { id: string; platform: string };
        claims: { marketplaceClaimId: string; items: { reasonCode: string }[] }[];
        saleGross: string | null;
        items: { barcode: string | null; variant: unknown }[];
        profitExcludedAt: string | null;
        profitExclusionReason: string | null;
      };
      expect(body.id).toBe(order.id);
      expect(body.store.id).toBe(store.id);
      expect(body.saleGross).toBe('240');
      // The fee list and the payment-order fields left the wire contract.
      expect(body).not.toHaveProperty('fees');
      expect(body).not.toHaveProperty('paymentOrderId');
      expect(body).not.toHaveProperty('paymentDate');
      expect(body.claims).toHaveLength(1);
      expect(body.claims[0]?.items[0]?.reasonCode).toBe('DAMAGEDITEM');
      // Unmatched line: variant null, the item-level barcode carries the trace.
      expect(body.items).toHaveLength(1);
      expect(body.items[0]?.variant).toBeNull();
      expect(body.items[0]?.barcode).toBe('8680000000001');
      // Calculated order: exclusion fields present and null (spec 2026-06-12).
      expect(body.profitExcludedAt).toBeNull();
      expect(body.profitExclusionReason).toBeNull();
    });

    it('derives vendorMissing on unmatched lines from CatalogBarcodeMiss (true only for a confirmed gap)', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const order = await seedSimpleOrder(org.id, store.id);

      // Unmatched line A: barcode is a CONFIRMED catalog gap (vendorMissing=true).
      await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'GAP-CONFIRMED',
          platformLineId: 9101n,
          quantity: 1,
        },
      });
      // Unmatched line B: barcode has NO miss row → vendorMissing=false.
      await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'AWAITING-MATCH',
          platformLineId: 9102n,
          quantity: 1,
        },
      });
      await prisma.catalogBarcodeMiss.create({
        data: {
          organizationId: org.id,
          storeId: store.id,
          barcode: 'GAP-CONFIRMED',
          vendorMissing: true,
        },
      });
      // A transient-miss row (vendorMissing=false) must NOT flip the badge.
      await prisma.catalogBarcodeMiss.create({
        data: {
          organizationId: org.id,
          storeId: store.id,
          barcode: 'AWAITING-MATCH',
          vendorMissing: false,
        },
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: { barcode: string | null; variant: unknown; vendorMissing: boolean }[];
      };
      const byBarcode = new Map(body.items.map((i) => [i.barcode, i.vendorMissing]));
      expect(byBarcode.get('GAP-CONFIRMED')).toBe(true);
      // No miss row OR a transient miss → false.
      expect(byBarcode.get('AWAITING-MATCH')).toBe(false);
    });

    it('reports vendorMissing=false on a matched line even if its barcode has a vendor-missing row', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const order = await seedSimpleOrder(org.id, store.id);

      // A matched line (variant resolved) — vendorMissing is meaningless here and
      // must be false, even though a stale miss row exists for the same barcode.
      const product = await prisma.product.create({
        data: {
          organizationId: org.id,
          storeId: store.id,
          platformContentId: 970001n,
          productMainId: 'PM-VM',
          title: 'Eşleşmiş Ürün',
        },
      });
      const variant = await prisma.productVariant.create({
        data: {
          organizationId: org.id,
          storeId: store.id,
          productId: product.id,
          platformVariantId: 870001n,
          barcode: 'MATCHED-BC',
          stockCode: 'SC-VM',
          salePrice: '100.00',
          listPrice: '120.00',
        },
      });
      await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: variant.id,
          barcode: 'MATCHED-BC',
          platformLineId: 9201n,
          quantity: 1,
        },
      });
      await prisma.catalogBarcodeMiss.create({
        data: {
          organizationId: org.id,
          storeId: store.id,
          barcode: 'MATCHED-BC',
          vendorMissing: true,
        },
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: { variant: unknown; vendorMissing: boolean }[];
      };
      expect(body.items).toHaveLength(1);
      expect(body.items[0]?.variant).not.toBeNull();
      expect(body.items[0]?.vendorMissing).toBe(false);
    });

    it('returns the exclusion fields for a profit-excluded order', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      await prisma.order.update({
        where: { id: order.id },
        data: { profitExcludedAt: new Date(), profitExclusionReason: 'COST_DEADLINE_MISSED' },
      });
      // An excluded best-known statement carries no net profit, so the detail serves a
      // null breakdown and null estimated profit even though the statement exists.
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'EXCLUDED',
        saleGross: '100.00',
        netProfit: null,
        saleMarginPct: null,
        costMarkupPct: null,
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        profitExcludedAt: string | null;
        profitExclusionReason: string | null;
        estimatedNetProfit: string | null;
        profitBreakdown: unknown;
      };
      expect(body.profitExcludedAt).not.toBeNull();
      expect(body.profitExclusionReason).toBe('COST_DEADLINE_MISSED');
      expect(body.estimatedNetProfit).toBeNull();
      // Profit-excluded → no backend-computed breakdown.
      expect(body.profitBreakdown).toBeNull();
    });

    it('returns the profit breakdown from the best-known statement', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const orderId = await seedCalculableTrendyolOrder(org.id, store.id);

      // Run the writer so the detail reads the stored best-known statement + lines.
      await prisma.$transaction(
        (tx) => recomputeParcelProfit(tx, { organizationId: org.id, orderId }),
        {
          maxWait: 15000,
          timeout: 30000,
        },
      );

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${orderId}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        profitBreakdown: {
          saleGross: string;
          costGross: string;
          shippingGross: string;
          platformServiceGross: string;
          internationalServiceGross: string;
          overseasReturnOperationGross: string;
          returnShippingGross: string;
          marketplaceFeesGross: string;
          taxesGross: string;
          netProfit: string;
        } | null;
      };
      const b = body.profitBreakdown;
      if (b === null) throw new Error('profitBreakdown unexpectedly null');
      expect(b.saleGross).toBe('240.00');
      expect(b.costGross).toBe('60.00');
      // A digital parcel ships nothing and pays no PSF; the micro/return rows are
      // absent too, so every absent row is exactly "0.00".
      expect(b.shippingGross).toBe('0.00');
      expect(b.platformServiceGross).toBe('0.00');
      expect(b.internationalServiceGross).toBe('0.00');
      expect(b.overseasReturnOperationGross).toBe('0.00');
      expect(b.returnShippingGross).toBe('0.00');
      // The four display groups close to the sale to the kurus (decision 6).
      const closed = new Decimal(b.costGross)
        .add(b.marketplaceFeesGross)
        .add(b.taxesGross)
        .add(b.netProfit);
      expect(closed.toFixed(2)).toBe(b.saleGross);
    });

    it('computes the breakdown in the request when no statement is stored yet', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const orderId = await seedCalculableTrendyolOrder(org.id, store.id);

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${orderId}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { profitBreakdown: unknown };

      // The detail must match a fresh read-only computation of the same parcel; its
      // list price and discount come from the SALE line (the order line's 240 / 0).
      const computed = await computeParcelProfit(prisma, { organizationId: org.id, orderId });
      const expected = buildStatementBreakdown({
        totals: statementTotalsFromStatement(computed.bestKnown),
        selectedLines: computed.bestKnown.selectedLines,
      });
      expect(body.profitBreakdown).toEqual(expected);
      expect(expected?.listGross).toBe('240.00');
      expect(expected?.sellerDiscountGross).toBe('0.00');

      // The request wrote nothing: no statement or line rows exist afterwards.
      expect(await prisma.orderProfitStatement.count({ where: { orderId } })).toBe(0);
      expect(await prisma.profitLine.count({ where: { orderId } })).toBe(0);
    });

    it('keeps the list sale on the detail while the statement is not stored yet', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const orderId = await seedCalculableTrendyolOrder(org.id, store.id);

      // The order carries no stored best-known statement, so both the list row and the
      // detail top-level sale must read the order's own recorded sale. Give that column a
      // value distinct from the 240 the engine computes from the single line, so the
      // parity check also proves the detail no longer surfaces the computed statement's
      // sale -- exactly the divergence an accepted return produces. The order moves to a
      // completed business day so the list shows it; its cost and variant link date from
      // COST_FIXTURE_EPOCH and the variant is digital, so the breakdown does not change.
      await prisma.order.update({
        where: { id: orderId },
        data: { saleGross: '180.00', orderDate: completedBusinessDayInstant() },
      });

      const listRes = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        data: { id: string; saleGross: string | null }[];
      };
      const listRow = listBody.data.find((o) => o.id === orderId);
      expect(listRow?.saleGross).toBe('180');

      const detailRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${orderId}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as {
        saleGross: string | null;
        profitBreakdown: { saleGross: string } | null;
      };

      // Top-level sale matches the list row (the order's own sale), not the computed
      // statement's sale.
      expect(detailBody.saleGross).toBe(listRow?.saleGross);
      expect(detailBody.saleGross).toBe('180');
      // The breakdown is still computed in the request and keeps the engine's own sale
      // (240 from the single line), so only the top-level sale took the list value.
      expect(detailBody.profitBreakdown).not.toBeNull();
      expect(detailBody.profitBreakdown?.saleGross).toBe('240.00');

      // The request wrote nothing: no statement rows exist afterwards.
      expect(await prisma.orderProfitStatement.count({ where: { orderId } })).toBe(0);
    });

    it('returns no breakdown and null item commission figures for a platform the engine cannot compute', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      // Hepsiburada has no profit computer yet, so a request with no stored statement
      // returns a null breakdown instead of raising a 500.
      const store = await createStore(org.id, { platform: 'HEPSIBURADA' });
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
      });
      // With no line context the profit part is empty: the item's commission rates and
      // amounts are all null, never a fabricated 0.00.
      const item = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'BC-HB-1',
          platformLineId: 7901n,
          quantity: 1,
        },
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        profitBreakdown: unknown;
        items: {
          id: string;
          commissionGross: string | null;
          commissionRate: string | null;
          commissionVatRate: string | null;
          refundedCommissionGross: string | null;
        }[];
      };
      expect(body.profitBreakdown).toBeNull();
      const hbItem = body.items.find((i) => i.id === item.id);
      expect(hbItem).toBeDefined();
      expect(hbItem?.commissionRate).toBeNull();
      expect(hbItem?.commissionVatRate).toBeNull();
      expect(hbItem?.commissionGross).toBeNull();
      expect(hbItem?.refundedCommissionGross).toBeNull();
    });

    it('returns item cost and commission from the profit lines', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await prisma.order.update({
        where: { id: order.id },
        data: { saleGross: '240.00', saleVat: '40.00' },
      });

      // Item 1 has a cost line and two commission lines (an estimate carrying the rate,
      // and a marketplace-record actual carrying the settled amount). Item 2 is named
      // by a MISSING_COST issue, so its unit cost reads null.
      const item1 = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'BC-ITEM-1',
          platformLineId: 7001n,
          quantity: 2,
        },
      });
      const item2 = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'BC-ITEM-2',
          platformLineId: 7002n,
          quantity: 1,
        },
      });

      await createProfitLine(order.id, org.id, store.id, {
        orderItemId: item1.id,
        type: 'COST_COGS',
        certainty: 'ESTIMATE',
        source: 'SELLER_INPUT',
        amountGross: '100.00',
        amountVat: '16.67',
        vatRatePct: '20',
      });
      await createProfitLine(order.id, org.id, store.id, {
        orderItemId: item1.id,
        type: 'COMMISSION',
        certainty: 'ESTIMATE',
        source: 'RULE',
        amountGross: '20.00',
        amountVat: '3.33',
        vatRatePct: '20',
        inputs: { ratePct: '19' },
      });
      await createProfitLine(order.id, org.id, store.id, {
        orderItemId: item1.id,
        type: 'COMMISSION',
        certainty: 'ACTUAL',
        source: 'MARKETPLACE_RECORD',
        amountGross: '24.00',
        amountVat: '4.00',
        vatRatePct: '20',
        externalRecordId: 'settle-1',
        externalRecordType: 'Sale',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'NOT_COMPUTABLE',
        saleGross: '240.00',
        netProfit: null,
        issues: [{ code: 'MISSING_COST', orderItemId: item2.id, detail: null }],
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        items: {
          id: string;
          unitCostSnapshotGross: string | null;
          unitCostSnapshotVatRate: string | null;
          commissionGross: string;
          commissionRate: string | null;
          commissionVatRate: string | null;
          estimatedCommissionGross: string | null;
          settledCommissionGross: string | null;
        }[];
      };
      const byId = new Map(body.items.map((i) => [i.id, i]));
      const i1 = byId.get(item1.id);
      const i2 = byId.get(item2.id);
      // Unit cost: the cost line's gross divided by the quantity (100 / 2).
      expect(i1?.unitCostSnapshotGross).toBe('50.00');
      expect(i1?.unitCostSnapshotVatRate).toBe('20');
      // Amount from the best-known (actual) line; rate from the estimate's inputs.ratePct
      // and the commission VAT rate from that same estimate line.
      expect(i1?.commissionGross).toBe('24.00');
      expect(i1?.commissionRate).toBe('19');
      expect(i1?.commissionVatRate).toBe('20');
      expect(i1?.estimatedCommissionGross).toBe('20.00');
      expect(i1?.settledCommissionGross).toBe('24.00');
      // MISSING_COST names item 2 → its unit cost is null.
      expect(i2?.unitCostSnapshotGross).toBeNull();
    });

    it('opens the detail without profit when the in-request computation fails', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // A bare Trendyol order with no stored statement whose seller discount exceeds its
      // list price: the computed sale goes negative, so the snapshot check rejects the
      // parcel and the in-request computation throws. (A missing fee definition no longer
      // throws -- it is a REFERENCE_DATA_MISSING issue -- so it cannot drive this path.)
      // The detail must still open with an empty profit section.
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
        saleGross: '240.00',
      });
      const item = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'BC-NOFEES-1',
          platformLineId: 7301n,
          quantity: 1,
          lineListGross: '100.00',
          lineSellerDiscountGross: '600.00',
        },
      });

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await app.request(
          `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
          { headers: { Authorization: bearer(user.accessToken) } },
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          items: {
            id: string;
            commissionGross: string | null;
            refundedCommissionGross: string | null;
          }[];
          profitBreakdown: unknown;
          estimatedNetProfit: string | null;
        };
        // Items still render; the profit section is empty.
        expect(body.items).toHaveLength(1);
        expect(body.items[0]?.id).toBe(item.id);
        expect(body.profitBreakdown).toBeNull();
        expect(body.estimatedNetProfit).toBeNull();
        // An empty profit part leaves the item's commission amounts null, never 0.00.
        expect(body.items[0]?.commissionGross).toBeNull();
        expect(body.items[0]?.refundedCommissionGross).toBeNull();

        // The deliberate fallback logged exactly one [profit-read] error carrying the
        // order id (owner decision 2026-11-04).
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
          '[profit-read] in-request profit computation failed',
          expect.objectContaining({ surface: 'order-detail', orderId: order.id }),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('opens the detail without profit when a stored profit line is corrupt', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // An order with a stored best-known statement and a profit line whose `inputs` is a
      // nested object -- a shape the reader rejects. Rebuilding the stored rows throws, so
      // the detail must still open with an empty profit section (owner decision 2026-11-04).
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
        saleGross: '240.00',
      });
      const item = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'BC-CORRUPT-1',
          platformLineId: 7501n,
          quantity: 1,
        },
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'ESTIMATED',
        saleGross: '240.00',
        netProfit: '60.00',
      });
      await createProfitLine(order.id, org.id, store.id, {
        orderItemId: item.id,
        type: 'COST_COGS',
        certainty: 'ESTIMATE',
        source: 'SELLER_INPUT',
        amountGross: '30.00',
        amountVat: '5.00',
        vatRatePct: '20',
        // A nested object is not a flat string/boolean/null input -- the reader throws.
        inputs: { nested: { reason: 'corrupt' } },
      });

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await app.request(
          `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
          { headers: { Authorization: bearer(user.accessToken) } },
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as {
          items: {
            id: string;
            commissionGross: string | null;
            refundedCommissionGross: string | null;
          }[];
          profitBreakdown: unknown;
          estimatedNetProfit: string | null;
        };
        // Items still render; the profit section is empty.
        expect(body.items).toHaveLength(1);
        expect(body.items[0]?.id).toBe(item.id);
        expect(body.profitBreakdown).toBeNull();
        expect(body.estimatedNetProfit).toBeNull();
        // An empty profit part leaves the item's commission amounts null, never 0.00.
        expect(body.items[0]?.commissionGross).toBeNull();
        expect(body.items[0]?.refundedCommissionGross).toBeNull();

        // The deliberate fallback logged exactly one [profit-read] error carrying the
        // order id (owner decision 2026-11-04).
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
          '[profit-read] in-request profit computation failed',
          expect.objectContaining({ surface: 'order-detail', orderId: order.id }),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    it('opens the detail of a cancelled order with zero sale', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // Cancelled, no statement: the sale is 0 even though the order column holds 240
      // (rule B5). There is no fee reference data, but the in-request computation no
      // longer fails on that: each missing definition is a REFERENCE_DATA_MISSING issue and
      // the cancelled order still computes, so nothing is logged. (The failure path, where
      // the page opens with an empty profit section, is pinned above by "opens the detail
      // without profit when the in-request computation fails": an invalid seller discount.)
      const cancelled = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
        saleGross: '240.00',
      });
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await app.request(
          `/v1/organizations/${org.id}/stores/${store.id}/orders/${cancelled.id}`,
          { headers: { Authorization: bearer(user.accessToken) } },
        );
        expect(res.status).toBe(200);
        const body = (await res.json()) as { saleGross: string | null };
        expect(body.saleGross).toBe('0');
        expect(errorSpy).not.toHaveBeenCalled();
      } finally {
        errorSpy.mockRestore();
      }

      // Cancelled but with a best-known statement: the sale follows the statement.
      const settled = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
        saleGross: '240.00',
      });
      await createProfitStatement(settled.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '180.00',
        netProfit: '40.00',
      });
      const settledRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${settled.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(settledRes.status).toBe(200);
      const settledBody = (await settledRes.json()) as { saleGross: string | null };
      expect(settledBody.saleGross).toBe('180');
    });

    it('returns no breakdown for an excluded order even when cost lines exist', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
        saleGross: '240.00',
      });
      await prisma.order.update({
        where: { id: order.id },
        data: { profitExcludedAt: new Date(), profitExclusionReason: 'COST_DEADLINE_MISSED' },
      });
      const item = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'BC-EXCLUDED-1',
          platformLineId: 7401n,
          quantity: 2,
        },
      });
      // A cost line survives the exclusion, so the item's unit cost is still shown.
      await createProfitLine(order.id, org.id, store.id, {
        orderItemId: item.id,
        type: 'COST_COGS',
        certainty: 'ESTIMATE',
        source: 'SELLER_INPUT',
        amountGross: '100.00',
        amountVat: '16.67',
        vatRatePct: '20',
      });
      // An excluded best-known statement carries no net profit -- the breakdown is null.
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'EXCLUDED',
        saleGross: '240.00',
        netProfit: null,
        saleMarginPct: null,
        costMarkupPct: null,
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        profitBreakdown: unknown;
        items: { id: string; unitCostSnapshotGross: string | null }[];
      };
      // Excluded -- no breakdown, even though cost lines exist.
      expect(body.profitBreakdown).toBeNull();
      const excludedItem = body.items.find((i) => i.id === item.id);
      // Unit cost still reads from the line (100 / 2).
      expect(excludedItem?.unitCostSnapshotGross).toBe('50.00');
    });

    it('shows the settled profit once the best-known statement started reconciling', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
        saleGross: '240.00',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'ESTIMATE',
        status: 'ESTIMATED',
        saleGross: '240.00',
        netProfit: '60.00',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'PARTIALLY_SETTLED',
        saleGross: '240.00',
        netProfit: '55.00',
        reconciliationStatus: 'PARTIALLY_SETTLED',
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        estimatedNetProfit: string | null;
        settledNetProfit: string | null;
        reconciliationStatus: string;
      };
      // Estimate stays the estimate's net; the settled net surfaces because
      // reconciliation has started (decision 1).
      expect(body.estimatedNetProfit).toBe('60');
      expect(body.settledNetProfit).toBe('55');
      expect(body.reconciliationStatus).toBe('PARTIALLY_SETTLED');
    });

    it('returns the same sale on the detail as on the list', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // The order column holds 240, but a return shrank the best-known statement's sale
      // to 180 -- the list row and the detail must agree on the latter.
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
        saleGross: '240.00',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '180.00',
        netProfit: '40.00',
      });

      const listRes = await app.request(`/v1/organizations/${org.id}/stores/${store.id}/orders`, {
        headers: { Authorization: bearer(user.accessToken) },
      });
      expect(listRes.status).toBe(200);
      const listBody = (await listRes.json()) as {
        data: { id: string; saleGross: string | null }[];
      };
      const listRow = listBody.data.find((o) => o.id === order.id);

      const detailRes = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(detailRes.status).toBe(200);
      const detailBody = (await detailRes.json()) as { saleGross: string | null };

      expect(detailBody.saleGross).toBe('180');
      expect(detailBody.saleGross).toBe(listRow?.saleGross);
    });

    it('returns the item commission refund from the profit lines', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
        saleGross: '280.00',
      });

      // Both items carry a 28.00 commission line; only the returned item has a
      // COMMISSION_REFUND line, so only it reports a refunded commission.
      const returnedItem = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'BC-REFUND-1',
          platformLineId: 7501n,
          quantity: 1,
        },
      });
      const keptItem = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'BC-REFUND-2',
          platformLineId: 7502n,
          quantity: 1,
        },
      });
      for (const item of [returnedItem, keptItem]) {
        await createProfitLine(order.id, org.id, store.id, {
          orderItemId: item.id,
          type: 'COMMISSION',
          certainty: 'ESTIMATE',
          source: 'RULE',
          amountGross: '28.00',
          amountVat: '4.67',
          vatRatePct: '20',
          inputs: { ratePct: '20' },
        });
      }
      await createProfitLine(order.id, org.id, store.id, {
        orderItemId: returnedItem.id,
        type: 'COMMISSION_REFUND',
        certainty: 'ESTIMATE',
        source: 'RULE',
        amountGross: '28.00',
        amountVat: '4.67',
        vatRatePct: '20',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '140.00',
        netProfit: '30.00',
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body: { items: { id: string; refundedCommissionGross: string }[] } = await res.json();
      const byId = new Map(body.items.map((i) => [i.id, i]));
      expect(byId.get(returnedItem.id)?.refundedCommissionGross).toBe('28.00');
      expect(byId.get(keptItem.id)?.refundedCommissionGross).toBe('0.00');
    });

    it('does not fall back to the legacy commission on a cancelled order with a statement', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
        saleGross: '140.00',
      });

      // The cancelled statement has no commission line, so the item's commission is zero
      // and its rate null.
      const item = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'BC-CANCEL-1',
          platformLineId: 7601n,
          quantity: 1,
        },
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'ESTIMATE',
        status: 'CANCELLED',
        saleGross: '0',
        netProfit: '0',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'CANCELLED',
        saleGross: '0',
        netProfit: '0',
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body: {
        items: { id: string; commissionGross: string; commissionRate: string | null }[];
      } = await res.json();
      const cancelledItem = body.items.find((i) => i.id === item.id);
      expect(cancelledItem?.commissionGross).toBe('0.00');
      // No estimate commission line supplies a rate, so it is null.
      expect(cancelledItem?.commissionRate).toBeNull();
    });

    it('returns a null commission for an item whose commission rate cannot be resolved', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const orderId = await seedCalculableTrendyolOrder(org.id, store.id);

      // Drop the order line's rate: the seeded product has no category and its variant no
      // synced rate, so the engine resolves no commission rate and raises a blocking
      // MISSING_COMMISSION_RATE issue for the item instead of a commission line.
      await prisma.orderItem.updateMany({
        where: { orderId, organizationId: org.id },
        data: { orderCommissionRatePct: null },
      });

      type ItemWire = {
        id: string;
        commissionGross: string | null;
        commissionRate: string | null;
        refundedCommissionGross: string | null;
      };
      const readDetail = async (): Promise<{
        items: ItemWire[];
        profitIssues: { code: string; orderItemId: string | null }[];
        profitBlockers: { code: string; detail: string | null }[];
      }> => {
        const res = await app.request(
          `/v1/organizations/${org.id}/stores/${store.id}/orders/${orderId}`,
          { headers: { Authorization: bearer(user.accessToken) } },
        );
        expect(res.status).toBe(200);
        return res.json();
      };

      // In-request computation (no statement stored yet), then the stored path after the
      // writer runs: both read the commission as unknown, never a fabricated 0.00.
      const computed = await readDetail();
      await prisma.$transaction(
        (tx) => recomputeParcelProfit(tx, { organizationId: org.id, orderId }),
        { maxWait: 15000, timeout: 30000 },
      );
      const stored = await readDetail();

      for (const body of [computed, stored]) {
        expect(body.items).toHaveLength(1);
        const item = body.items[0];
        expect(body.profitIssues).toContainEqual(
          expect.objectContaining({ code: 'MISSING_COMMISSION_RATE', orderItemId: item?.id }),
        );
        // Both paths (in-request computed and stored) report the blocking cause.
        expect(body.profitBlockers).toContainEqual(
          expect.objectContaining({ code: 'MISSING_COMMISSION_RATE' }),
        );
        expect(item?.commissionGross).toBeNull();
        expect(item?.commissionRate).toBeNull();
        // Not returned: nothing to give back, so the refund is a known zero.
        expect(item?.refundedCommissionGross).toBe('0.00');
      }
    });

    it('lists the profit issues of the best-known statement', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const carrierIssue = {
        code: 'CARRIER_NOT_RECOGNIZED',
        orderItemId: null,
        detail: 'Alternative Delivery',
      };

      // Warned: the stored issue is returned as it is.
      const warned = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await createProfitStatement(warned.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '140.00',
        netProfit: '30.00',
        issues: [carrierIssue],
      });
      // Plain: no stored issue.
      const plain = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await createProfitStatement(plain.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '140.00',
        netProfit: '30.00',
      });
      // Invoiced: the same issue, but a cargo-invoice actual shipping line is selected,
      // so the warning no longer applies and is hidden.
      const invoiced = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await createProfitLine(invoiced.id, org.id, store.id, {
        orderItemId: null,
        type: 'SHIPPING',
        level: 'PARCEL',
        certainty: 'ACTUAL',
        source: 'CARGO_INVOICE',
        amountGross: '42.00',
        amountVat: '7.00',
        vatRatePct: '20',
      });
      await createProfitStatement(invoiced.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '140.00',
        netProfit: '30.00',
        issues: [carrierIssue],
      });

      const issuesOf = async (orderId: string): Promise<unknown> => {
        const res = await app.request(
          `/v1/organizations/${org.id}/stores/${store.id}/orders/${orderId}`,
          { headers: { Authorization: bearer(user.accessToken) } },
        );
        expect(res.status).toBe(200);
        const body: { profitIssues: unknown } = await res.json();
        return body.profitIssues;
      };

      expect(await issuesOf(warned.id)).toEqual([carrierIssue]);
      expect(await issuesOf(plain.id)).toEqual([]);
      expect(await issuesOf(invoiced.id)).toEqual([]);
    });

    it('opens an order whose stored statement still carries a retired issue code, dropping it', async () => {
      // SELLER_CARGO_AGREEMENT_ESTIMATE was retired in engine version 13; a statement an
      // older engine wrote keeps it until the stale sweep rewrites it. The detail still opens
      // with its profit, and only the retired code is left out.
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const ambiguousIssue = {
        code: 'AMBIGUOUS_RECORD_MATCH',
        orderItemId: null,
        detail: 'rec-1',
      };
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        saleGross: '140.00',
        netProfit: '30.00',
        issues: [
          { code: 'SELLER_CARGO_AGREEMENT_ESTIMATE', orderItemId: null, detail: null },
          ambiguousIssue,
        ],
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );

      expect(res.status).toBe(200);
      const body: { profitIssues: unknown; profitBreakdown: unknown } = await res.json();
      expect(body.profitIssues).toEqual([ambiguousIssue]);
      expect(body.profitBreakdown).not.toBeNull();
    });

    it('returns the blocking causes of a not-computable best-known statement as profitBlockers', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const carrierIssue = {
        code: 'CARRIER_NOT_RECOGNIZED',
        orderItemId: null,
        detail: 'Alternative Delivery',
      };
      const ambiguousIssue = {
        code: 'AMBIGUOUS_RECORD_MATCH',
        orderItemId: null,
        detail: 'rec-1',
      };

      // Blocked: an order with a cost whose carrier name is not recognized; a warning
      // stored beside the carrier does not block.
      const blocked = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await prisma.order.update({
        where: { id: blocked.id },
        data: { cargoProviderName: 'Alternative Delivery' },
      });
      await createProfitStatement(blocked.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'NOT_COMPUTABLE',
        saleGross: '240.00',
        netProfit: null,
        issues: [carrierIssue, ambiguousIssue],
      });
      // Computed: an estimated statement has no blockers.
      const computed = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await createProfitStatement(computed.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'ESTIMATED',
        saleGross: '240.00',
        netProfit: '60.00',
      });

      const detailOf = async (
        orderId: string,
      ): Promise<{ profitBlockers: unknown; profitIssues: unknown }> => {
        const res = await app.request(
          `/v1/organizations/${org.id}/stores/${store.id}/orders/${orderId}`,
          { headers: { Authorization: bearer(user.accessToken) } },
        );
        expect(res.status).toBe(200);
        return res.json();
      };

      const blockedBody = await detailOf(blocked.id);
      expect(blockedBody.profitBlockers).toEqual([
        { code: 'CARRIER_NOT_RECOGNIZED', detail: 'Alternative Delivery' },
      ]);
      // profitIssues is unchanged: every stored issue that still applies, warnings included.
      expect(blockedBody.profitIssues).toEqual([carrierIssue, ambiguousIssue]);

      expect((await detailOf(computed.id)).profitBlockers).toEqual([]);
    });

    it('returns no profitBlockers when the stored profit cannot be read', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      // A not-computable best-known statement whose profit line the reader rejects: the
      // detail opens with an empty profit section, and no blocker is shown either.
      const order = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      const item = await prisma.orderItem.create({
        data: {
          orderId: order.id,
          organizationId: org.id,
          productVariantId: null,
          barcode: 'BC-CORRUPT-2',
          platformLineId: 7502n,
          quantity: 1,
        },
      });
      await createProfitStatement(order.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'NOT_COMPUTABLE',
        saleGross: '240.00',
        netProfit: null,
        issues: [
          { code: 'SHIPPING_ESTIMATE_UNAVAILABLE', orderItemId: null, detail: 'UNKNOWN_DESI' },
        ],
      });
      await createProfitLine(order.id, org.id, store.id, {
        orderItemId: item.id,
        type: 'COST_COGS',
        certainty: 'ESTIMATE',
        source: 'SELLER_INPUT',
        amountGross: '30.00',
        amountVat: '5.00',
        vatRatePct: '20',
        // A nested object is not a flat string/boolean/null input -- the reader throws.
        inputs: { nested: { reason: 'corrupt' } },
      });

      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const res = await app.request(
          `/v1/organizations/${org.id}/stores/${store.id}/orders/${order.id}`,
          { headers: { Authorization: bearer(user.accessToken) } },
        );
        expect(res.status).toBe(200);
        const body: { profitBlockers: unknown; profitBreakdown: unknown } = await res.json();
        expect(body.profitBreakdown).toBeNull();
        expect(body.profitBlockers).toEqual([]);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
          '[profit-read] in-request profit computation failed',
          expect.objectContaining({ surface: 'order-detail', orderId: order.id }),
        );
      } finally {
        errorSpy.mockRestore();
      }
    });

    describe('cost components of the items', () => {
      // A completed business day, so a later write (a rename, a conversion) leaves the
      // order's cost as it was at the end of that day.
      const orderDate = completedBusinessDayInstant();

      interface SharedCostSpec {
        readonly name: string;
        readonly type: 'COGS' | 'OTHER';
        readonly chargeBasis?: 'PER_UNIT' | 'PER_ORDER';
        readonly amountGross: string;
      }

      const PURCHASE: SharedCostSpec = {
        name: 'Sopalı bayrak 20x30 Alpaka',
        type: 'COGS',
        amountGross: '4.50',
      };
      const CARD: SharedCostSpec = { name: 'Hediye kartı', type: 'OTHER', amountGross: '1.00' };
      const KEYCHAIN: SharedCostSpec = {
        name: 'Hediye anahtarlık',
        type: 'OTHER',
        amountGross: '0.00',
      };
      const BAG: SharedCostSpec = {
        name: 'Kargo poşeti ve zarf',
        type: 'OTHER',
        chargeBasis: 'PER_ORDER',
        amountGross: '4.00',
      };

      interface SeededCost {
        readonly profileId: string;
        readonly versionId: string;
      }

      interface FlagOrder {
        readonly orderId: string;
        /** Two units of the ten-pack flag, one of them returned. */
        readonly flagItemId: string;
        /** One unit of the desk flag, priced by a quick amount. */
        readonly deskFlagItemId: string;
        readonly deskFlagVariantId: string;
        readonly purchase: SeededCost;
        readonly card: SeededCost;
        readonly keychain: SeededCost;
        readonly bag: SeededCost;
        /** Null when the desk flag is seeded without a purchase cost. */
        readonly quickAmount: SeededCost | null;
      }

      async function versionIdOf(orgId: string, profileId: string): Promise<string> {
        const version = await prisma.costProfileVersion.findFirstOrThrow({
          where: { organizationId: orgId, profileId, version: 1 },
          select: { id: true },
        });
        return version.id;
      }

      async function seedSharedCost(
        orgId: string,
        storeId: string,
        spec: SharedCostSpec,
      ): Promise<SeededCost> {
        const profile = await createCostProfile(orgId, { storeId, ...spec });
        return { profileId: profile.id, versionId: await versionIdOf(orgId, profile.id) };
      }

      // A digital variant: nothing ships, so only the cost decides whether the order is
      // computable.
      async function seedDigitalVariant(orgId: string, storeId: string): Promise<string> {
        const product = await createProduct(orgId, storeId);
        const variant = await createProductVariant(orgId, storeId, product.id);
        await prisma.productVariant.update({
          where: { id: variant.id },
          data: { isDigital: true },
        });
        return variant.id;
      }

      async function linkCost(
        orgId: string,
        productVariantId: string,
        cost: SeededCost,
        quantity = 1,
      ): Promise<void> {
        await prisma.productVariantCostProfile.create({
          data: {
            organizationId: orgId,
            productVariantId,
            profileId: cost.profileId,
            quantity,
            attachedAt: COST_FIXTURE_EPOCH,
          },
        });
      }

      async function seedLine(params: {
        readonly orgId: string;
        readonly orderId: string;
        readonly variantId: string;
        readonly quantity: number;
        readonly saleGross: string;
      }): Promise<string> {
        const item = await prisma.orderItem.create({
          data: {
            orderId: params.orderId,
            organizationId: params.orgId,
            productVariantId: params.variantId,
            quantity: params.quantity,
            lineListGross: params.saleGross,
            lineSaleGross: params.saleGross,
            lineSellerDiscountGross: '0.00',
            saleVatRate: '20.00',
            orderCommissionRatePct: '19.00',
          },
        });
        return item.id;
      }

      /**
       * Two units of a flag whose purchase cost counts ten pieces, with a gift card and a
       * free keychain per unit, and one desk flag with a quick amount and the same card. A
       * bag is charged once for the order. One flag is returned, and the return takes back
       * only its purchase cost.
       */
      async function seedFlagOrder(
        orgId: string,
        storeId: string,
        options: { readonly deskFlagPurchaseCost: boolean } = { deskFlagPurchaseCost: true },
      ): Promise<FlagOrder> {
        await ensureFeeDefinitions();
        await purchaseCostRuleFrom(orderDate);
        await perOrderExpenseRuleFrom(orderDate);
        await returnRuleFrom(orderDate);

        const purchase = await seedSharedCost(orgId, storeId, PURCHASE);
        const card = await seedSharedCost(orgId, storeId, CARD);
        const keychain = await seedSharedCost(orgId, storeId, KEYCHAIN);
        const bag = await seedSharedCost(orgId, storeId, BAG);

        const flagVariantId = await seedDigitalVariant(orgId, storeId);
        await linkCost(orgId, flagVariantId, purchase, 10);
        await linkCost(orgId, flagVariantId, card);
        await linkCost(orgId, flagVariantId, keychain);
        await linkCost(orgId, flagVariantId, bag);

        const deskFlagVariantId = await seedDigitalVariant(orgId, storeId);
        await linkCost(orgId, deskFlagVariantId, card);
        await linkCost(orgId, deskFlagVariantId, bag);
        let quickAmount: SeededCost | null = null;
        if (options.deskFlagPurchaseCost) {
          const own = await createQuickCost(orgId, storeId, deskFlagVariantId, {
            amountGross: '30.00',
          });
          quickAmount = { profileId: own.id, versionId: await versionIdOf(orgId, own.id) };
        }

        const order = await createOrder(orgId, storeId, {
          orderDate,
          status: 'DELIVERED',
          saleGross: '360.00',
          saleVat: '60.00',
        });
        const flagItemId = await seedLine({
          orgId,
          orderId: order.id,
          variantId: flagVariantId,
          quantity: 2,
          saleGross: '240.00',
        });
        const deskFlagItemId = await seedLine({
          orgId,
          orderId: order.id,
          variantId: deskFlagVariantId,
          quantity: 1,
          saleGross: '120.00',
        });
        const claim = await createOrderClaim(orgId, storeId, order.id, { resolved: true });
        await createOrderClaimItem(claim.id, { orderItemId: flagItemId, status: 'Accepted' });

        return {
          orderId: order.id,
          flagItemId,
          deskFlagItemId,
          deskFlagVariantId,
          purchase,
          card,
          keychain,
          bag,
          quickAmount,
        };
      }

      async function storeProfit(orgId: string, orderId: string): Promise<void> {
        await prisma.$transaction(
          (tx) => recomputeParcelProfit(tx, { organizationId: orgId, orderId }),
          { maxWait: 15000, timeout: 30000 },
        );
      }

      /** The detail read against its wire schema, next to the raw body it came from. */
      async function readDetail(
        accessToken: string,
        orgId: string,
        storeId: string,
        orderId: string,
      ): Promise<{ readonly detail: OrderDetailResponse; readonly text: string }> {
        const res = await app.request(
          `/v1/organizations/${orgId}/stores/${storeId}/orders/${orderId}`,
          { headers: { Authorization: bearer(accessToken) } },
        );
        expect(res.status).toBe(200);
        const text = await res.text();
        return { detail: OrderDetailSchema.parse(JSON.parse(text)), text };
      }

      function componentsOf(detail: OrderDetailResponse, itemId: string): OrderItemCostComponents {
        const components = detail.items.find((item) => item.id === itemId)?.costComponents;
        if (components === undefined || components === null) {
          throw new Error(`No cost components for item ${itemId}`);
        }
        return components;
      }

      async function seedOwnerWithStore(): Promise<{
        readonly accessToken: string;
        readonly orgId: string;
        readonly storeId: string;
      }> {
        const user = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, user.id);
        const store = await createStore(org.id);
        return { accessToken: user.accessToken, orgId: org.id, storeId: store.id };
      }

      it('the order detail lists the cost components of each item', async () => {
        const { accessToken, orgId, storeId } = await seedOwnerWithStore();
        const order = await seedFlagOrder(orgId, storeId);
        await storeProfit(orgId, order.orderId);

        const { detail, text } = await readDetail(accessToken, orgId, storeId, order.orderId);

        const flag = componentsOf(detail, order.flagItemId);
        expect(flag.purchase).toEqual([
          {
            name: PURCHASE.name,
            versionId: order.purchase.versionId,
            quickAmount: false,
            unitAmountGross: '4.50',
            linkQuantity: 10,
            vatRatePct: '20',
            totalGross: '90.00',
            returnedGross: '45.00',
          },
        ]);
        // The order inside the group follows the random profile ids.
        expect(flag.perUnitExtras).toHaveLength(2);
        expect(flag.perUnitExtras).toEqual(
          expect.arrayContaining([
            {
              name: CARD.name,
              versionId: order.card.versionId,
              quickAmount: false,
              unitAmountGross: '1.00',
              linkQuantity: 1,
              vatRatePct: '20',
              totalGross: '2.00',
              returnedGross: '0.00',
            },
            {
              name: KEYCHAIN.name,
              versionId: order.keychain.versionId,
              quickAmount: false,
              unitAmountGross: '0.00',
              linkQuantity: 1,
              vatRatePct: '20',
              totalGross: '0.00',
              returnedGross: '0.00',
            },
          ]),
        );
        const bagShare = {
          name: BAG.name,
          versionId: order.bag.versionId,
          orderAmountGross: '4.00',
          vatRatePct: '20',
          shareGross: '2.00',
          sharedByItemCount: 2,
        };
        expect(flag.perOrderExpenses).toEqual([bagShare]);
        expect(flag.returned).toEqual({ gross: '45.00', purchaseCostOnly: true, quantity: 1 });

        const deskFlag = componentsOf(detail, order.deskFlagItemId);
        expect(deskFlag.purchase).toEqual([
          {
            name: null,
            versionId: order.quickAmount?.versionId,
            quickAmount: true,
            unitAmountGross: '30.00',
            linkQuantity: 1,
            vatRatePct: '20',
            totalGross: '30.00',
            returnedGross: '0.00',
          },
        ]);
        expect(
          deskFlag.perUnitExtras.map(({ name, totalGross }) => ({ name, totalGross })),
        ).toEqual([{ name: CARD.name, totalGross: '1.00' }]);
        expect(deskFlag.perOrderExpenses).toEqual([bagShare]);
        expect(deskFlag.returned).toBeNull();

        // The schema drops unknown keys, so the raw body proves that no profile id is sent.
        for (const { profileId } of [order.purchase, order.card, order.keychain, order.bag]) {
          expect(text).not.toContain(profileId);
        }
      });

      it('the item totals add up to profitBreakdown.costGross', async () => {
        const { accessToken, orgId, storeId } = await seedOwnerWithStore();
        const order = await seedFlagOrder(orgId, storeId);
        await storeProfit(orgId, order.orderId);

        const { detail } = await readDetail(accessToken, orgId, storeId, order.orderId);

        expect(componentsOf(detail, order.flagItemId).totalGross).toBe('49.00');
        expect(componentsOf(detail, order.deskFlagItemId).totalGross).toBe('33.00');
        expect(detail.profitBreakdown?.costGross).toBe('82.00');
      });

      it('an order without a stored statement returns the same components', async () => {
        const { accessToken, orgId, storeId } = await seedOwnerWithStore();
        const order = await seedFlagOrder(orgId, storeId);

        const computed = await readDetail(accessToken, orgId, storeId, order.orderId);
        expect(await prisma.profitLine.count({ where: { orderId: order.orderId } })).toBe(0);
        await storeProfit(orgId, order.orderId);
        const stored = await readDetail(accessToken, orgId, storeId, order.orderId);

        for (const itemId of [order.flagItemId, order.deskFlagItemId]) {
          expect(componentsOf(computed.detail, itemId)).toEqual(
            componentsOf(stored.detail, itemId),
          );
        }
        expect(componentsOf(computed.detail, order.flagItemId).totalGross).toBe('49.00');
      });

      it('a renamed profile keeps the name the order was priced with', async () => {
        const { accessToken, orgId, storeId } = await seedOwnerWithStore();
        const order = await seedFlagOrder(orgId, storeId);
        await storeProfit(orgId, order.orderId);

        const rename = await app.request(
          `/v1/organizations/${orgId}/cost-profiles/${order.purchase.profileId}`,
          {
            method: 'PATCH',
            headers: { Authorization: bearer(accessToken), 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: 'Renamed flag' }),
          },
        );
        expect(rename.status).toBe(200);

        const nameOnOrder = async (): Promise<string | null | undefined> => {
          const { detail } = await readDetail(accessToken, orgId, storeId, order.orderId);
          return componentsOf(detail, order.flagItemId).purchase[0]?.name;
        };
        expect(await nameOnOrder()).toBe(PURCHASE.name);
        // A later recompute prices the order with the version of its own day again.
        await storeProfit(orgId, order.orderId);
        expect(await nameOnOrder()).toBe(PURCHASE.name);
      });

      it('a quick amount turned into a profile stays a quick amount on its earlier order', async () => {
        const { accessToken, orgId, storeId } = await seedOwnerWithStore();
        const order = await seedFlagOrder(orgId, storeId);
        await storeProfit(orgId, order.orderId);

        const convert = await app.request(`/v1/organizations/${orgId}/quick-costs/convert`, {
          method: 'POST',
          headers: { Authorization: bearer(accessToken), 'Content-Type': 'application/json' },
          body: JSON.stringify({ variantId: order.deskFlagVariantId, name: 'Desk flag' }),
        });
        expect(convert.status).toBe(200);
        await storeProfit(orgId, order.orderId);

        const { detail } = await readDetail(accessToken, orgId, storeId, order.orderId);
        expect(componentsOf(detail, order.deskFlagItemId).purchase).toEqual([
          expect.objectContaining({
            versionId: order.quickAmount?.versionId,
            quickAmount: true,
            name: null,
            totalGross: '30.00',
          }),
        ]);
      });

      it('a corrupt cost input leaves the profit figures and nulls only the field', async () => {
        const { accessToken, orgId, storeId } = await seedOwnerWithStore();
        const order = await seedFlagOrder(orgId, storeId);
        await storeProfit(orgId, order.orderId);
        const before = await readDetail(accessToken, orgId, storeId, order.orderId);

        // A version id that is no id: the database refuses the names query.
        await prisma.profitLine.updateMany({
          where: {
            organizationId: orgId,
            storeId,
            orderItemId: order.flagItemId,
            type: 'COST_COGS',
          },
          data: { inputs: { versionId: 'not-a-version-id' } },
        });

        const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
          const after = await readDetail(accessToken, orgId, storeId, order.orderId);
          expect(after.detail).toEqual({
            ...before.detail,
            items: before.detail.items.map((item) => ({ ...item, costComponents: null })),
          });
          expect(after.detail.profitBreakdown?.costGross).toBe('82.00');

          expect(errorSpy).toHaveBeenCalledTimes(1);
          expect(errorSpy).toHaveBeenCalledWith(
            '[profit-read] in-request profit computation failed',
            expect.objectContaining({
              surface: 'order-detail-cost-components',
              organizationId: orgId,
              orderId: order.orderId,
            }),
          );
        } finally {
          errorSpy.mockRestore();
        }
      });

      it('an item with a missing purchase cost lists its components and has no total', async () => {
        const { accessToken, orgId, storeId } = await seedOwnerWithStore();
        const order = await seedFlagOrder(orgId, storeId, { deskFlagPurchaseCost: false });
        await storeProfit(orgId, order.orderId);

        const { detail } = await readDetail(accessToken, orgId, storeId, order.orderId);

        const deskFlag = componentsOf(detail, order.deskFlagItemId);
        expect(deskFlag.purchase).toEqual([]);
        expect(deskFlag.perUnitExtras).toEqual([
          expect.objectContaining({ name: CARD.name, totalGross: '1.00' }),
        ]);
        expect(deskFlag.perOrderExpenses).toEqual([
          expect.objectContaining({ name: BAG.name, shareGross: '2.00' }),
        ]);
        expect(deskFlag.totalGross).toBeNull();
        expect(componentsOf(detail, order.flagItemId).totalGross).toBe('49.00');
      });

      it('an order whose profit part is empty has null costComponents', async () => {
        const user = await createAuthenticatedTestUser();
        const org = await createOrganization();
        await createMembership(org.id, user.id);
        // The engine cannot compute this platform yet, so there are no lines to list.
        const store = await createStore(org.id, { platform: 'HEPSIBURADA' });
        const order = await createOrder(org.id, store.id, { orderDate });
        await createOrderItem(order.id, org.id);

        const { detail } = await readDetail(user.accessToken, org.id, store.id, order.id);
        expect(detail.items.map((item) => item.costComponents)).toEqual([null]);
      });

      it('a viewer with store access gets the components', async () => {
        const viewer = await createAuthenticatedTestUser();
        const org = await createOrganization();
        const member = await createMembership(org.id, viewer.id, 'VIEWER');
        const store = await createStore(org.id);
        await createMemberStoreAccess(org.id, member.id, store.id);
        const order = await seedFlagOrder(org.id, store.id);
        await storeProfit(org.id, order.orderId);

        const { detail } = await readDetail(viewer.accessToken, org.id, store.id, order.orderId);
        expect(componentsOf(detail, order.flagItemId).purchase[0]?.name).toBe(PURCHASE.name);
        expect(componentsOf(detail, order.flagItemId).totalGross).toBe('49.00');
      });
    });
  });

  describe('GET /v1/organizations/:orgId/stores/:storeId/orders/summary', () => {
    it('aggregates revenue, net profit and loss rate honoring filters', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      await seedSimpleOrder(org.id, store.id);
      await seedSimpleOrder(org.id, store.id);
      await seedSimpleOrder(org.id, store.id, { netProfit: '-40.00', saleMarginPct: '-16.67' });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/summary`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.totalRevenueGross).toBe('720'); // 3 × 240
      expect(body.netProfitGross).toBe('80'); // 60 + 60 − 40
      expect(body.lossOrderRate).toMatchObject({ lossCount: 1, totalCount: 3 });
    });

    it('leaves cancelled orders out of the loss-rate denominator', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      await seedSimpleOrder(org.id, store.id);
      await seedSimpleOrder(org.id, store.id);
      await seedSimpleOrder(org.id, store.id, { netProfit: '-40.00', saleMarginPct: '-16.67' });

      // Cancelled with a zero net: not a sold order, so not in the denominator (rule B5).
      const cancelled = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
      });
      await createProfitStatement(cancelled.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'CANCELLED',
        saleGross: '0',
        netProfit: '0',
      });
      // Cancelled with a penalty (a loss): still not a sale, so it enters neither the
      // denominator nor the loss count -- the count stays a subset of the denominator.
      const penalized = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
      });
      await createProfitStatement(penalized.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'CANCELLED',
        saleGross: '0',
        netProfit: '-15.00',
      });
      // Excluded with no net profit: an order without a profit stays out of the rate.
      const excluded = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'DELIVERED',
      });
      await createProfitStatement(excluded.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'EXCLUDED',
        saleGross: '100.00',
        netProfit: null,
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/summary`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body: { lossOrderRate: { lossCount: number; totalCount: number } } = await res.json();
      expect(body.lossOrderRate).toMatchObject({ lossCount: 1, totalCount: 3 });
    });

    it('reports a zero loss rate when the only loss is a penalized cancellation', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      const penalized = await createOrder(org.id, store.id, {
        orderDate: completedBusinessDayInstant(),
        status: 'CANCELLED',
      });
      await createProfitStatement(penalized.id, org.id, store.id, {
        view: 'BEST_KNOWN',
        status: 'CANCELLED',
        saleGross: '0',
        netProfit: '-15.00',
      });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/summary`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body: { lossOrderRate: { lossCount: number; totalCount: number; pct: string } } =
        await res.json();
      expect(body.lossOrderRate).toEqual({ lossCount: 0, totalCount: 0, pct: '0' });
    });

    it('averages the best-known margins', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);

      for (const margin of ['10.00', '20.00', '30.00']) {
        const order = await createOrder(org.id, store.id, {
          orderDate: completedBusinessDayInstant(),
        });
        await createProfitStatement(order.id, org.id, store.id, {
          view: 'BEST_KNOWN',
          saleGross: '240.00',
          netProfit: '48.00',
          saleMarginPct: margin,
        });
      }

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/summary`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { avgMarginPct: string | null };
      expect(body.avgMarginPct).toBe('20'); // avg(10, 20, 30)
    });

    it('from=<day>&to=<day> counts both in-day orders and neither neighbour', async () => {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      const edges = businessDayEdges();

      await seedSimpleOrder(org.id, store.id, { orderDate: edges.earlyInDay });
      await seedSimpleOrder(org.id, store.id, { orderDate: edges.lateInDay });
      await seedSimpleOrder(org.id, store.id, { orderDate: edges.prevDayLate });
      await seedSimpleOrder(org.id, store.id, { orderDate: edges.nextDayEarly });

      const res = await app.request(
        `/v1/organizations/${org.id}/stores/${store.id}/orders/summary?from=${edges.day}&to=${edges.day}`,
        { headers: { Authorization: bearer(user.accessToken) } },
      );
      expect(res.status).toBe(200);
      const body: {
        totalRevenueGross: string;
        lossOrderRate: { lossCount: number; totalCount: number };
      } = await res.json();
      expect(body.totalRevenueGross).toBe('480'); // 2 x 240, the neighbours stay out
      expect(body.lossOrderRate).toMatchObject({ lossCount: 0, totalCount: 2 });
    });
  });

  // --- Completed business days: the list and the summary hide today's orders ---

  describe('completed business days', () => {
    const MINUTE_MS = 60 * 1000;

    interface StoreContext {
      accessToken: string;
      orgId: string;
      storeId: string;
    }

    interface OpenDayMatchBody {
      source: string;
      id: string;
      orderNumber: string;
      cancelled: boolean;
    }

    interface ListBody {
      data: { id: string }[];
      pagination: { total: number };
      counts: { calculated: number; excluded: number };
      // Optional so a missing field fails on the assertion, not on the read.
      openDay?: {
        businessDate: string;
        lastCompletedBusinessDate: string;
        finalizing: boolean;
        todayOrderCount: number;
        matches: OpenDayMatchBody[];
      };
    }

    interface SummaryBody {
      totalRevenueGross: string;
      netProfitGross: string;
      avgMarginPct: string | null;
      lossOrderRate: { lossCount: number; totalCount: number };
    }

    async function memberStore(): Promise<StoreContext> {
      const user = await createAuthenticatedTestUser();
      const org = await createOrganization();
      await createMembership(org.id, user.id);
      const store = await createStore(org.id);
      return { accessToken: user.accessToken, orgId: org.id, storeId: store.id };
    }

    function ordersUrl(ctx: StoreContext, path = ''): string {
      return `/v1/organizations/${ctx.orgId}/stores/${ctx.storeId}/orders${path}`;
    }

    async function getList(ctx: StoreContext, query = ''): Promise<ListBody> {
      const res = await app.request(ordersUrl(ctx, query), {
        headers: { Authorization: bearer(ctx.accessToken) },
      });
      expect(res.status).toBe(200);
      const body: ListBody = await res.json();
      return body;
    }

    // An order stamped out of the profit universe (the "excluded" tab), with no statement.
    async function seedExcludedOrder(orgId: string, storeId: string, orderDate: Date) {
      const order = await createOrder(orgId, storeId, { orderDate });
      await prisma.order.update({
        where: { id: order.id },
        data: { profitExcludedAt: new Date(), profitExclusionReason: 'COST_DEADLINE_MISSED' },
      });
      return order;
    }

    // A completed-day order the day-close pass has already made final.
    async function seedFinalOrder(ctx: StoreContext) {
      return createOrder(ctx.orgId, ctx.storeId, {
        orderDate: completedBusinessDayInstant(),
        sellerInputsFinalAt: new Date(),
      });
    }

    // One queued profit recompute for an order (the queue model has no factory).
    async function queueRecompute(
      ctx: StoreContext,
      orderId: string,
      reason: ProfitRecomputeReason,
    ): Promise<void> {
      await prisma.profitRecomputeRequest.create({
        data: { organizationId: ctx.orgId, storeId: ctx.storeId, orderId, reason },
      });
    }

    async function getOpenDay(ctx: StoreContext, query = ''): Promise<ListBody['openDay']> {
      const body = await getList(ctx, query);
      return body.openDay;
    }

    it('lists only completed-day orders', async () => {
      const ctx = await memberStore();
      const today = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
      });
      const yesterday = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: completedBusinessDayInstant(),
      });

      const body = await getList(ctx);
      const ids = body.data.map((o) => o.id);
      expect(ids).toEqual([yesterday.id]);
      expect(ids).not.toContain(today.id);
      expect(body.pagination.total).toBe(1);
    });

    it('tab counts ignore today', async () => {
      const ctx = await memberStore();
      await seedSimpleOrder(ctx.orgId, ctx.storeId, { orderDate: completedBusinessDayInstant() });
      await seedSimpleOrder(ctx.orgId, ctx.storeId, { orderDate: openBusinessDayInstant() });
      const excludedYesterday = await seedExcludedOrder(
        ctx.orgId,
        ctx.storeId,
        completedBusinessDayInstant(),
      );
      await seedExcludedOrder(ctx.orgId, ctx.storeId, openBusinessDayInstant());

      const body = await getList(ctx);
      expect(body.counts).toEqual({ calculated: 1, excluded: 1 });
      expect(body.pagination.total).toBe(2);

      const excludedBody = await getList(ctx, '?costStatus=excluded');
      expect(excludedBody.data.map((o) => o.id)).toEqual([excludedYesterday.id]);
      expect(excludedBody.counts).toEqual({ calculated: 1, excluded: 1 });
    });

    it('summary ignores today', async () => {
      const ctx = await memberStore();
      // Completed day: sale 240, net 60, margin 25.
      await seedSimpleOrder(ctx.orgId, ctx.storeId, { orderDate: completedBusinessDayInstant() });
      // Today: a loss with its own margin, so every aggregate would move if it leaked.
      await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        netProfit: '-10.00',
        saleMarginPct: '-4.17',
      });
      // Today, no statement: it would enter the revenue fallback aggregate.
      await createOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        saleGross: '55.00',
      });

      const res = await app.request(ordersUrl(ctx, '/summary'), {
        headers: { Authorization: bearer(ctx.accessToken) },
      });
      expect(res.status).toBe(200);
      const body: SummaryBody = await res.json();
      expect(body.totalRevenueGross).toBe('240');
      expect(body.netProfitGross).toBe('60');
      expect(body.avgMarginPct).toBe('25');
      expect(body.lossOrderRate).toMatchObject({ lossCount: 0, totalCount: 1 });
    });

    it('margin sorts ignore today', async () => {
      const ctx = await memberStore();
      // Segment 1 (has a best-known statement) and segment 2 (none) on a completed day.
      const withStatement = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: completedBusinessDayInstant(),
      });
      const statementless = await createOrder(ctx.orgId, ctx.storeId, {
        orderDate: completedBusinessDayInstant(),
      });
      // The same two segments today.
      await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        saleMarginPct: '90.00',
      });
      await createOrder(ctx.orgId, ctx.storeId, { orderDate: openBusinessDayInstant() });

      for (const sort of ['-marginPct', 'marginPct']) {
        const body = await getList(ctx, `?sort=${sort}`);
        expect(body.data.map((o) => o.id)).toEqual([withStatement.id, statementless.id]);
        expect(body.pagination.total).toBe(2);
      }
    });

    it('to = today still hides today', async () => {
      const ctx = await memberStore();
      const today = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
      });
      const yesterday = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: completedBusinessDayInstant(),
      });

      const body = await getList(ctx, `?to=${getBusinessDate()}`);
      const ids = body.data.map((o) => o.id);
      expect(ids).not.toContain(today.id);
      expect(ids).toContain(yesterday.id);
    });

    it('from = today returns nothing', async () => {
      const ctx = await memberStore();
      await seedSimpleOrder(ctx.orgId, ctx.storeId, { orderDate: openBusinessDayInstant() });
      await seedSimpleOrder(ctx.orgId, ctx.storeId, { orderDate: completedBusinessDayInstant() });

      const body = await getList(ctx, `?from=${getBusinessDate()}`);
      expect(body.data).toEqual([]);
      expect(body.pagination.total).toBe(0);
    });

    it('filters still compose', async () => {
      const ctx = await memberStore();
      await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        platformOrderNumber: 'OPEN-DAY-1001',
      });
      const yesterday = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: completedBusinessDayInstant(),
        platformOrderNumber: 'DONE-DAY-2002',
      });

      const todayBody = await getList(ctx, '?q=OPEN-DAY-1001');
      expect(todayBody.data).toEqual([]);
      expect(todayBody.pagination.total).toBe(0);

      // Positive control: the same search finds a completed-day order.
      const pastBody = await getList(ctx, '?q=DONE-DAY-2002');
      expect(pastBody.data.map((o) => o.id)).toEqual([yesterday.id]);
    });

    it('service clock: an order at 23:30 is hidden at 23:50 the same day and listed at 00:10 the next day', async () => {
      const org = await createOrganization();
      const store = await createStore(org.id);
      const edges = businessDayEdges();
      const order = await seedSimpleOrder(org.id, store.id, { orderDate: edges.lateInDay });

      const sameDayLate = new Date(edges.lateInDay.getTime() + 20 * MINUTE_MS);
      const listBefore = await listOrders(
        org.id,
        store.id,
        { page: 1, perPage: 10, sort: '-orderDate' },
        sameDayLate,
      );
      expect(listBefore.data).toEqual([]);
      expect(listBefore.total).toBe(0);
      const summaryBefore = await getOrdersSummary(org.id, store.id, {}, sameDayLate);
      expect(summaryBefore.totalRevenueGross).toBe('0');

      const listAfter = await listOrders(
        org.id,
        store.id,
        { page: 1, perPage: 10, sort: '-orderDate' },
        edges.nextDayEarly,
      );
      expect(listAfter.data.map((row) => row.id)).toEqual([order.id]);
      expect(listAfter.total).toBe(1);
      const summaryAfter = await getOrdersSummary(org.id, store.id, {}, edges.nextDayEarly);
      expect(summaryAfter.totalRevenueGross).toBe('240');
    });

    it('order detail by id is not clamped', async () => {
      const ctx = await memberStore();
      const today = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
      });

      const res = await app.request(ordersUrl(ctx, `/${today.id}`), {
        headers: { Authorization: bearer(ctx.accessToken) },
      });
      expect(res.status).toBe(200);
      const body: { id: string } = await res.json();
      expect(body.id).toBe(today.id);
    });

    // --- openDay: the open day's dates, finalizing and today's order count ---

    it('openDay names the open and last completed business dates', async () => {
      const ctx = await memberStore();

      const openDay = await getOpenDay(ctx);
      expect(openDay).toMatchObject({
        businessDate: getBusinessDate(),
        lastCompletedBusinessDate: getBusinessDate(completedBusinessDayInstant()),
      });
    });

    it('finalizing is true while a completed-day order is not final', async () => {
      const ctx = await memberStore();
      // The factory leaves the seller-input marker NULL: the day-close pass has not run.
      const order = await createOrder(ctx.orgId, ctx.storeId, {
        orderDate: completedBusinessDayInstant(),
      });
      expect((await getOpenDay(ctx))?.finalizing).toBe(true);

      // Control: once the day-close pass marks it final, the store is no longer finalizing.
      await prisma.order.update({
        where: { id: order.id },
        data: { sellerInputsFinalAt: new Date() },
      });
      expect((await getOpenDay(ctx))?.finalizing).toBe(false);
    });

    it('a non-final order of today does not set finalizing', async () => {
      const ctx = await memberStore();
      await createOrder(ctx.orgId, ctx.storeId, { orderDate: openBusinessDayInstant() });

      expect((await getOpenDay(ctx))?.finalizing).toBe(false);
    });

    it.each([BufferEntryStatus.PENDING, BufferEntryStatus.PROMOTING, BufferEntryStatus.FAILED])(
      'finalizing is true while a past-day %s buffer row waits for graduation',
      async (status) => {
        const ctx = await memberStore();
        await seedFinalOrder(ctx);
        await createBufferEntry(ctx.orgId, ctx.storeId, {
          orderDate: getBusinessDateAnchor(completedBusinessDayInstant()),
          status,
        });

        expect((await getOpenDay(ctx))?.finalizing).toBe(true);
      },
    );

    it('a PERMANENT_FAILED past-day buffer row does not set finalizing', async () => {
      const ctx = await memberStore();
      const pastAnchor = getBusinessDateAnchor(completedBusinessDayInstant());
      await createBufferEntry(ctx.orgId, ctx.storeId, {
        orderDate: pastAnchor,
        status: BufferEntryStatus.PERMANENT_FAILED,
      });
      expect((await getOpenDay(ctx))?.finalizing).toBe(false);

      // Control: a PENDING row of the same day does set it.
      await createBufferEntry(ctx.orgId, ctx.storeId, {
        orderDate: pastAnchor,
        status: BufferEntryStatus.PENDING,
      });
      expect((await getOpenDay(ctx))?.finalizing).toBe(true);
    });

    it('a buffer row of today does not set finalizing', async () => {
      const ctx = await memberStore();
      await createBufferEntry(ctx.orgId, ctx.storeId, { orderDate: getBusinessDateAnchor() });

      expect((await getOpenDay(ctx))?.finalizing).toBe(false);
    });

    it('a queued DAY_CLOSE recompute keeps finalizing true', async () => {
      const ctx = await memberStore();
      // Already final, empty buffer: only the queued recompute is left of the day close.
      // The order already has figures, so only the DAY_CLOSE row can set the flag.
      const order = await seedFinalOrder(ctx);
      await createProfitStatement(order.id, ctx.orgId, ctx.storeId, {
        view: ProfitStatementView.BEST_KNOWN,
      });
      await queueRecompute(ctx, order.id, ProfitRecomputeReason.DAY_CLOSE);
      expect((await getOpenDay(ctx))?.finalizing).toBe(true);

      // Control: once the worker drains the row, the store is no longer finalizing.
      await prisma.profitRecomputeRequest.delete({ where: { orderId: order.id } });
      expect((await getOpenDay(ctx))?.finalizing).toBe(false);
    });

    it('a queued recompute with another reason does not set finalizing', async () => {
      const ctx = await memberStore();
      // Settlement, claim and cargo recomputes run all day for orders that already have
      // figures: such a row says nothing about the day close.
      const order = await seedFinalOrder(ctx);
      await createProfitStatement(order.id, ctx.orgId, ctx.storeId, {
        view: ProfitStatementView.BEST_KNOWN,
      });
      await queueRecompute(ctx, order.id, ProfitRecomputeReason.COST_CHANGED);

      expect((await getOpenDay(ctx))?.finalizing).toBe(false);
    });

    it('a born-final completed-day order waiting for its first statement keeps finalizing true', async () => {
      const ctx = await memberStore();
      // Intake after its day settled: the order is final from birth and its first
      // recompute is queued with the intake's reason, not DAY_CLOSE.
      const order = await seedFinalOrder(ctx);
      await queueRecompute(ctx, order.id, ProfitRecomputeReason.ORDER_CHANGED);
      expect((await getOpenDay(ctx))?.finalizing).toBe(true);

      // Control: once its best-known figures exist, the queued row no longer counts.
      await createProfitStatement(order.id, ctx.orgId, ctx.storeId, {
        view: ProfitStatementView.BEST_KNOWN,
      });
      expect((await getOpenDay(ctx))?.finalizing).toBe(false);
    });

    it('a queued recompute stops counting once it has failed the attempt limit', async () => {
      const ctx = await memberStore();
      // One order whose recompute keeps throwing: the queue backs it off but never drops it.
      const order = await seedFinalOrder(ctx);
      await queueRecompute(ctx, order.id, ProfitRecomputeReason.DAY_CLOSE);
      await prisma.profitRecomputeRequest.update({
        where: { orderId: order.id },
        data: { attempts: FINALIZING_MAX_RECOMPUTE_ATTEMPTS - 1 },
      });
      expect((await getOpenDay(ctx))?.finalizing).toBe(true);

      await prisma.profitRecomputeRequest.update({
        where: { orderId: order.id },
        data: { attempts: FINALIZING_MAX_RECOMPUTE_ATTEMPTS },
      });
      expect((await getOpenDay(ctx))?.finalizing).toBe(false);
    });

    it("today's order waiting for its first statement does not set finalizing", async () => {
      const ctx = await memberStore();
      // Every new order of today has a queued first recompute and no figures yet; only a
      // completed day's order may hold the flag. Marked final here so the order date is
      // the only guard that keeps it out.
      const today = await createOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        sellerInputsFinalAt: new Date(),
      });
      await queueRecompute(ctx, today.id, ProfitRecomputeReason.ORDER_CHANGED);
      expect((await getOpenDay(ctx))?.finalizing).toBe(false);

      // Control: the same row for a completed day's order sets it.
      const completed = await seedFinalOrder(ctx);
      await queueRecompute(ctx, completed.id, ProfitRecomputeReason.ORDER_CHANGED);
      expect((await getOpenDay(ctx))?.finalizing).toBe(true);
    });

    it('finalizing ignores the list filters', async () => {
      const ctx = await memberStore();
      await createOrder(ctx.orgId, ctx.storeId, { orderDate: completedBusinessDayInstant() });

      const body = await getList(ctx, '?status=CANCELLED&q=zzz');
      expect(body.data).toEqual([]);
      expect(body.openDay?.finalizing).toBe(true);
    });

    it('openDay.matches is empty without q', async () => {
      const ctx = await memberStore();
      await seedSimpleOrder(ctx.orgId, ctx.storeId, { orderDate: openBusinessDayInstant() });

      expect((await getOpenDay(ctx))?.matches).toEqual([]);
    });

    it("todayOrderCount counts today's stored orders, cancelled included, and buffer rows", async () => {
      const ctx = await memberStore();
      await createOrder(ctx.orgId, ctx.storeId, { orderDate: openBusinessDayInstant() });
      await createBufferEntry(ctx.orgId, ctx.storeId, { orderDate: getBusinessDateAnchor() });
      // Live performance lists today's cancellations on its cancelled tab.
      await createOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        status: OrderStatus.CANCELLED,
      });
      // Not counted: a completed-day order, a past-day buffer row.
      await createOrder(ctx.orgId, ctx.storeId, { orderDate: completedBusinessDayInstant() });
      await createBufferEntry(ctx.orgId, ctx.storeId, {
        orderDate: getBusinessDateAnchor(completedBusinessDayInstant()),
      });

      expect((await getOpenDay(ctx))?.todayOrderCount).toBe(3);
      // It describes the store, not the current view: the list filters do not change it.
      expect((await getOpenDay(ctx, '?status=CANCELLED&q=zzz'))?.todayOrderCount).toBe(3);
    });

    it('service clock: openDay reads the same clock as the clamp', async () => {
      const org = await createOrganization();
      const store = await createStore(org.id);
      const edges = businessDayEdges();
      // A non-final order at 23:30 and a buffer row of the same business day.
      await createOrder(org.id, store.id, { orderDate: edges.lateInDay });
      await createBufferEntry(org.id, store.id, {
        orderDate: getBusinessDateAnchor(edges.lateInDay),
      });

      // 23:50 the same day: both are today's; nothing is being finalised yet.
      const sameDayLate = new Date(edges.lateInDay.getTime() + 20 * MINUTE_MS);
      const before = await listOrders(
        org.id,
        store.id,
        { page: 1, perPage: 10, sort: '-orderDate' },
        sameDayLate,
      );
      expect(before.openDay).toMatchObject({
        businessDate: edges.day,
        finalizing: false,
        todayOrderCount: 2,
      });

      // 00:10 the next day: the day is completed and still being closed.
      const after = await listOrders(
        org.id,
        store.id,
        { page: 1, perPage: 10, sort: '-orderDate' },
        edges.nextDayEarly,
      );
      expect(after.openDay).toMatchObject({
        businessDate: getBusinessDate(edges.nextDayEarly),
        lastCompletedBusinessDate: edges.day,
        finalizing: true,
        todayOrderCount: 0,
      });
    });

    // --- openDay.matches: today's orders and buffer entries matching the search ---

    it('q matching a today order returns it in matches, not in rows', async () => {
      const ctx = await memberStore();
      const today = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        platformOrderNumber: 'ON-TODAY-1',
      });
      // Today's order and buffer entry that do not match q (neither number nor id) stay out.
      await createOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        platformOrderId: 'PKG-OTHER-8',
        platformOrderNumber: 'OTHER-TODAY-8',
      });
      await createBufferEntry(ctx.orgId, ctx.storeId, {
        orderDate: getBusinessDateAnchor(),
        platformOrderId: 'PKG-OTHER-9',
        platformOrderNumber: 'OTHER-BUF-9',
      });

      const body = await getList(ctx, '?q=ON-TODAY-1');
      expect(body.data).toEqual([]);
      expect(body.openDay?.matches).toEqual([
        { source: 'orders', id: today.id, orderNumber: 'ON-TODAY-1', cancelled: false },
      ]);
    });

    it('a cancelled today order is flagged', async () => {
      const ctx = await memberStore();
      const cancelled = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        platformOrderNumber: 'ON-TODAY-CAN',
        status: OrderStatus.CANCELLED,
      });

      expect((await getOpenDay(ctx, '?q=ON-TODAY-CAN'))?.matches).toEqual([
        { source: 'orders', id: cancelled.id, orderNumber: 'ON-TODAY-CAN', cancelled: true },
      ]);
    });

    it('a today buffer entry matches by number', async () => {
      const ctx = await memberStore();
      const buffer = await createBufferEntry(ctx.orgId, ctx.storeId, {
        orderDate: getBusinessDateAnchor(),
        platformOrderNumber: 'BUF-TODAY-1',
      });

      expect((await getOpenDay(ctx, '?q=BUF-TODAY-1'))?.matches).toEqual([
        { source: 'buffer', id: buffer.id, orderNumber: 'BUF-TODAY-1', cancelled: false },
      ]);
    });

    it('a today order without a number matches by its platform id', async () => {
      const ctx = await memberStore();
      const order = await createOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        platformOrderId: 'PKG-TODAY-77',
        platformOrderNumber: null,
      });

      expect((await getOpenDay(ctx, '?q=PKG-TODAY-77'))?.matches).toEqual([
        { source: 'orders', id: order.id, orderNumber: 'PKG-TODAY-77', cancelled: false },
      ]);
    });

    it('returns at most OPEN_DAY_MATCH_LIMIT matches, stored first', async () => {
      const ctx = await memberStore();
      for (let i = 0; i < OPEN_DAY_MATCH_LIMIT; i += 1) {
        await createOrder(ctx.orgId, ctx.storeId, {
          orderDate: openBusinessDayInstant(),
          platformOrderNumber: `MANY-ORD-${i}`,
        });
      }
      for (let i = 0; i < 2; i += 1) {
        await createBufferEntry(ctx.orgId, ctx.storeId, {
          orderDate: getBusinessDateAnchor(),
          platformOrderNumber: `MANY-BUF-${i}`,
        });
      }

      const matches = (await getOpenDay(ctx, '?q=MANY-'))?.matches ?? [];
      expect(matches).toHaveLength(OPEN_DAY_MATCH_LIMIT);
      expect(matches.map((match) => match.source)).toEqual(
        Array.from({ length: OPEN_DAY_MATCH_LIMIT }, () => 'orders'),
      );
    });

    it('a completed-day order matching q is a row, not a match', async () => {
      const ctx = await memberStore();
      const done = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: completedBusinessDayInstant(),
        platformOrderNumber: 'ON-BOUND-DONE',
      });
      // A completed-day buffer entry is not a match either.
      await createBufferEntry(ctx.orgId, ctx.storeId, {
        orderDate: getBusinessDateAnchor(completedBusinessDayInstant()),
        platformOrderNumber: 'ON-BOUND-PAST-BUF',
      });
      // Control: today's order with the same prefix is the only match.
      const today = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        platformOrderNumber: 'ON-BOUND-TODAY',
      });

      const body = await getList(ctx, '?q=ON-BOUND-');
      expect(body.data.map((o) => o.id)).toEqual([done.id]);
      expect(body.openDay?.matches).toEqual([
        { source: 'orders', id: today.id, orderNumber: 'ON-BOUND-TODAY', cancelled: false },
      ]);
    });

    it('matches ignore the other filters', async () => {
      const ctx = await memberStore();
      const pending = await seedSimpleOrder(ctx.orgId, ctx.storeId, {
        orderDate: openBusinessDayInstant(),
        platformOrderNumber: 'ON-PENDING-1',
        status: OrderStatus.PENDING,
      });

      expect((await getOpenDay(ctx, '?status=DELIVERED&q=ON-PENDING-1'))?.matches).toEqual([
        { source: 'orders', id: pending.id, orderNumber: 'ON-PENDING-1', cancelled: false },
      ]);
    });
  });
});
