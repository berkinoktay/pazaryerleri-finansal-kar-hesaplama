import { CostProfileType, ProfitLineType } from '@pazarsync/db/enums';

/**
 * Maps a seller cost profile role, as stored on the version the engine chose, to the
 * profit line type of its item line. Every `CostProfileType` resolves to a
 * `PRODUCT_COST` expense line (the compiler guards completeness through
 * `satisfies Record<CostProfileType, ProfitLineType>`). An extra expense charged once per
 * order has no item line: it becomes the parcel's `SELLER_ORDER_EXPENSE` line.
 */
export const COST_PROFILE_LINE_TYPE = {
  [CostProfileType.COGS]: ProfitLineType.COST_COGS,
  [CostProfileType.OTHER]: ProfitLineType.COST_OTHER,
} as const satisfies Record<CostProfileType, ProfitLineType>;
