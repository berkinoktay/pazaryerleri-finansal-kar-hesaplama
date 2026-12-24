/**
 * Integration tests for recomputeParcelProfit (Phase 3A, Gorev 5). They run against
 * the isolated test database and reproduce the golden melontik parcel, so the
 * writer persists the same lines, allocations and statements the Phase 2A golden
 * test pins, idempotently and under the parcel lock.
 *
 * Requires: `supabase start` + `pnpm db:push` before running.
 */

import { randomUUID } from 'node:crypto';

import { Decimal } from 'decimal.js';
import { prisma, type Prisma } from '@pazarsync/db';
import {
  CostChargeBasis,
  ProfitAllocationBasis,
  ProfitIssueCode,
  ProfitLineCertainty,
  ProfitLineLevel,
  ProfitLineSource,
  ProfitLineType,
  ProfitStatementView,
  ProfitStatus,
  ReconciliationStatus,
} from '@pazarsync/db/enums';
import { COST_AMOUNT_GROSS_MAX, MAX_COST_LINK_QUANTITY } from '@pazarsync/utils';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { type ProfitStatement } from '../../core/profit-statement';
import { costDecisionTime } from '../../core/seller-costs/cost-profile-in-force';
import { estimateTrendyolParcel } from '../../marketplaces/trendyol/estimate-parcel';
import { TRENDYOL_CARGO_RETURN_ITEM_TYPE } from '../../marketplaces/trendyol/settlement-records';
import { roundMoney, roundPercent } from '../../money';
import { type ComputedParcelProfit, computeParcelProfit } from '../compute-parcel-profit';
import { ParcelNotFoundError } from '../errors';
import { loadTrendyolParcel } from '../load-trendyol-parcel';
import {
  acquireParcelProfitLock,
  recomputeParcelProfit,
  type RecomputeParcelResult,
} from '../recompute-parcel-profit';
import { deferred, delay } from './helpers/concurrency';
import {
  acceptReturn,
  attachCostProfile,
  attachSharedExtraExpense,
  clearSellerInputHistory,
  createOwnTariffVersion,
  ensureDbReachable,
  insertFinanceRecord,
  MELONTIK,
  melontikCargoInvoiceInput,
  melontikSaleCycleRecordInputs,
  type MelontikParcel,
  seedMelontikParcel,
  seedUncapturedTwin,
  sellFiveUnitsOfItemA,
  truncateAll,
} from './helpers/melontik-parcel';
import { perOrderExpenseRuleFrom, returnRuleFrom } from './helpers/profit-rule-cutovers';

/** Runs one recompute in its own transaction, with a generous lock-wait budget. */
function recompute(organizationId: string, orderId: string): Promise<RecomputeParcelResult> {
  return prisma.$transaction((tx) => recomputeParcelProfit(tx, { organizationId, orderId }), {
    maxWait: 15000,
    timeout: 30000,
  });
}

/** The estimate line count for a parcel, loaded and estimated read-only. */
async function estimateLineCount(organizationId: string, orderId: string): Promise<number> {
  return prisma.$transaction(async (tx) => {
    const loaded = await loadTrendyolParcel(tx, { organizationId, orderId });
    return estimateTrendyolParcel(loaded.estimateInput).lines.length;
  });
}

/** Reads one persisted statement view for a parcel, failing when it is missing. */
async function readStatement(
  orderId: string,
  view: ProfitStatementView,
): Promise<{ status: ProfitStatus; netProfit: Prisma.Decimal | null }> {
  const row = await prisma.orderProfitStatement.findFirst({ where: { orderId, view } });
  if (row === null) {
    throw new Error(`expected a ${view} statement`);
  }
  return { status: row.status, netProfit: row.netProfit };
}

/** Pulls the issue codes out of a persisted statement's JSON issues array. */
function issueCodesOf(value: Prisma.JsonValue): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const codes: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      continue;
    }
    const code = entry['code'];
    if (typeof code === 'string') {
      codes.push(code);
    }
  }
  return codes;
}

/** One persisted allocation share, its money as text. */
interface PersistedAllocation {
  readonly orderItemId: string;
  readonly amountGross: string;
  readonly amountVat: string;
  readonly basis: ProfitAllocationBasis;
}

/** One persisted profit line with its allocation shares, its money as text. */
interface PersistedLine {
  readonly type: ProfitLineType;
  readonly certainty: ProfitLineCertainty;
  readonly source: ProfitLineSource;
  readonly orderItemId: string | null;
  readonly amountGross: string;
  readonly amountVat: string;
  readonly inputs: Prisma.JsonValue;
  readonly externalRecordId: string | null;
  readonly allocations: readonly PersistedAllocation[];
}

/** One persisted statement view, its money as text. */
interface PersistedStatement {
  readonly view: ProfitStatementView;
  readonly status: ProfitStatus;
  readonly reconciliationStatus: ReconciliationStatus;
  readonly netProfit: string | null;
  readonly vatNet: string;
  readonly issues: Prisma.JsonValue;
  readonly contentHash: string;
}

function compareKeys(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}

/**
 * A parcel's persisted lines (each with its allocation shares and their basis) and both
 * statement views, without row ids or timestamps and in a stable order: what a recompute
 * of a priced, settled order must leave unchanged.
 */
async function readPersistedProfit(orderId: string): Promise<{
  readonly lines: readonly PersistedLine[];
  readonly statements: readonly PersistedStatement[];
}> {
  const lineRows = await prisma.profitLine.findMany({
    where: { orderId },
    include: { allocations: true },
  });
  const lines: PersistedLine[] = lineRows.map((row) => ({
    type: row.type,
    certainty: row.certainty,
    source: row.source,
    orderItemId: row.orderItemId,
    amountGross: row.amountGross.toFixed(2),
    amountVat: row.amountVat.toFixed(2),
    inputs: row.inputs,
    externalRecordId: row.externalRecordId,
    allocations: row.allocations
      .map((share) => ({
        orderItemId: share.orderItemId,
        amountGross: share.amountGross.toFixed(2),
        amountVat: share.amountVat.toFixed(2),
        basis: share.basis,
      }))
      .sort((a, b) => compareKeys(a.orderItemId, b.orderItemId)),
  }));
  const lineKey = (line: PersistedLine): string =>
    [line.type, line.certainty, line.source, line.orderItemId ?? ''].join('|');
  lines.sort((a, b) => compareKeys(lineKey(a), lineKey(b)));

  const statementRows = await prisma.orderProfitStatement.findMany({
    where: { orderId },
    orderBy: { view: 'asc' },
  });
  const statements: PersistedStatement[] = statementRows.map((row) => ({
    view: row.view,
    status: row.status,
    reconciliationStatus: row.reconciliationStatus,
    netProfit: row.netProfit === null ? null : row.netProfit.toFixed(2),
    vatNet: row.vatNet.toFixed(2),
    issues: row.issues,
    contentHash: row.contentHash,
  }));
  return { lines, statements };
}

/** The single persisted line of a type and certainty, failing when absent or repeated. */
function requirePersistedLine(
  lines: readonly PersistedLine[],
  type: ProfitLineType,
  certainty: ProfitLineCertainty,
): PersistedLine {
  const matches = lines.filter((line) => line.type === type && line.certainty === certainty);
  const line = matches[0];
  if (matches.length !== 1 || line === undefined) {
    throw new Error(`expected exactly one ${certainty} ${type} line, got ${matches.length}`);
  }
  return line;
}

/** Item A as the extreme-amount tests need it: its sale, its quantity and its one cost. */
interface ItemAOverride {
  readonly saleGross: string;
  readonly quantity: number;
  readonly costAmountGross: string;
  readonly linkQuantity: number;
}

/** Rewrites item A of a seeded parcel: no discount, and one purchase cost profile. */
async function overrideItemA(parcel: MelontikParcel, override: ItemAOverride): Promise<void> {
  const { organizationId, storeId, itemA, variantA } = parcel;
  await prisma.orderItem.update({
    where: { id: itemA, organizationId },
    data: {
      quantity: override.quantity,
      lineListGross: override.saleGross,
      lineSaleGross: override.saleGross,
      lineSellerDiscountGross: '0',
    },
  });
  // The whole line keeps weighing one desi, so the parcel stays inside the test carrier's
  // tariff rows whatever the quantity.
  await prisma.productVariant.update({
    where: { id: variantA, organizationId },
    data: { syncedDimensionalWeight: new Decimal(1).div(override.quantity).toFixed(2) },
  });
  await prisma.productVariantCostProfile.deleteMany({
    where: { organizationId, productVariantId: variantA },
  });
  // Fixture setup, not history: the variant only ever had this desi and the cost below.
  await clearSellerInputHistory(organizationId);
  await attachCostProfile({
    organizationId,
    storeId,
    productVariantId: variantA,
    amountGross: override.costAmountGross,
    vatRate: MELONTIK.costVatRate,
    quantity: override.linkQuantity,
  });
}

/** Every number column of one statement view as text, at the column's scale. */
interface StatementNumbers {
  readonly view: ProfitStatementView;
  readonly saleGross: string;
  readonly costGross: string;
  readonly vatOutput: string;
  readonly vatInput: string;
  readonly vatNet: string;
  readonly vatEffective: string;
  readonly stoppageGross: string;
  readonly netProfit: string | null;
  readonly saleMarginPct: string | null;
  readonly costMarkupPct: string | null;
}

/** The numbers of a parcel's stored rows, or of its computation, in one comparable shape. */
interface ProfitNumbers {
  readonly lines: readonly string[];
  readonly allocations: readonly string[];
  readonly statements: readonly StatementNumbers[];
}

function computedStatementNumbers(statement: ProfitStatement): StatementNumbers {
  return {
    view: statement.view,
    saleGross: statement.saleGross.toFixed(2),
    costGross: statement.costGross.toFixed(2),
    vatOutput: statement.vat.output.toFixed(2),
    vatInput: statement.vat.input.toFixed(2),
    vatNet: statement.vat.net.toFixed(2),
    vatEffective: statement.vat.effective.toFixed(2),
    stoppageGross: statement.stoppageGross.toFixed(2),
    netProfit: statement.netProfit?.toFixed(2) ?? null,
    saleMarginPct:
      statement.saleMarginPct === null ? null : roundPercent(statement.saleMarginPct).toFixed(4),
    costMarkupPct:
      statement.costMarkupPct === null ? null : roundPercent(statement.costMarkupPct).toFixed(4),
  };
}

/** The numbers the engine computes for a parcel, before any column touches them. */
async function computeProfitNumbers(parcel: MelontikParcel): Promise<ProfitNumbers> {
  const computed: ComputedParcelProfit = await prisma.$transaction((tx) =>
    computeParcelProfit(tx, { organizationId: parcel.organizationId, orderId: parcel.orderId }),
  );
  return {
    lines: computed.lines
      .map((line) =>
        [
          line.type,
          line.certainty,
          line.orderItemId ?? '',
          line.amount.gross.toFixed(2),
          line.amount.vat.toFixed(2),
        ].join('|'),
      )
      .sort(),
    allocations: computed.allocations
      .map(({ lineIndex, allocation }) =>
        [
          computed.lines[lineIndex]?.type ?? '',
          allocation.orderItemId,
          allocation.amount.gross.toFixed(2),
          allocation.amount.vat.toFixed(2),
        ].join('|'),
      )
      .sort(),
    statements: [computed.bestKnown, computed.estimate].map(computedStatementNumbers),
  };
}

/** The numbers a parcel's stored line, allocation and statement rows carry. */
async function readProfitNumbers(parcel: MelontikParcel): Promise<ProfitNumbers> {
  const { organizationId, orderId } = parcel;
  const lineRows = await prisma.profitLine.findMany({
    where: { orderId, organizationId },
    include: { allocations: true },
  });
  const statementRows = await prisma.orderProfitStatement.findMany({
    where: { orderId, organizationId },
  });
  return {
    lines: lineRows
      .map((row) =>
        [
          row.type,
          row.certainty,
          row.orderItemId ?? '',
          row.amountGross.toFixed(2),
          row.amountVat.toFixed(2),
        ].join('|'),
      )
      .sort(),
    allocations: lineRows
      .flatMap((row) =>
        row.allocations.map((share) =>
          [
            row.type,
            share.orderItemId,
            share.amountGross.toFixed(2),
            share.amountVat.toFixed(2),
          ].join('|'),
        ),
      )
      .sort(),
    statements: statementRows
      .map((row) => ({
        view: row.view,
        saleGross: row.saleGross.toFixed(2),
        costGross: row.costGross.toFixed(2),
        vatOutput: row.vatOutput.toFixed(2),
        vatInput: row.vatInput.toFixed(2),
        vatNet: row.vatNet.toFixed(2),
        vatEffective: row.vatEffective.toFixed(2),
        stoppageGross: row.stoppageGross.toFixed(2),
        netProfit: row.netProfit?.toFixed(2) ?? null,
        saleMarginPct: row.saleMarginPct?.toFixed(4) ?? null,
        costMarkupPct: row.costMarkupPct?.toFixed(4) ?? null,
      }))
      .sort((a, b) => compareKeys(a.view, b.view)),
  };
}

/** `part / base` in percent, rounded to the stored four decimals. */
function percentOf(part: string | null | undefined, base: string | undefined): string {
  if (part === null || part === undefined || base === undefined) {
    throw new Error('expected a computed profit and its base');
  }
  return roundPercent(new Decimal(part).div(base).mul(100)).toFixed(4);
}

describe('recomputeParcelProfit', () => {
  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  it('writes the melontik parcel lines, allocations and both statements', async () => {
    const parcel = await seedMelontikParcel();
    const expectedLineCount = await estimateLineCount(parcel.organizationId, parcel.orderId);

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);
    expect(result.bestKnown.status).toBe(ProfitStatus.ESTIMATED);
    expect(result.bestKnown.netProfit?.toFixed(2)).toBe('191.79');

    const lines = await prisma.profitLine.findMany({ where: { orderId: parcel.orderId } });
    expect(lines).toHaveLength(expectedLineCount);
    expect(lines.every((line) => line.organizationId === parcel.organizationId)).toBe(true);
    expect(lines.every((line) => line.storeId === parcel.storeId)).toBe(true);

    const statements = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
      orderBy: { view: 'asc' },
    });
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement.status).toBe(ProfitStatus.ESTIMATED);
      expect(statement.netProfit?.toFixed(2)).toBe('191.79');
      expect(statement.organizationId).toBe(parcel.organizationId);
      expect(statement.storeId).toBe(parcel.storeId);
    }

    const shippingLine = lines.find((line) => line.type === ProfitLineType.SHIPPING);
    if (shippingLine === undefined) {
      throw new Error('expected a SHIPPING line');
    }
    const allocations = await prisma.profitLineAllocation.findMany({
      where: { profitLineId: shippingLine.id },
      orderBy: { amountVat: 'desc' },
    });
    expect(allocations).toHaveLength(2);
    expect(allocations.map((share) => share.amountGross.toFixed(2))).toEqual(['49.17', '49.17']);
    expect(allocations.map((share) => share.amountVat.toFixed(2))).toEqual(['8.20', '8.19']);
    expect(allocations.every((share) => share.organizationId === parcel.organizationId)).toBe(true);
    expect(allocations.every((share) => share.storeId === parcel.storeId)).toBe(true);
  });

  it('applies the order settings snapshot', async () => {
    const parcel = await seedMelontikParcel({ snapshotIncludeNegativeNetVat: false });

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);
    expect(result.bestKnown.netProfit?.toFixed(2)).toBe('188.66');
  });

  it('does nothing on a second identical run', async () => {
    const parcel = await seedMelontikParcel();

    const first = await recompute(parcel.organizationId, parcel.orderId);
    expect(first.changed).toBe(true);

    const idsBefore = (
      await prisma.profitLine.findMany({
        where: { orderId: parcel.orderId },
        select: { id: true },
      })
    )
      .map((line) => line.id)
      .sort();
    const statementsBefore = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
      orderBy: { view: 'asc' },
      select: { view: true, updatedAt: true },
    });

    const second = await recompute(parcel.organizationId, parcel.orderId);
    expect(second.changed).toBe(false);

    const idsAfter = (
      await prisma.profitLine.findMany({
        where: { orderId: parcel.orderId },
        select: { id: true },
      })
    )
      .map((line) => line.id)
      .sort();
    expect(idsAfter).toEqual(idsBefore);

    const statementsAfter = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
      orderBy: { view: 'asc' },
      select: { view: true, updatedAt: true },
    });
    expect(statementsAfter).toEqual(statementsBefore);
  });

  it('rewrites when an input changes', async () => {
    const parcel = await seedMelontikParcel();
    const first = await recompute(parcel.organizationId, parcel.orderId);
    expect(first.changed).toBe(true);

    const oldIds = (
      await prisma.profitLine.findMany({
        where: { orderId: parcel.orderId },
        select: { id: true },
      })
    ).map((line) => line.id);

    const statementsBefore = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
      orderBy: { view: 'asc' },
      select: { view: true, contentHash: true, netProfit: true },
    });
    expect(statementsBefore).toHaveLength(2);

    // The order's own data changes: a later webhook event brings item A's own
    // commission rate (two-phase webhook), 19 -> 25. The order profit snapshot never
    // freezes the order line's rate, so the recompute picks it up.
    await prisma.orderItem.update({
      where: { id: parcel.itemA, organizationId: parcel.organizationId },
      data: { orderCommissionRatePct: '25' },
    });

    const second = await recompute(parcel.organizationId, parcel.orderId);
    expect(second.changed).toBe(true);

    // 529.00 x 25% - 37.72 x 25% = 132.25 - 9.43 (was 100.51 - 7.17 = 93.34 at 19%).
    const commissionA = await prisma.profitLine.findFirst({
      where: {
        orderId: parcel.orderId,
        type: ProfitLineType.COMMISSION,
        orderItemId: parcel.itemA,
      },
    });
    expect(commissionA?.amountGross.toString()).toBe('122.82');
    expect(commissionA?.inputs).toMatchObject({ ratePct: '25', rateSource: 'ORDER' });

    const survivors = await prisma.profitLine.findMany({
      where: { orderId: parcel.orderId, id: { in: oldIds } },
    });
    expect(survivors).toHaveLength(0);

    // Both statement views were rewritten with the new content.
    const statementsAfter = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
      orderBy: { view: 'asc' },
      select: { view: true, contentHash: true, netProfit: true },
    });
    expect(statementsAfter).toHaveLength(2);
    for (const [index, after] of statementsAfter.entries()) {
      const before = statementsBefore[index];
      expect(after.view).toBe(before?.view);
      expect(after.contentHash).not.toBe(before?.contentHash);
      expect(after.netProfit?.toString()).not.toBe(before?.netProfit?.toString());
    }
  });

  it('moves to PARTIALLY_SETTLED with raw sale, discount and payment records, then SETTLED with the cargo invoice', async () => {
    const tracking = BigInt('7331234567');
    const parcel = await seedMelontikParcel({ cargoTrackingNumber: tracking });

    for (const record of melontikSaleCycleRecordInputs(parcel)) {
      await insertFinanceRecord(record);
    }

    const partial = await recompute(parcel.organizationId, parcel.orderId);
    expect(partial.changed).toBe(true);
    expect(partial.bestKnown.status).toBe(ProfitStatus.PARTIALLY_SETTLED);
    expect(partial.bestKnown.netProfit?.toFixed(2)).toBe('191.79');

    // The estimate view ignores the settlement records, so it stays ESTIMATED even
    // as the best-known view walks its settlement states; the two views diverge.
    const estimateAfterPartial = await readStatement(parcel.orderId, ProfitStatementView.ESTIMATE);
    expect(estimateAfterPartial.status).toBe(ProfitStatus.ESTIMATED);
    expect(estimateAfterPartial.netProfit?.toFixed(2)).toBe('191.79');

    await insertFinanceRecord(melontikCargoInvoiceInput(parcel, tracking.toString()));

    const settled = await recompute(parcel.organizationId, parcel.orderId);
    expect(settled.changed).toBe(true);
    expect(settled.bestKnown.status).toBe(ProfitStatus.SETTLED);
    expect(settled.bestKnown.netProfit?.toFixed(2)).toBe('191.79');

    const bestKnown = await readStatement(parcel.orderId, ProfitStatementView.BEST_KNOWN);
    expect(bestKnown.status).toBe(ProfitStatus.SETTLED);

    const estimateAfterSettled = await readStatement(parcel.orderId, ProfitStatementView.ESTIMATE);
    expect(estimateAfterSettled.status).toBe(ProfitStatus.ESTIMATED);
    expect(estimateAfterSettled.netProfit?.toFixed(2)).toBe('191.79');
  });

  it('persists the reconciliation status of both views', async () => {
    const parcel = await seedMelontikParcel();
    // The sale-cycle records give the best-known view settlement-sourced actuals while
    // the shipping leg stays an estimate, so it reconciles to PARTIALLY_SETTLED; the
    // estimate view ignores the records and stays NOT_SETTLED.
    for (const record of melontikSaleCycleRecordInputs(parcel)) {
      await insertFinanceRecord(record);
    }

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);

    const bestKnown = await prisma.orderProfitStatement.findFirst({
      where: { orderId: parcel.orderId, view: ProfitStatementView.BEST_KNOWN },
    });
    const estimate = await prisma.orderProfitStatement.findFirst({
      where: { orderId: parcel.orderId, view: ProfitStatementView.ESTIMATE },
    });
    expect(bestKnown?.reconciliationStatus).toBe(ReconciliationStatus.PARTIALLY_SETTLED);
    expect(estimate?.reconciliationStatus).toBe(ReconciliationStatus.NOT_SETTLED);
  });

  it('keeps the estimate view on estimates while the best-known view takes the actual amounts', async () => {
    const parcel = await seedMelontikParcel();

    // The golden sale-cycle records reconcile the best-known view back to the
    // estimate's 191.79 (pinned by the test above). Bump item A's actual commission
    // so the best-known view diverges while the estimate view ignores the records.
    //
    // Hand computation, anchored on the pinned 191.79 and changing nothing but item
    // A's actual commission:
    //   golden A commission net = credit-side 100.51 - discount-side 7.17 = 93.34,
    //           VAT = round(93.34 / 6) = 15.56
    //   bumped A commission net = 130.51 - 7.17 = 123.34, VAT = round(123.34 / 6) = 20.56
    //   commission is an input-VAT expense, so its hit on net profit is its ex-VAT amount.
    //   delta ex-VAT = (123.34 - 20.56) - (93.34 - 15.56) = 102.78 - 77.78 = 25.00
    //   => ESTIMATE netProfit = 191.79 (estimate only; records dropped from this view)
    //      BEST_KNOWN netProfit = 191.79 - 25.00 = 166.79 (actual commission applied)
    const records = melontikSaleCycleRecordInputs(parcel).map((record) =>
      record.recordId === 'sale-a' ? { ...record, commissionAmount: '130.51' } : record,
    );
    for (const record of records) {
      await insertFinanceRecord(record);
    }

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);
    expect(result.bestKnown.status).toBe(ProfitStatus.PARTIALLY_SETTLED);
    expect(result.bestKnown.netProfit?.toFixed(2)).toBe('166.79');

    const estimate = await readStatement(parcel.orderId, ProfitStatementView.ESTIMATE);
    const bestKnown = await readStatement(parcel.orderId, ProfitStatementView.BEST_KNOWN);

    // The two views carry different net profit numbers.
    expect(estimate.netProfit?.toFixed(2)).toBe('191.79');
    expect(bestKnown.netProfit?.toFixed(2)).toBe('166.79');
    expect(estimate.netProfit?.toFixed(2)).not.toBe(bestKnown.netProfit?.toFixed(2));

    // ...and different statuses: the estimate view never left ESTIMATED.
    expect(estimate.status).toBe(ProfitStatus.ESTIMATED);
    expect(bestKnown.status).toBe(ProfitStatus.PARTIALLY_SETTLED);
  });

  it('nets a fully returned couponed item whose return records carry no package id', async () => {
    const orderNumber = 'ORDER-4B-E2E';
    const parcel = await seedMelontikParcel();
    await prisma.order.update({
      where: { id: parcel.orderId },
      data: { platformOrderNumber: orderNumber },
    });
    const base = { storeId: parcel.storeId, organizationId: parcel.organizationId } as const;
    const barcode = MELONTIK.items.a.barcode;

    // The sale side lands on the outbound package; the Return and both reversals carry
    // NO shipment package id and bind only by order number + barcode (Gorev 4B). A fully
    // returned couponed item nets each leg to the same amount:
    //   SALE = 333.50 - 3.34 - 250.00 = 80.16; COMMISSION = 66.70 - 0.67 - 50.00 = 16.03;
    //   the return legs net the same, so sale minus return is zero.
    await insertFinanceRecord({
      ...base,
      family: 'SETTLEMENT',
      transactionType: 'Sale',
      recordId: 'sale-a',
      shipmentPackageId: parcel.platformOrderId,
      barcode,
      credit: '333.50',
      commissionAmount: '66.70',
    });
    await insertFinanceRecord({
      ...base,
      family: 'SETTLEMENT',
      transactionType: 'Discount',
      recordId: 'disc-a',
      shipmentPackageId: parcel.platformOrderId,
      barcode,
      debt: '3.34',
      commissionAmount: '0.67',
    });
    await insertFinanceRecord({
      ...base,
      family: 'SETTLEMENT',
      transactionType: 'Coupon',
      recordId: 'coup-a',
      shipmentPackageId: parcel.platformOrderId,
      barcode,
      debt: '250.00',
      commissionAmount: '50.00',
    });
    await insertFinanceRecord({
      ...base,
      family: 'SETTLEMENT',
      transactionType: 'Return',
      recordId: 'ret-a',
      shipmentPackageId: null,
      orderNumber,
      barcode,
      debt: '333.50',
      commissionAmount: '66.70',
    });
    await insertFinanceRecord({
      ...base,
      family: 'SETTLEMENT',
      transactionType: 'DiscountCancel',
      recordId: 'dc-a',
      shipmentPackageId: null,
      orderNumber,
      barcode,
      credit: '3.34',
      commissionAmount: '0.67',
    });
    await insertFinanceRecord({
      ...base,
      family: 'SETTLEMENT',
      transactionType: 'CouponCancel',
      recordId: 'cc-a',
      shipmentPackageId: null,
      orderNumber,
      barcode,
      credit: '250.00',
      commissionAmount: '50.00',
    });

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);

    // The actual (marketplace-record) lines the mapper netted for item A.
    const actualLines = await prisma.profitLine.findMany({
      where: {
        orderId: parcel.orderId,
        orderItemId: parcel.itemA,
        source: ProfitLineSource.MARKETPLACE_RECORD,
      },
    });
    const grossOf = (type: ProfitLineType): string | undefined =>
      actualLines.find((line) => line.type === type)?.amountGross.toFixed(2);

    expect(grossOf(ProfitLineType.SALE)).toBe('80.16');
    expect(grossOf(ProfitLineType.SALE_RETURN)).toBe('80.16');
    expect(grossOf(ProfitLineType.COMMISSION)).toBe('16.03');
    expect(grossOf(ProfitLineType.COMMISSION_REFUND)).toBe('16.03');
  });

  it('merges loader issues into the statements', async () => {
    const parcel = await seedMelontikParcel();
    await insertFinanceRecord({
      storeId: parcel.storeId,
      organizationId: parcel.organizationId,
      family: 'SETTLEMENT',
      transactionType: 'NotARealType',
      recordId: 'weird-1',
      shipmentPackageId: parcel.platformOrderId,
    });

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);
    expect(result.bestKnown.status).not.toBe(ProfitStatus.NOT_COMPUTABLE);

    const statements = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
    });
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(issueCodesOf(statement.issues)).toContain(ProfitIssueCode.UNMAPPED_MARKETPLACE_RECORD);
      expect(statement.status).not.toBe(ProfitStatus.NOT_COMPUTABLE);
    }
  });

  it('allocates the actual cargo line of a parcel cancelled after shipment', async () => {
    const tracking = BigInt('7335550000');
    const parcel = await seedMelontikParcel({ status: 'CANCELLED', cargoTrackingNumber: tracking });
    await insertFinanceRecord(melontikCargoInvoiceInput(parcel, tracking.toString()));

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);
    expect(result.bestKnown.status).toBe(ProfitStatus.CANCELLED);

    const shippingLine = await prisma.profitLine.findFirst({
      where: { orderId: parcel.orderId, type: ProfitLineType.SHIPPING },
    });
    if (shippingLine === null) {
      throw new Error('expected a SHIPPING line for the cancelled parcel');
    }
    expect(shippingLine.amountGross.toFixed(2)).toBe('98.34');

    const allocations = await prisma.profitLineAllocation.findMany({
      where: { profitLineId: shippingLine.id },
    });
    expect(allocations).toHaveLength(2);
    const totalGross = allocations.reduce(
      (sum, share) => sum.add(new Decimal(share.amountGross.toString())),
      new Decimal(0),
    );
    expect(totalGross.toFixed(2)).toBe('98.34');
    expect(allocations.map((share) => share.orderItemId).sort()).toEqual(
      [parcel.itemA, parcel.itemB].sort(),
    );
  });

  it('writes the cargo invoice of an unrecognized carrier as the only shipping line', async () => {
    // Trendyol named a carrier we cannot recognize, so there is no forward estimate (the
    // order is blocked by CARRIER_NOT_RECOGNIZED). When the cargo invoice arrives it writes
    // an ACTUAL SHIPPING line with the real cost (98.34), the only SHIPPING line.
    const tracking = BigInt('7335551111');
    const parcel = await seedMelontikParcel({ cargoTrackingNumber: tracking });
    await prisma.order.update({
      where: { id: parcel.orderId },
      data: { cargoProviderName: 'Alternative Delivery' },
    });
    await insertFinanceRecord(melontikCargoInvoiceInput(parcel, tracking.toString()));

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);

    const shippingLines = await prisma.profitLine.findMany({
      where: { orderId: parcel.orderId, type: ProfitLineType.SHIPPING },
    });
    expect(shippingLines.map((line) => line.certainty)).toEqual([ProfitLineCertainty.ACTUAL]);
    expect(shippingLines[0]?.amountGross.toFixed(2)).toBe('98.34');

    // The invoice fills the shipping slot, so the best-known view drops the carrier cause
    // and computes; with the sale still an estimate it settles only partially. The
    // estimate view keeps the cause and stays not computable.
    expect(result.bestKnown.status).toBe(ProfitStatus.PARTIALLY_SETTLED);
    expect(result.bestKnown.netProfit).not.toBeNull();
    const statements = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
    });
    const bestKnownRow = statements.find((row) => row.view === ProfitStatementView.BEST_KNOWN);
    const estimateRow = statements.find((row) => row.view === ProfitStatementView.ESTIMATE);
    expect(bestKnownRow?.status).toBe(ProfitStatus.PARTIALLY_SETTLED);
    expect(issueCodesOf(bestKnownRow?.issues ?? null)).not.toContain(
      ProfitIssueCode.CARRIER_NOT_RECOGNIZED,
    );
    expect(estimateRow?.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(issueCodesOf(estimateRow?.issues ?? null)).toContain(
      ProfitIssueCode.CARRIER_NOT_RECOGNIZED,
    );
  });

  it('computes the best-known view of an unrecognized carrier once the sale and cargo invoice land', async () => {
    // A Trendyol-agreement order whose carrier name we do not recognize, with its cost,
    // its sale-cycle records and its 98.34 cargo invoice. The invoice is the real cost of
    // the shipping leg the engine could not estimate, so the best-known view no longer
    // carries the carrier cause: it settles at the golden 191.79 (the invoice equals the
    // golden shipping estimate). The estimate view is the order-time estimate and keeps it.
    const tracking = BigInt('7335553333');
    const parcel = await seedMelontikParcel({ cargoTrackingNumber: tracking });
    await prisma.order.update({
      where: { id: parcel.orderId },
      data: { cargoProviderName: 'Yeni Kargo Marketplace' },
    });
    for (const record of melontikSaleCycleRecordInputs(parcel)) {
      await insertFinanceRecord(record);
    }
    await insertFinanceRecord(melontikCargoInvoiceInput(parcel, tracking.toString()));

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);
    expect(result.bestKnown.status).toBe(ProfitStatus.SETTLED);
    expect(result.bestKnown.netProfit?.toFixed(2)).toBe('191.79');
    // The invoice is the only shipping line, so it is the one the best-known view selects.
    const shippingLines = await prisma.profitLine.findMany({
      where: { orderId: parcel.orderId, type: ProfitLineType.SHIPPING },
    });
    expect(shippingLines.map((line) => line.source)).toEqual([ProfitLineSource.CARGO_INVOICE]);

    // Each stored statement keeps its own issue list.
    const statements = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
    });
    const bestKnownRow = statements.find((row) => row.view === ProfitStatementView.BEST_KNOWN);
    const estimateRow = statements.find((row) => row.view === ProfitStatementView.ESTIMATE);
    expect(bestKnownRow?.status).toBe(ProfitStatus.SETTLED);
    expect(bestKnownRow?.reconciliationStatus).toBe(ReconciliationStatus.FULLY_SETTLED);
    expect(bestKnownRow?.netProfit?.toFixed(2)).toBe('191.79');
    expect(issueCodesOf(bestKnownRow?.issues ?? null)).toEqual([]);
    expect(estimateRow?.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(estimateRow?.netProfit).toBeNull();
    expect(issueCodesOf(estimateRow?.issues ?? null)).toEqual([
      ProfitIssueCode.CARRIER_NOT_RECOGNIZED,
    ]);
  });

  it('keeps the best-known view of an unrecognized carrier not computable until its return cargo invoice lands too', async () => {
    // A Trendyol-agreement order whose carrier name we do not recognize, with an accepted
    // return of item A and its outbound cargo invoice. The invoice lifts the forward cause
    // in the best-known view, but the return leg has no line and keeps its own cause: the
    // return shipping must not read as a known zero. Once the return cargo invoice lands,
    // the best-known view computes; the estimate view keeps both causes.
    const tracking = BigInt('7335556666');
    const returnTracking = BigInt('7335557777');
    const parcel = await seedMelontikParcel({ cargoTrackingNumber: tracking });
    await prisma.order.update({
      where: { id: parcel.orderId },
      data: { cargoProviderName: 'Yeni Kargo Marketplace' },
    });
    const claim = await prisma.orderClaim.create({
      data: {
        organizationId: parcel.organizationId,
        storeId: parcel.storeId,
        orderId: parcel.orderId,
        marketplaceClaimId: 'claim-return-a',
        claimDate: new Date(),
        cargoTrackingNumber: returnTracking,
        resolved: false,
      },
    });
    await prisma.orderClaimItem.create({
      data: {
        claimId: claim.id,
        orderItemId: parcel.itemA,
        marketplaceClaimItemId: 'claim-item-a',
        reasonCode: 'DAMAGEDITEM',
        reasonName: 'reason',
        status: 'Accepted',
        acceptedBySeller: true,
        resolved: true,
      },
    });
    await insertFinanceRecord(melontikCargoInvoiceInput(parcel, tracking.toString()));

    const returnCause = {
      code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
      orderItemId: null,
      detail: 'RETURN_CARRIER_NOT_RECOGNIZED',
    };
    const returnShippingSources = async (): Promise<ProfitLineSource[]> => {
      const rows = await prisma.profitLine.findMany({
        where: { orderId: parcel.orderId, type: ProfitLineType.RETURN_SHIPPING },
        select: { source: true },
      });
      return rows.map((row) => row.source);
    };

    const outboundOnly = await recompute(parcel.organizationId, parcel.orderId);
    expect(outboundOnly.changed).toBe(true);
    expect(outboundOnly.bestKnown.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(outboundOnly.bestKnown.netProfit).toBeNull();
    expect(await returnShippingSources()).toEqual([]);
    const blocked = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
    });
    expect(blocked.find((row) => row.view === ProfitStatementView.BEST_KNOWN)?.issues).toEqual([
      returnCause,
    ]);
    expect(
      issueCodesOf(
        blocked.find((row) => row.view === ProfitStatementView.ESTIMATE)?.issues ?? null,
      ),
    ).toEqual([
      ProfitIssueCode.CARRIER_NOT_RECOGNIZED,
      ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
    ]);

    // The return cargo invoice is matched through the claim's cargo tracking number.
    await insertFinanceRecord({
      storeId: parcel.storeId,
      organizationId: parcel.organizationId,
      family: 'CARGO_INVOICE_ITEM',
      transactionType: TRENDYOL_CARGO_RETURN_ITEM_TYPE,
      recordId: 'cargo-return-1',
      parcelUniqueId: returnTracking.toString(),
      invoiceSerial: 'INV2',
      amountGross: '93.05',
      desi: '1',
    });

    const bothInvoiced = await recompute(parcel.organizationId, parcel.orderId);
    expect(bothInvoiced.changed).toBe(true);
    expect(bothInvoiced.bestKnown.status).not.toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(bothInvoiced.bestKnown.netProfit).not.toBeNull();
    expect(await returnShippingSources()).toEqual([ProfitLineSource.CARGO_INVOICE]);
    const computed = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
    });
    expect(computed.find((row) => row.view === ProfitStatementView.BEST_KNOWN)?.issues).toEqual([]);
    const estimateRow = computed.find((row) => row.view === ProfitStatementView.ESTIMATE);
    expect(estimateRow?.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(estimateRow?.issues).toContainEqual(returnCause);
  });

  it('never moves a settled own-tariff order when the own table is cleared or replaced', async () => {
    // PR-6b review focus 1, at the database level. A seller-agreement order of a past,
    // closed business day, priced from own version 1 (in force at its day end) and settled
    // by both payment orders: item A (desi 1) and item B (desi 2) ship together at desi 3,
    // the outbound line is split by their standalone own-tariff prices, and item A is
    // returned (a partial return). Clearing the table (a new empty version) and then
    // replacing it with other prices (another later version, the item prices in another
    // ratio) must leave every persisted amount, allocation share and basis and both
    // statements as they were: the writer finds the same content hash and writes nothing.
    const dayEnd = costDecisionTime(MELONTIK.orderDate);
    const hourMs = 60 * 60 * 1000;
    const returnPackageId = 'pinned-return-pkg';
    const returnPaymentOrderId = 'pinned-return-pay';
    const parcel = await seedMelontikParcel({ sellerInputsFinalAt: dayEnd });
    const base = { storeId: parcel.storeId, organizationId: parcel.organizationId } as const;
    await prisma.order.update({
      where: { id: parcel.orderId },
      data: { usesSellerCargoAgreement: true },
    });
    // Item B weighs 2 desi, so the two items' standalone prices differ. The update is
    // fixture setup, not history (the trigger stamps it now, after the order's day end).
    await prisma.productVariant.update({
      where: { id: parcel.variantB },
      data: { syncedDimensionalWeight: '2' },
    });
    await clearSellerInputHistory(parcel.organizationId);
    await createOwnTariffVersion({
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      version: 1,
      effectiveFrom: new Date(dayEnd.getTime() - hourMs),
      rows: [
        { desi: 1, priceNet: '20.00' },
        { desi: 2, priceNet: '30.00' },
        { desi: 3, priceNet: '45.00' },
      ],
    });
    const claim = await prisma.orderClaim.create({
      data: {
        organizationId: parcel.organizationId,
        storeId: parcel.storeId,
        orderId: parcel.orderId,
        marketplaceClaimId: 'claim-pinned-a',
        claimDate: new Date(),
        resolved: false,
        orderShipmentPackageId: returnPackageId,
      },
    });
    await prisma.orderClaimItem.create({
      data: {
        claimId: claim.id,
        orderItemId: parcel.itemA,
        marketplaceClaimItemId: 'claim-item-pinned-a',
        reasonCode: 'DAMAGEDITEM',
        reasonName: 'reason',
        status: 'Accepted',
        acceptedBySeller: true,
        resolved: true,
      },
    });
    for (const record of melontikSaleCycleRecordInputs(parcel)) {
      await insertFinanceRecord(record);
    }
    await insertFinanceRecord({
      ...base,
      family: 'SETTLEMENT',
      transactionType: 'Return',
      recordId: 'pinned-return-a',
      shipmentPackageId: returnPackageId,
      barcode: MELONTIK.items.a.barcode,
      debt: MELONTIK.items.a.saleGross,
      commissionAmount: '93.34',
      paymentOrderId: returnPaymentOrderId,
    });
    await insertFinanceRecord({
      ...base,
      family: 'OTHER_FINANCIAL',
      transactionType: 'PaymentOrder',
      recordId: 'pinned-return-po',
      paymentOrderId: returnPaymentOrderId,
    });

    const first = await recompute(parcel.organizationId, parcel.orderId);
    expect(first.changed).toBe(true);
    expect(first.bestKnown.status).toBe(ProfitStatus.SETTLED);
    const before = await readPersistedProfit(parcel.orderId);

    // The before state is the priced, settled order the rest of the test pins.
    const outboundEstimate = requirePersistedLine(
      before.lines,
      ProfitLineType.SHIPPING,
      ProfitLineCertainty.ESTIMATE,
    );
    // Desi 3 -> 45.00 net x 1.20 VAT = 54.00 gross, from own version 1.
    expect(outboundEstimate.amountGross).toBe('54.00');
    expect(outboundEstimate.inputs).toMatchObject({
      tariffKind: 'OWN',
      ownTariffVersion: '1',
      desiKey: '3',
      priceNet: '45.00',
    });
    // Standalone weights 24.00 (A, desi 1) and 36.00 (B, desi 2): 21.60 / 32.40, never
    // the sale share (about 30.43 / 23.57).
    expect(outboundEstimate.allocations).toEqual(
      [
        {
          orderItemId: parcel.itemA,
          amountGross: '21.60',
          amountVat: '3.60',
          basis: ProfitAllocationBasis.STANDALONE_AMOUNT,
        },
        {
          orderItemId: parcel.itemB,
          amountGross: '32.40',
          amountVat: '5.40',
          basis: ProfitAllocationBasis.STANDALONE_AMOUNT,
        },
      ].sort((a, b) => compareKeys(a.orderItemId, b.orderItemId)),
    );
    const outboundActual = requirePersistedLine(
      before.lines,
      ProfitLineType.SHIPPING,
      ProfitLineCertainty.ACTUAL,
    );
    expect(outboundActual.source).toBe(ProfitLineSource.MARKETPLACE_RECORD);
    expect(outboundActual.amountGross).toBe('54.00');
    expect(outboundActual.inputs).toMatchObject({
      ownTariffVersion: '1',
      confirmedBy: `payment-order:${MELONTIK.paymentOrderId}`,
    });
    const returnEstimate = requirePersistedLine(
      before.lines,
      ProfitLineType.RETURN_SHIPPING,
      ProfitLineCertainty.ESTIMATE,
    );
    // Item A's desi 1 -> 20.00 net x 1.20 VAT = 24.00 gross, from own version 1.
    expect(returnEstimate.amountGross).toBe('24.00');
    expect(returnEstimate.inputs).toMatchObject({ ownTariffVersion: '1', desiKey: '1' });
    const returnActual = requirePersistedLine(
      before.lines,
      ProfitLineType.RETURN_SHIPPING,
      ProfitLineCertainty.ACTUAL,
    );
    expect(returnActual.source).toBe(ProfitLineSource.MARKETPLACE_RECORD);
    expect(returnActual.amountGross).toBe('24.00');
    expect(returnActual.inputs).toMatchObject({
      confirmedBy: `payment-order:${returnPaymentOrderId}`,
    });
    const bestKnownBefore = before.statements.find(
      (statement) => statement.view === ProfitStatementView.BEST_KNOWN,
    );
    expect(bestKnownBefore?.status).toBe(ProfitStatus.SETTLED);
    expect(bestKnownBefore?.reconciliationStatus).toBe(ReconciliationStatus.FULLY_SETTLED);
    expect(bestKnownBefore?.issues).toEqual([]);
    expect(before.statements).toHaveLength(2);

    // The seller clears the table: a later, empty version.
    await createOwnTariffVersion({
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      version: 2,
      effectiveFrom: new Date(dayEnd.getTime() + hourMs),
      rows: [],
    });
    const afterClear = await recompute(parcel.organizationId, parcel.orderId);
    expect(afterClear.changed).toBe(false);
    expect(await readPersistedProfit(parcel.orderId)).toEqual(before);

    // The seller uploads other prices: every desi priced, item A now dearer than item B.
    await createOwnTariffVersion({
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      version: 3,
      effectiveFrom: new Date(dayEnd.getTime() + 2 * hourMs),
      rows: [
        { desi: 1, priceNet: '50.00' },
        { desi: 2, priceNet: '10.00' },
        { desi: 3, priceNet: '99.00' },
      ],
    });
    const afterReplace = await recompute(parcel.organizationId, parcel.orderId);
    expect(afterReplace.changed).toBe(false);
    expect(await readPersistedProfit(parcel.orderId)).toEqual(before);
  });

  it('computes the best-known view of a shipping leg past the tariff once its cargo invoice lands', async () => {
    // Both items weigh 5 desi, so the 10-desi parcel is past the carrier's last desi row
    // (2) and the shipping estimate is unavailable. The desi is set before the first
    // recompute because the order snapshot is taken then. The cargo invoice lifts the
    // outbound cause in the best-known view only.
    const tracking = BigInt('7335554444');
    const parcel = await seedMelontikParcel({ cargoTrackingNumber: tracking });
    await prisma.productVariant.updateMany({
      where: { id: { in: [parcel.variantA, parcel.variantB] } },
      data: { syncedDimensionalWeight: '5' },
    });
    // Fixture setup, not history: both variants weighed 5 desi on the order's day.
    await clearSellerInputHistory(parcel.organizationId);
    for (const record of melontikSaleCycleRecordInputs(parcel)) {
      await insertFinanceRecord(record);
    }
    await insertFinanceRecord(melontikCargoInvoiceInput(parcel, tracking.toString()));

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);
    expect(result.bestKnown.status).toBe(ProfitStatus.SETTLED);
    expect(result.bestKnown.netProfit?.toFixed(2)).toBe('191.79');

    const bestKnown = await prisma.orderProfitStatement.findFirst({
      where: { orderId: parcel.orderId, view: ProfitStatementView.BEST_KNOWN },
    });
    expect(bestKnown?.issues).toEqual([]);
    const estimate = await prisma.orderProfitStatement.findFirst({
      where: { orderId: parcel.orderId, view: ProfitStatementView.ESTIMATE },
    });
    expect(estimate?.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(estimate?.issues).toEqual([
      {
        code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
        orderItemId: null,
        detail: 'DESI_OVERFLOW',
      },
    ]);
  });

  it('writes a cancelled parcel without any records as CANCELLED with no lines', async () => {
    // A cancelled parcel with no finance records has no estimate lines and no actual
    // lines, so the writer persists zero profit lines and zero allocations. This
    // guards the empty-createMany path: lineRows is [] and must be skipped.
    const parcel = await seedMelontikParcel({ status: 'CANCELLED' });

    const first = await recompute(parcel.organizationId, parcel.orderId);
    expect(first.changed).toBe(true);
    expect(first.bestKnown.status).toBe(ProfitStatus.CANCELLED);

    expect(await prisma.profitLine.count({ where: { orderId: parcel.orderId } })).toBe(0);
    expect(
      await prisma.profitLineAllocation.count({ where: { organizationId: parcel.organizationId } }),
    ).toBe(0);

    const statements = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
    });
    expect(statements).toHaveLength(2);
    expect(statements.every((statement) => statement.status === ProfitStatus.CANCELLED)).toBe(true);

    // A second identical run finds both statement views already carry this content
    // hash and writes nothing.
    const second = await recompute(parcel.organizationId, parcel.orderId);
    expect(second.changed).toBe(false);
  });

  it('refuses another organization and writes nothing', async () => {
    const parcel = await seedMelontikParcel();

    await expect(recompute(randomUUID(), parcel.orderId)).rejects.toBeInstanceOf(
      ParcelNotFoundError,
    );

    expect(await prisma.profitLine.count()).toBe(0);
    expect(await prisma.profitLineAllocation.count()).toBe(0);
    expect(await prisma.orderProfitStatement.count()).toBe(0);
  });

  it('writes an excluded order as EXCLUDED', async () => {
    const parcel = await seedMelontikParcel();
    // The pair-check constraint wants both exclusion columns set together; while
    // the stamp is present the engine writes the order as EXCLUDED.
    await prisma.order.update({
      where: { id: parcel.orderId },
      data: { profitExcludedAt: new Date(), profitExclusionReason: 'COST_DEADLINE_MISSED' },
    });

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);
    expect(result.bestKnown.status).toBe(ProfitStatus.EXCLUDED);
    expect(result.bestKnown.netProfit).toBeNull();

    const statements = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
    });
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement.status).toBe(ProfitStatus.EXCLUDED);
      // An excluded order carries no net profit and no margins in either view...
      expect(statement.netProfit).toBeNull();
      expect(statement.saleMarginPct).toBeNull();
      expect(statement.costMarkupPct).toBeNull();
      // ...while its revenue still counts.
      expect(new Decimal(statement.saleGross.toString()).gt(0)).toBe(true);
    }

    // The lines are still written for an excluded order.
    expect(await prisma.profitLine.count({ where: { orderId: parcel.orderId } })).toBeGreaterThan(
      0,
    );
  });

  it('keeps an excluded order out of profit after its cost arrives', async () => {
    const parcel = await seedMelontikParcel();
    // Start from an excluded order whose variants carry no cost at all: drop every
    // cost profile link, then stamp the exclusion.
    await prisma.productVariantCostProfile.deleteMany({
      where: { organizationId: parcel.organizationId },
    });
    // Fixture setup, not history: no variant had a link on the order's day.
    await clearSellerInputHistory(parcel.organizationId);
    await prisma.order.update({
      where: { id: parcel.orderId },
      data: { profitExcludedAt: new Date(), profitExclusionReason: 'COST_DEADLINE_MISSED' },
    });

    const first = await recompute(parcel.organizationId, parcel.orderId);
    expect(first.changed).toBe(true);
    expect(first.bestKnown.status).toBe(ProfitStatus.EXCLUDED);
    expect(first.bestKnown.netProfit).toBeNull();

    // A cost profile (with a version) is attached to each variant after the fact and
    // the order is recomputed. The cost lines now exist, but the excluded order still
    // carries no net profit and no margins -- its cost never enters a profit figure.
    await attachCostProfile({
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      productVariantId: parcel.variantA,
      amountGross: MELONTIK.items.a.costGross,
      vatRate: MELONTIK.costVatRate,
    });
    await attachCostProfile({
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      productVariantId: parcel.variantB,
      amountGross: MELONTIK.items.b.costGross,
      vatRate: MELONTIK.costVatRate,
    });

    const second = await recompute(parcel.organizationId, parcel.orderId);
    expect(second.changed).toBe(true);
    expect(second.bestKnown.status).toBe(ProfitStatus.EXCLUDED);
    expect(second.bestKnown.netProfit).toBeNull();

    const statements = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
    });
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement.status).toBe(ProfitStatus.EXCLUDED);
      expect(statement.netProfit).toBeNull();
      expect(statement.saleMarginPct).toBeNull();
      expect(statement.costMarkupPct).toBeNull();
      expect(new Decimal(statement.saleGross.toString()).gt(0)).toBe(true);
    }

    // The freshly attached cost is present on the parcel as cost lines.
    expect(
      await prisma.profitLine.count({
        where: { orderId: parcel.orderId, type: ProfitLineType.COST_COGS },
      }),
    ).toBeGreaterThan(0);
  });

  it('writes a not-computable order with a null net profit and null ratios', async () => {
    const parcel = await seedMelontikParcel();
    // Drop every cost profile link so each item has no cost: a blocking MISSING_COST.
    await prisma.productVariantCostProfile.deleteMany({
      where: { organizationId: parcel.organizationId },
    });
    // Fixture setup, not history: no variant had a link on the order's day.
    await clearSellerInputHistory(parcel.organizationId);

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);
    expect(result.bestKnown.status).toBe(ProfitStatus.NOT_COMPUTABLE);
    expect(result.bestKnown.netProfit).toBeNull();

    const statements = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
    });
    expect(statements).toHaveLength(2);
    for (const statement of statements) {
      expect(statement.status).toBe(ProfitStatus.NOT_COMPUTABLE);
      expect(statement.netProfit).toBeNull();
      expect(statement.saleMarginPct).toBeNull();
      expect(statement.costMarkupPct).toBeNull();
      expect(issueCodesOf(statement.issues)).toContain(ProfitIssueCode.MISSING_COST);
    }
  });

  it('allocates only parcel-level lines', async () => {
    const parcel = await seedMelontikParcel();
    await recompute(parcel.organizationId, parcel.orderId);

    const lines = await prisma.profitLine.findMany({ where: { orderId: parcel.orderId } });
    const linesById = new Map(lines.map((line) => [line.id, line]));
    const allocations = await prisma.profitLineAllocation.findMany({
      where: { organizationId: parcel.organizationId },
    });

    // No allocation points at an item-level line.
    for (const allocation of allocations) {
      const parent = linesById.get(allocation.profitLineId);
      if (parent === undefined) {
        throw new Error('allocation points at a line of another parcel');
      }
      expect(parent.level).toBe(ProfitLineLevel.PARCEL);
    }

    // Every parcel-level line has allocations whose gross and VAT sum back to it.
    const parcelLines = lines.filter((line) => line.level === ProfitLineLevel.PARCEL);
    expect(parcelLines.length).toBeGreaterThan(0);
    for (const parcelLine of parcelLines) {
      const shares = allocations.filter((share) => share.profitLineId === parcelLine.id);
      expect(shares.length).toBeGreaterThan(0);
      const grossSum = shares.reduce(
        (sum, share) => sum.add(new Decimal(share.amountGross.toString())),
        new Decimal(0),
      );
      const vatSum = shares.reduce(
        (sum, share) => sum.add(new Decimal(share.amountVat.toString())),
        new Decimal(0),
      );
      expect(grossSum.toFixed(2)).toBe(new Decimal(parcelLine.amountGross.toString()).toFixed(2));
      expect(vatSum.toFixed(2)).toBe(new Decimal(parcelLine.amountVat.toString()).toFixed(2));
    }
  });

  it('leaves an existing parcel untouched when called with another organization', async () => {
    const parcel = await seedMelontikParcel();
    await recompute(parcel.organizationId, parcel.orderId);

    const linesBefore = await prisma.profitLine.findMany({
      where: { orderId: parcel.orderId },
      orderBy: { id: 'asc' },
    });
    const allocationsBefore = await prisma.profitLineAllocation.findMany({
      where: { organizationId: parcel.organizationId },
      orderBy: { id: 'asc' },
    });
    const statementsBefore = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
      orderBy: { view: 'asc' },
    });

    await expect(recompute(randomUUID(), parcel.orderId)).rejects.toBeInstanceOf(
      ParcelNotFoundError,
    );

    const linesAfter = await prisma.profitLine.findMany({
      where: { orderId: parcel.orderId },
      orderBy: { id: 'asc' },
    });
    const allocationsAfter = await prisma.profitLineAllocation.findMany({
      where: { organizationId: parcel.organizationId },
      orderBy: { id: 'asc' },
    });
    const statementsAfter = await prisma.orderProfitStatement.findMany({
      where: { orderId: parcel.orderId },
      orderBy: { view: 'asc' },
    });

    // Same ids and same values across all three tables: the cross-org call wrote nothing.
    expect(linesAfter).toEqual(linesBefore);
    expect(allocationsAfter).toEqual(allocationsBefore);
    expect(statementsAfter).toEqual(statementsBefore);
  });

  it('round-trips vat_rate_pct at its stored precision', async () => {
    const parcel = await seedMelontikParcel();
    await recompute(parcel.organizationId, parcel.orderId);

    const cost = await prisma.profitLine.findFirst({
      where: {
        orderId: parcel.orderId,
        orderItemId: parcel.itemA,
        type: ProfitLineType.COST_COGS,
      },
    });
    if (cost === null) {
      throw new Error('expected a COST_COGS line for item A');
    }

    // vat_rate_pct is numeric(7,4): the melontik cost VAT rate (10%) keeps its decimals.
    expect(cost.vatRatePct).not.toBeNull();
    expect(new Decimal(String(cost.vatRatePct)).toFixed(4)).toBe('10.0000');
  });

  it('stores the exact result of the highest cost amount and link quantity on a small sale', async () => {
    const parcel = await seedMelontikParcel();
    const quantity = 2;
    await overrideItemA(parcel, {
      saleGross: '9.90',
      quantity,
      costAmountGross: COST_AMOUNT_GROSS_MAX,
      linkQuantity: MAX_COST_LINK_QUANTITY,
    });

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);
    expect(result.bestKnown.status).toBe(ProfitStatus.ESTIMATED);

    const stored = await readProfitNumbers(parcel);
    expect(stored.statements).toHaveLength(2);
    expect(stored.allocations.length).toBeGreaterThan(0);
    expect(stored).toEqual(await computeProfitNumbers(parcel));

    // The cost worked out by hand: amount x link quantity x ordered quantity.
    const costGross = new Decimal(COST_AMOUNT_GROSS_MAX).mul(MAX_COST_LINK_QUANTITY).mul(quantity);
    const vatRate = new Decimal(MELONTIK.costVatRate);
    const costVat = roundMoney(costGross.mul(vatRate).div(vatRate.add(100)));
    expect(costGross.toFixed(2)).toBe('199979999999800.02');
    expect(stored.lines).toContain(
      [
        ProfitLineType.COST_COGS,
        ProfitLineCertainty.ACTUAL,
        parcel.itemA,
        costGross.toFixed(2),
        costVat.toFixed(2),
      ].join('|'),
    );
    for (const statement of stored.statements) {
      expect(statement.costGross).toBe(costGross.add(MELONTIK.items.b.costGross).toFixed(2));
      expect(statement.saleMarginPct).toBe(percentOf(statement.netProfit, statement.saleGross));
      expect(statement.costMarkupPct).toBe(percentOf(statement.netProfit, statement.costGross));
    }
  });

  it('stores the exact cost markup of the highest sale on a one-kurus cost', async () => {
    const parcel = await seedMelontikParcel();
    await overrideItemA(parcel, {
      saleGross: '9999999999.99',
      quantity: 1,
      costAmountGross: '0.01',
      linkQuantity: 1,
    });
    // Item B costs nothing: a zero purchase cost counts as entered and writes a line of 0.00.
    await prisma.productVariantCostProfile.deleteMany({
      where: { organizationId: parcel.organizationId, productVariantId: parcel.variantB },
    });
    await clearSellerInputHistory(parcel.organizationId);
    await attachCostProfile({
      organizationId: parcel.organizationId,
      storeId: parcel.storeId,
      productVariantId: parcel.variantB,
      amountGross: '0',
      vatRate: MELONTIK.costVatRate,
    });

    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.changed).toBe(true);
    expect(result.bestKnown.status).toBe(ProfitStatus.ESTIMATED);

    const stored = await readProfitNumbers(parcel);
    expect(stored.statements).toHaveLength(2);
    expect(stored).toEqual(await computeProfitNumbers(parcel));
    for (const statement of stored.statements) {
      expect(statement.costGross).toBe('0.01');
      expect(statement.costMarkupPct).toBe(percentOf(statement.netProfit, statement.costGross));
    }
  });

  it('waits for a parcel lock held by another transaction', async () => {
    const parcel = await seedMelontikParcel();
    const expectedLineCount = await estimateLineCount(parcel.organizationId, parcel.orderId);

    const held = deferred<void>();
    const releaseGate = deferred<void>();

    // Transaction H grabs the parcel lock, signals, then parks on releaseGate: it
    // keeps the advisory lock for exactly as long as the test holds the gate shut.
    const holder = prisma.$transaction(
      async (tx) => {
        await acquireParcelProfitLock(tx, parcel.orderId);
        held.resolve();
        await releaseGate.promise;
      },
      { maxWait: 15000, timeout: 30000 },
    );

    let writer: Promise<RecomputeParcelResult> | undefined;
    try {
      await held.promise;

      // Writer W is a full recompute in its own transaction. It must block on the
      // advisory lock that H holds before it can touch the parcel.
      let writerSettled = false;
      writer = recompute(parcel.organizationId, parcel.orderId);
      // Observe settlement and swallow any rejection here, so a writer failure can
      // never surface as an unhandled rejection; the real result is awaited below.
      void writer.then(
        () => {
          writerSettled = true;
        },
        () => {
          writerSettled = true;
        },
      );

      // Prove W is parked on an advisory lock, polling pg_locks from the plain client
      // (outside both transactions). Without the lock in recomputeParcelProfit, W
      // never waits: it settles early (breaking the loop) or the 10s window elapses,
      // and the throw below fails the test deterministically.
      const deadline = Date.now() + 10000;
      let sawWaiting = false;
      while (Date.now() < deadline && !writerSettled) {
        const rows = await prisma.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting
          FROM pg_locks
          WHERE locktype = 'advisory' AND NOT granted`;
        if ((rows[0]?.waiting ?? 0) >= 1) {
          sawWaiting = true;
          break;
        }
        await delay(50);
      }

      if (!sawWaiting) {
        throw new Error(
          `writer never blocked on an advisory lock (writerSettled=${String(writerSettled)}): ` +
            'the parcel lock is not serializing writers of the same parcel',
        );
      }
      // While H still holds the lock, W cannot have finished.
      expect(writerSettled).toBe(false);

      // Release H; it commits and drops the lock, then W wins it and completes.
      releaseGate.resolve();
      await holder;

      const result = await writer;
      expect(result.changed).toBe(true);
      expect(await prisma.profitLine.count({ where: { orderId: parcel.orderId } })).toBe(
        expectedLineCount,
      );
      expect(await prisma.orderProfitStatement.count({ where: { orderId: parcel.orderId } })).toBe(
        2,
      );
    } finally {
      // Always open the gate and drain both transactions, so a failed assertion
      // never leaks the held lock or hangs the suite on a pending transaction.
      releaseGate.resolve();
      await holder.catch(() => undefined);
      if (writer !== undefined) {
        await writer.catch(() => undefined);
      }
    }
    // Above the 10s poll window, so a mutant without the lock fails with the clear
    // message from the throw, not a generic vitest timeout.
  }, 20000);

  it('serializes two concurrent recomputes of the same parcel', async () => {
    const parcel = await seedMelontikParcel();
    const expectedLineCount = await estimateLineCount(parcel.organizationId, parcel.orderId);

    // Smoke test only. The advisory lock itself is pinned by the deterministic
    // 'waits for a parcel lock held by another transaction' test above; here we just
    // fire two recomputes at once and assert the end state is consistent -- exactly
    // one of them wrote, and the parcel carries a single set of rows, not two.
    const [first, second] = await Promise.all([
      recompute(parcel.organizationId, parcel.orderId),
      recompute(parcel.organizationId, parcel.orderId),
    ]);

    const changes = [first.changed, second.changed];
    expect(changes.filter((changed) => changed === true)).toHaveLength(1);
    expect(changes.filter((changed) => changed === false)).toHaveLength(1);

    expect(await prisma.profitLine.count({ where: { orderId: parcel.orderId } })).toBe(
      expectedLineCount,
    );
    expect(await prisma.orderProfitStatement.count({ where: { orderId: parcel.orderId } })).toBe(2);
  });
});

describe('recomputeParcelProfit with an extra expense', () => {
  // The melontik order's business day starts at the cutover set from its own date and ends
  // exactly at the cutover set from the next day (the old rule).
  const NEXT_DAY = new Date(MELONTIK.orderDate.getTime() + 24 * 60 * 60 * 1000);
  /** Item A 233.00 x 5 and item B 165.00: the order's cost without the extra expense. */
  const PURCHASE_COST = '1330.00';
  /** The same with 4.00 charged once. */
  const COST_WITH_ONE_EXPENSE = '1334.00';

  beforeAll(async () => {
    await ensureDbReachable();
  });

  beforeEach(async () => {
    await truncateAll();
  });

  /** The cost figures of both stored statement views, in view order. */
  async function readCosts(orderId: string): Promise<
    {
      readonly costGross: string;
      readonly netProfit: string | null;
      readonly costMarkupPct: string | null;
    }[]
  > {
    const rows = await prisma.orderProfitStatement.findMany({
      where: { orderId },
      orderBy: { view: 'asc' },
      select: { costGross: true, netProfit: true, costMarkupPct: true },
    });
    return rows.map((row) => ({
      costGross: row.costGross.toFixed(2),
      netProfit: row.netProfit?.toFixed(2) ?? null,
      costMarkupPct: row.costMarkupPct?.toFixed(2) ?? null,
    }));
  }

  /** The stored lines the extra expense wrote, whichever way it was charged. */
  async function readExpenseLines(orderId: string): Promise<readonly PersistedLine[]> {
    const { lines } = await readPersistedProfit(orderId);
    return lines.filter(
      (line) =>
        line.type === ProfitLineType.SELLER_ORDER_EXPENSE ||
        line.type === ProfitLineType.COST_OTHER,
    );
  }

  /** The stored cost return lines, the largest first. */
  async function readCostReturns(orderId: string): Promise<readonly PersistedLine[]> {
    const { lines } = await readPersistedProfit(orderId);
    return lines
      .filter((line) => line.type === ProfitLineType.COST_RETURN)
      .sort((a, b) => new Decimal(b.amountGross).cmp(a.amountGross));
  }

  /** A line's shares as [gross, VAT], in item id order. */
  function sharesOf(line: PersistedLine | undefined): string[][] {
    return (line?.allocations ?? []).map((share) => [share.amountGross, share.amountVat]);
  }

  it('writes one parcel line with two equal shares', async () => {
    await perOrderExpenseRuleFrom(MELONTIK.orderDate);
    const parcel = await seedMelontikParcel();
    await sellFiveUnitsOfItemA(parcel);
    await recompute(parcel.organizationId, parcel.orderId);
    const costsBefore = await readCosts(parcel.orderId);
    expect(costsBefore.map((row) => row.costGross)).toEqual([PURCHASE_COST, PURCHASE_COST]);

    const profileId = await attachSharedExtraExpense(parcel, CostChargeBasis.PER_ORDER);
    const result = await recompute(parcel.organizationId, parcel.orderId);
    expect(result.bestKnown.status).toBe(ProfitStatus.ESTIMATED);

    const lines = await readExpenseLines(parcel.orderId);
    expect(lines).toHaveLength(1);
    const line = lines[0];
    expect(line).toMatchObject({
      type: ProfitLineType.SELLER_ORDER_EXPENSE,
      orderItemId: null,
      amountGross: '4.00',
      amountVat: '0.67',
      inputs: { profileId, chargeBasis: CostChargeBasis.PER_ORDER },
    });
    expect(sharesOf(line)).toEqual([
      ['2.00', '0.34'],
      ['2.00', '0.33'],
    ]);
    expect(line?.allocations.map((share) => share.basis)).toEqual([
      ProfitAllocationBasis.EQUAL,
      ProfitAllocationBasis.EQUAL,
    ]);
    expect(line?.allocations.map((share) => share.orderItemId)).toEqual(
      [parcel.itemA, parcel.itemB].sort(),
    );

    const costsAfter = await readCosts(parcel.orderId);
    expect(costsAfter.map((row) => row.costGross)).toEqual([
      COST_WITH_ONE_EXPENSE,
      COST_WITH_ONE_EXPENSE,
    ]);
    // The store lets a negative net VAT count, so the profit falls by 4.00 less its 0.67 VAT.
    costsAfter.forEach(({ netProfit }, index) => {
      const before = costsBefore[index]?.netProfit ?? 'NaN';
      expect(new Decimal(before).sub(netProfit ?? 'NaN').toFixed(2)).toBe('3.33');
    });
  });

  it('three items share 4.00 as 1.34, 1.33, 1.33, and the VAT as 0.23, 0.22, 0.22', async () => {
    await perOrderExpenseRuleFrom(MELONTIK.orderDate);
    const parcel = await seedMelontikParcel();
    await sellFiveUnitsOfItemA(parcel);
    // A second order line of product B: three order items, two products.
    await prisma.orderItem.create({
      data: {
        orderId: parcel.orderId,
        organizationId: parcel.organizationId,
        productVariantId: parcel.variantB,
        quantity: 1,
        barcode: MELONTIK.items.b.barcode,
        lineListGross: MELONTIK.items.b.saleGross,
        lineSaleGross: MELONTIK.items.b.saleGross,
        lineSellerDiscountGross: '0',
        saleVatRate: MELONTIK.items.b.saleVatRate,
        orderCommissionRatePct: MELONTIK.items.b.commissionRate,
      },
    });
    await attachSharedExtraExpense(parcel, CostChargeBasis.PER_ORDER);

    await recompute(parcel.organizationId, parcel.orderId);

    const lines = await readExpenseLines(parcel.orderId);
    expect(lines.map((line) => [line.type, line.amountGross, line.amountVat])).toEqual([
      [ProfitLineType.SELLER_ORDER_EXPENSE, '4.00', '0.67'],
    ]);
    expect(sharesOf(lines[0])).toEqual([
      ['1.34', '0.23'],
      ['1.33', '0.22'],
      ['1.33', '0.22'],
    ]);
  });

  it('two packages of one order number carry it each', async () => {
    await perOrderExpenseRuleFrom(MELONTIK.orderDate);
    const parcel = await seedMelontikParcel();
    await sellFiveUnitsOfItemA(parcel);
    await attachSharedExtraExpense(parcel, CostChargeBasis.PER_ORDER);
    const secondPackageId = await seedUncapturedTwin(parcel);
    await prisma.order.updateMany({
      where: {
        organizationId: parcel.organizationId,
        id: { in: [parcel.orderId, secondPackageId] },
      },
      data: { platformOrderNumber: 'ORDER-IN-TWO-PACKAGES' },
    });

    for (const orderId of [parcel.orderId, secondPackageId]) {
      await recompute(parcel.organizationId, orderId);

      const lines = await readExpenseLines(orderId);
      expect(lines.map((line) => [line.type, line.amountGross, line.amountVat])).toEqual([
        [ProfitLineType.SELLER_ORDER_EXPENSE, '4.00', '0.67'],
      ]);
      expect((await readCosts(orderId)).map((row) => row.costGross)).toEqual([
        COST_WITH_ONE_EXPENSE,
        COST_WITH_ONE_EXPENSE,
      ]);
    }
  });

  it('an order of the day before the cutover is charged per unit', async () => {
    await perOrderExpenseRuleFrom(NEXT_DAY);
    const parcel = await seedMelontikParcel();
    await sellFiveUnitsOfItemA(parcel);
    await attachSharedExtraExpense(parcel, CostChargeBasis.PER_ORDER);

    await recompute(parcel.organizationId, parcel.orderId);

    const lines = await readExpenseLines(parcel.orderId);
    expect(lines).toHaveLength(2);
    expect(lines.every((line) => line.type === ProfitLineType.COST_OTHER)).toBe(true);
    // 24.00 in two item lines, each recorded as charged per unit.
    const byItem = new Map(lines.map((line) => [line.orderItemId, line]));
    expect(byItem.get(parcel.itemA)).toMatchObject({
      amountGross: '20.00',
      amountVat: '3.33',
      inputs: { chargeBasis: CostChargeBasis.PER_UNIT },
      allocations: [],
    });
    expect(byItem.get(parcel.itemB)).toMatchObject({
      amountGross: '4.00',
      amountVat: '0.67',
      inputs: { chargeBasis: CostChargeBasis.PER_UNIT },
      allocations: [],
    });
    expect((await readCosts(parcel.orderId)).map((row) => row.costGross)).toEqual([
      '1354.00',
      '1354.00',
    ]);
  });

  it('a return leaves the parcel line and its shares as they were', async () => {
    await perOrderExpenseRuleFrom(MELONTIK.orderDate);
    const parcel = await seedMelontikParcel();
    await sellFiveUnitsOfItemA(parcel);
    await attachSharedExtraExpense(parcel, CostChargeBasis.PER_ORDER);
    await recompute(parcel.organizationId, parcel.orderId);
    const before = await readExpenseLines(parcel.orderId);
    expect(before).toHaveLength(1);
    expect(sharesOf(before[0])).toHaveLength(2);

    // Two of item A's five units come back: 2 x 233.00 of purchase cost, nothing of the bag.
    await acceptReturn(parcel, parcel.itemA, 2);
    await recompute(parcel.organizationId, parcel.orderId);
    expect(await readExpenseLines(parcel.orderId)).toEqual(before);
    expect((await readCosts(parcel.orderId)).map((row) => row.costGross)).toEqual([
      '868.00',
      '868.00',
    ]);

    // Then everything else: only the expense is left of the cost, and no return on cost.
    await acceptReturn(parcel, parcel.itemA, 3);
    await acceptReturn(parcel, parcel.itemB, 1);
    await recompute(parcel.organizationId, parcel.orderId);
    expect(await readExpenseLines(parcel.orderId)).toEqual(before);
    const left = await readCosts(parcel.orderId);
    expect(left.map((row) => row.costGross)).toEqual(['4.00', '4.00']);
    for (const row of left) {
      expect(row.netProfit).not.toBeNull();
      expect(row.costMarkupPct).toBeNull();
    }
  });

  // The expense is charged per unit from here on: 20.00 on item A's five units and 4.00 on
  // item B, 1354.00 of cost in all. Two of item A's five units come back first (466.00 of
  // purchase cost, 8.00 of the expense), then everything else.
  it('a return on an order of the cutover day takes back only the purchase cost, and no return on cost when everything came back', async () => {
    await returnRuleFrom(MELONTIK.orderDate);
    const parcel = await seedMelontikParcel();
    await sellFiveUnitsOfItemA(parcel);
    await attachSharedExtraExpense(parcel, CostChargeBasis.PER_UNIT);
    await recompute(parcel.organizationId, parcel.orderId);
    const expenseBefore = await readExpenseLines(parcel.orderId);
    expect(expenseBefore).toHaveLength(2);

    await acceptReturn(parcel, parcel.itemA, 2);
    await recompute(parcel.organizationId, parcel.orderId);

    const returned = await readCostReturns(parcel.orderId);
    expect(returned).toHaveLength(1);
    expect(returned[0]).toMatchObject({
      orderItemId: parcel.itemA,
      amountGross: '466.00',
      amountVat: '42.36',
      inputs: { returnOf: ProfitLineType.COST_COGS },
    });
    expect(await readExpenseLines(parcel.orderId)).toEqual(expenseBefore);
    const partly = await readCosts(parcel.orderId);
    expect(partly.map((row) => row.costGross)).toEqual(['888.00', '888.00']);
    for (const row of partly) {
      expect(row.costMarkupPct).not.toBeNull();
    }

    // Only the expense is left of the cost, all of it on units that came back.
    await acceptReturn(parcel, parcel.itemA, 3);
    await acceptReturn(parcel, parcel.itemB, 1);
    await recompute(parcel.organizationId, parcel.orderId);
    expect(await readExpenseLines(parcel.orderId)).toEqual(expenseBefore);
    const left = await readCosts(parcel.orderId);
    expect(left.map((row) => row.costGross)).toEqual(['24.00', '24.00']);
    for (const row of left) {
      expect(row.netProfit).not.toBeNull();
      expect(row.costMarkupPct).toBeNull();
    }
  });

  it('an order of the day before the cutover takes back every cost line, also when its return is accepted after the cutover', async () => {
    await returnRuleFrom(NEXT_DAY);
    const parcel = await seedMelontikParcel();
    await sellFiveUnitsOfItemA(parcel);
    await attachSharedExtraExpense(parcel, CostChargeBasis.PER_UNIT);

    // `acceptReturn` claims the units now, long after the cutover day.
    await acceptReturn(parcel, parcel.itemA, 2);
    await recompute(parcel.organizationId, parcel.orderId);

    const returned = await readCostReturns(parcel.orderId);
    expect(
      returned.map((line) => [line.orderItemId, line.amountGross, line.amountVat, line.inputs]),
    ).toEqual([
      [parcel.itemA, '466.00', '42.36', { returnOf: ProfitLineType.COST_COGS }],
      [parcel.itemA, '8.00', '1.33', { returnOf: ProfitLineType.COST_OTHER }],
    ]);
    expect((await readCosts(parcel.orderId)).map((row) => row.costGross)).toEqual([
      '880.00',
      '880.00',
    ]);

    await acceptReturn(parcel, parcel.itemA, 3);
    await acceptReturn(parcel, parcel.itemB, 1);
    await recompute(parcel.organizationId, parcel.orderId);
    const left = await readCosts(parcel.orderId);
    expect(left.map((row) => row.costGross)).toEqual(['0.00', '0.00']);
    for (const row of left) {
      expect(row.netProfit).not.toBeNull();
      expect(row.costMarkupPct).toBeNull();
    }
  });
});
