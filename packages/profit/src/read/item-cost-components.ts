import { Decimal } from 'decimal.js';
import { ProfitLineType } from '@pazarsync/db/enums';

import { compareText } from '../core/compare-text';
import { type ProfitIssue } from '../core/profit-issue';
import { type ProfitLine, type ProfitLineInputs } from '../core/profit-line';
import { isLinkQuantity } from '../core/seller-costs/cost-pins';
import { hasMissingCost } from './item-profit-values';

const ZERO = new Decimal(0);

/** A quantity as a cost line records it: decimal digits only. */
const WHOLE_NUMBER = /^\d+$/;

/** A money amount as a cost line records it: two decimals, never negative. */
const TWO_DECIMAL_AMOUNT = /^\d+\.\d{2}$/;

/** One item's share of a per-order expense line, as stored in profit_line_allocations. */
export interface PerOrderExpenseShare {
  readonly profileId: string;
  readonly orderItemId: string;
  readonly gross: Decimal;
}

/** One cost charged for every unit of the item. Money is Turkish lira as a two-decimal string. */
export interface CostComponent {
  /** The cost profile version that priced it; null on a line that does not record one. */
  readonly versionId: string | null;
  /** True for a purchase amount typed on the product, which has no name. */
  readonly quickAmount: boolean;
  /** The amount of one piece. */
  readonly unitAmountGross: string | null;
  /** How many pieces one ordered unit contains. */
  readonly linkQuantity: number | null;
  readonly vatRatePct: string | null;
  /** The cost of the item's whole ordered quantity, before any return. */
  readonly totalGross: string;
  /**
   * What the return lines naming this version took back. Null when that cannot be told per
   * component: a return line of the item names no version, or this component names none.
   */
  readonly returnedGross: string | null;
}

/** An expense charged once for the whole order, and this item's share of it. */
export interface PerOrderCostComponent {
  readonly versionId: string | null;
  /** The expense of the whole order. */
  readonly orderAmountGross: string;
  readonly vatRatePct: string | null;
  /** This item's stored share; null when it is unknown. */
  readonly shareGross: string | null;
  /** How many items the expense is shared over; null when the shares are unknown. */
  readonly sharedByItemCount: number | null;
}

/** What an accepted return took back from an item's cost. */
export interface ReturnedCost {
  readonly gross: string;
  /**
   * True when the return lines say that only the purchase cost is taken back; false when
   * every per-unit cost was, or when no return line says which.
   */
  readonly purchaseCostOnly: boolean;
  /** The returned units; null when the estimate has no sale return for the item. */
  readonly quantity: number | null;
}

/** Every cost of one order item, grouped by how it was charged. */
export interface ItemCostComponents {
  readonly purchase: readonly CostComponent[];
  readonly perUnitExtras: readonly CostComponent[];
  readonly perOrderExpenses: readonly PerOrderCostComponent[];
  /** Null when the item has no accepted return, or while its purchase cost is missing. */
  readonly returned: ReturnedCost | null;
  /**
   * What this item adds to the order's cost after the return; null when its purchase cost is
   * missing or a share is unknown. When no item's is null they sum to the statement's cost.
   */
  readonly totalGross: string | null;
}

/**
 * Lists what one order item cost, from its already view-selected profit lines (callers run
 * `selectLines`), the shares of the order's per-order expenses and the statement's issues.
 *
 * The groups follow the line types, never an input: an item line was charged for every unit
 * and a parcel line once for the order, so an expense that is per order today lists under the
 * per-unit extras of an order that charged it per unit. Inside a group the components are
 * ordered by profile, then by version.
 *
 * The shares are reported as they are given, never split again here. An item whose purchase
 * cost is missing still lists its other costs, without a total: their sum is not its cost.
 *
 * It never throws on what a line records: an input of another shape becomes null, and only
 * the amounts of the lines are summed.
 */
export function itemCostComponents(input: {
  readonly orderItemId: string;
  readonly bestKnownLines: readonly ProfitLine[];
  readonly estimateLines: readonly ProfitLine[];
  readonly perOrderShares: readonly PerOrderExpenseShare[];
  readonly issues: readonly ProfitIssue[];
}): ItemCostComponents {
  const { orderItemId, bestKnownLines, estimateLines, perOrderShares, issues } = input;

  const itemLines = bestKnownLines.filter((line) => line.orderItemId === orderItemId);
  const purchaseLines = linesOfType(itemLines, ProfitLineType.COST_COGS);
  const extraLines = linesOfType(itemLines, ProfitLineType.COST_OTHER);
  const returnLines = linesOfType(itemLines, ProfitLineType.COST_RETURN);
  const purchaseCostMissing = hasMissingCost(issues, orderItemId);

  const perOrder = linesOfType(bestKnownLines, ProfitLineType.SELLER_ORDER_EXPENSE).map((line) =>
    perOrderExpenseOf(line, orderItemId, perOrderShares),
  );

  const totalKnown =
    !purchaseCostMissing && perOrder.every(({ component }) => component.shareGross !== null);
  const total = sumGross([...purchaseLines, ...extraLines])
    .add(perOrder.reduce((sum, { share }) => sum.add(share), ZERO))
    .sub(sumGross(returnLines));

  return {
    purchase: purchaseLines.map((line) => costComponentOf(line, returnLines)),
    perUnitExtras: extraLines.map((line) => costComponentOf(line, returnLines)),
    perOrderExpenses: perOrder.map(({ component }) => component),
    returned: returnedCostOf({
      returnLines,
      saleReturn: linesOfType(estimateLines, ProfitLineType.SALE_RETURN).find(
        (line) => line.orderItemId === orderItemId,
      ),
      purchaseCostMissing,
    }),
    totalGross: totalKnown ? total.toFixed(2) : null,
  };
}

/**
 * The lines of one type, by profile and then by version. A stored line's own id is rewritten
 * on every recompute, so it cannot order anything.
 */
function linesOfType(lines: readonly ProfitLine[], type: ProfitLineType): ProfitLine[] {
  return lines
    .filter((line) => line.type === type)
    .sort(
      (left, right) =>
        compareText(sortText(left, 'profileId'), sortText(right, 'profileId')) ||
        compareText(sortText(left, 'versionId'), sortText(right, 'versionId')),
    );
}

function sortText(line: ProfitLine, key: string): string {
  return textInput(line.inputs, key) ?? '';
}

function sumGross(lines: readonly ProfitLine[]): Decimal {
  return lines.reduce((sum, line) => sum.add(line.amount.gross), ZERO);
}

function costComponentOf(line: ProfitLine, returnLines: readonly ProfitLine[]): CostComponent {
  const versionId = textInput(line.inputs, 'versionId');
  return {
    versionId,
    quickAmount: line.inputs['quickAmount'] === true,
    unitAmountGross: amountInput(line.inputs, 'unitAmountGross'),
    linkQuantity: quantityInput(line.inputs, 'linkQuantity'),
    vatRatePct: vatRateText(line),
    totalGross: line.amount.gross.toFixed(2),
    returnedGross: returnedGrossOf(versionId, returnLines),
  };
}

/**
 * What the item's return lines took back from the cost of one version. Lines that name no
 * version cannot be told apart, so one of them leaves every component of the item unknown.
 */
function returnedGrossOf(
  versionId: string | null,
  returnLines: readonly ProfitLine[],
): string | null {
  if (returnLines.length === 0) {
    return ZERO.toFixed(2);
  }
  const returnedVersionIds = returnLines.map((line) => textInput(line.inputs, 'versionId'));
  if (versionId === null || returnedVersionIds.includes(null)) {
    return null;
  }
  return sumGross(
    returnLines.filter((_line, index) => returnedVersionIds[index] === versionId),
  ).toFixed(2);
}

/**
 * One per-order expense as this item carries it, with its share for the item's total (zero
 * while it is unknown; the total is not reported then). The shares are trusted only when they
 * add up to their line: the two are read by separate queries, and a recompute can finish
 * between them. An item without a share of its own is unknown too, never free: it can have
 * been added to the order after the expense was shared, until the next recompute.
 */
function perOrderExpenseOf(
  line: ProfitLine,
  orderItemId: string,
  perOrderShares: readonly PerOrderExpenseShare[],
): { readonly component: PerOrderCostComponent; readonly share: Decimal } {
  const profileId = textInput(line.inputs, 'profileId');
  const shares = perOrderShares.filter((share) => share.profileId === profileId);
  const sharesTotal = shares.reduce((sum, share) => sum.add(share.gross), ZERO);
  const ownShare = shares.find((share) => share.orderItemId === orderItemId);
  const share =
    ownShare !== undefined && sharesTotal.equals(line.amount.gross) ? ownShare.gross : null;
  return {
    component: {
      versionId: textInput(line.inputs, 'versionId'),
      orderAmountGross: line.amount.gross.toFixed(2),
      vatRatePct: vatRateText(line),
      shareGross: share === null ? null : share.toFixed(2),
      sharedByItemCount: share === null ? null : shares.length,
    },
    share: share ?? ZERO,
  };
}

/**
 * What the item's accepted return took back. A return that takes back 0.00 (a free purchase
 * cost) writes no cost return line, so the sale return alone says it was counted. Null while
 * the purchase cost is missing: the return lines can then hold the extra expenses alone, and
 * that part, or a zero without any line, would read as the whole.
 */
function returnedCostOf(params: {
  readonly returnLines: readonly ProfitLine[];
  readonly saleReturn: ProfitLine | undefined;
  readonly purchaseCostMissing: boolean;
}): ReturnedCost | null {
  const { returnLines, saleReturn, purchaseCostMissing } = params;
  if (purchaseCostMissing || (returnLines.length === 0 && saleReturn === undefined)) {
    return null;
  }
  return {
    gross: sumGross(returnLines).toFixed(2),
    // A return line names its profile only when the purchase cost alone is taken back.
    purchaseCostOnly:
      returnLines.length > 0 &&
      returnLines.every((line) => textInput(line.inputs, 'profileId') !== null),
    quantity:
      saleReturn === undefined ? null : quantityInput(saleReturn.inputs, 'acceptedQuantity'),
  };
}

function vatRateText(line: ProfitLine): string | null {
  return line.vatRatePct === null ? null : line.vatRatePct.toFixed();
}

/** A text input; null when the line does not carry it as text. */
function textInput(inputs: ProfitLineInputs, key: string): string | null {
  const value = inputs[key];
  return typeof value === 'string' ? value : null;
}

/** A two-decimal amount input; null for anything else. */
function amountInput(inputs: ProfitLineInputs, key: string): string | null {
  const text = textInput(inputs, key);
  return text !== null && TWO_DECIMAL_AMOUNT.test(text) ? text : null;
}

/** A positive whole number input, which a line records as text; null for anything else. */
function quantityInput(inputs: ProfitLineInputs, key: string): number | null {
  const text = textInput(inputs, key);
  if (text === null || !WHOLE_NUMBER.test(text)) {
    return null;
  }
  const quantity = Number(text);
  return isLinkQuantity(quantity) ? quantity : null;
}
