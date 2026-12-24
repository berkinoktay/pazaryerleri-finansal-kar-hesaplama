import {
  CostChargeBasis,
  isPurchaseProfile,
  type CostProfileType,
} from '../types/cost-profile.types';

/** The basis to send, or undefined for a product cost, which has no choice. */
export function chargeBasisToSend(
  type: CostProfileType,
  basis: CostChargeBasis,
): CostChargeBasis | undefined {
  return isPurchaseProfile({ type }) ? undefined : basis;
}

/** True for an extra expense charged once per order. */
export function isPerOrderExpense(profile: {
  readonly type: CostProfileType;
  readonly chargeBasis: CostChargeBasis;
}): boolean {
  return !isPurchaseProfile(profile) && profile.chargeBasis === CostChargeBasis.PER_ORDER;
}
