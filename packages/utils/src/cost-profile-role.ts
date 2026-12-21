import { CostProfileType } from '@pazarsync/db/enums';

/** The one cost profile type that carries a variant's purchase cost (the product cost role). */
export const PURCHASE_COST_PROFILE_TYPE = CostProfileType.COGS;

/** True for the purchase cost (product cost) role; false for every other type (an extra expense). */
export function isPurchaseCostType(type: CostProfileType): boolean {
  return type === PURCHASE_COST_PROFILE_TYPE;
}
