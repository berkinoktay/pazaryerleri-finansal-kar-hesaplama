import { Decimal } from 'decimal.js';
import {
  ProfitLineCertainty,
  ProfitLineLevel,
  ProfitLineSource,
  ProfitLineType,
} from '@pazarsync/db/enums';

import { getLineSpec } from '../catalog/profit-line-catalog';
import {
  createProfitLine,
  type LineMoney,
  type ProfitLine,
  type ProfitLineInputs,
  type ProfitLineInputValue,
} from '../profit-line';
import { roundMoney } from '../../money';
import { COST_SOURCE_IDENTITY_INPUTS } from './build-seller-cost-lines';

const ZERO = new Decimal(0);

/**
 * A cost line is any `PRODUCT_COST` expense line; the cost return (`COST_RETURN`)
 * itself is an income line in the same group, so it is excluded to keep returns
 * from being returned again.
 */
function isCostLine(line: ProfitLine): boolean {
  if (line.type === ProfitLineType.COST_RETURN) {
    return false;
  }
  return getLineSpec(line.type).group === 'PRODUCT_COST';
}

/**
 * What a cost return line records: the type of the line it takes back and, under the return
 * cost rule, the profile and the version that line was priced by.
 */
function costReturnInputs(line: ProfitLine, purchaseCostOnly: boolean): ProfitLineInputs {
  const inputs: Record<string, ProfitLineInputValue> = { returnOf: line.type };
  if (!purchaseCostOnly) {
    return inputs;
  }
  for (const key of COST_SOURCE_IDENTITY_INPUTS) {
    const value = line.inputs[key];
    if (value !== undefined) {
      inputs[key] = value;
    }
  }
  return inputs;
}

/**
 * Builds the `COST_RETURN` lines of the items with an accepted return ratio in (0, 1].
 *
 * `purchaseCostOnly` is the return cost rule for this order
 * (`returnTakesBackOnlyPurchaseCost`). When true only the purchase cost (`COST_COGS`) is
 * taken back; an extra expense charged per unit stays spent, VAT included, and the share of
 * its gross that belongs to the returned units is reported in `keptGross`. When false every
 * cost line of the item is taken back and `keptGross` is zero.
 *
 * A line's gross and VAT are each scaled by the ratio and rounded to kurus. A ratio outside
 * (0, 1] throws `RangeError`; a return that rounds to 0.00 writes no line. A line that is not
 * a cost line, and an expense charged once for the parcel, is neither returned nor counted
 * in `keptGross`.
 */
export function buildCostReturnLines(params: {
  readonly costLines: readonly ProfitLine[];
  readonly ratioByItem: ReadonlyMap<string, Decimal>;
  readonly purchaseCostOnly: boolean;
}): { readonly lines: ProfitLine[]; readonly keptGross: Decimal } {
  const { costLines, ratioByItem, purchaseCostOnly } = params;

  for (const ratio of ratioByItem.values()) {
    if (ratio.lte(0) || ratio.gt(1)) {
      throw new RangeError(`return ratio must be in (0, 1]: ${ratio.toString()}`);
    }
  }

  const lines: ProfitLine[] = [];
  let keptGross = ZERO;
  for (const line of costLines) {
    if (!isCostLine(line) || line.orderItemId === null) {
      continue;
    }
    const ratio = ratioByItem.get(line.orderItemId);
    if (ratio === undefined) {
      continue;
    }

    const gross = roundMoney(line.amount.gross.mul(ratio));
    if (purchaseCostOnly && line.type !== ProfitLineType.COST_COGS) {
      keptGross = keptGross.add(gross);
      continue;
    }
    if (gross.isZero()) {
      continue;
    }
    const amount: LineMoney = { gross, vat: roundMoney(line.amount.vat.mul(ratio)) };

    lines.push(
      createProfitLine({
        type: ProfitLineType.COST_RETURN,
        level: ProfitLineLevel.ITEM,
        orderItemId: line.orderItemId,
        certainty: ProfitLineCertainty.ACTUAL,
        source: ProfitLineSource.SELLER_INPUT,
        amount,
        vatRatePct: line.vatRatePct,
        inputs: costReturnInputs(line, purchaseCostOnly),
        externalRecord: null,
      }),
    );
  }

  return { lines, keptGross };
}
