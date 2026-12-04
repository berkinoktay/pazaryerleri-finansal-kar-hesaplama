import { Decimal } from 'decimal.js';
import {
  ProfitIssueCode,
  ProfitLineCertainty,
  ProfitLineLevel,
  ProfitLineSource,
  ProfitLineType,
  ShippingTariffSource,
} from '@pazarsync/db/enums';

import {
  activeItems,
  type ParcelItemSnapshot,
  type ParcelSnapshot,
} from '../../core/parcel-snapshot';
import { type ProfitIssue } from '../../core/profit-issue';
import {
  createProfitLine,
  type LineMoney,
  type ProfitLine,
  type ProfitLineInputs,
} from '../../core/profit-line';
import {
  chooseOwnTariffPrice,
  type OwnTariffPrice,
  ownTariffPriceIn,
  type OwnTariffVersionInput,
} from '../../core/shipping/own-tariff-version';
import { grossFromNet, vatFromGross } from '../../tax/tr/vat';
import { selectTrendyolBaremTier, type TrendyolBaremTier } from './barem-tier';
import {
  type TrendyolParcelAttributes,
  type TrendyolReferenceData,
  type TrendyolShippingTariff,
} from './trendyol-inputs';

const ZERO = new Decimal(0);

/**
 * The reason name of a not-recognized carrier: the return leg's issue detail is the
 * `RETURN_` prefix plus this (engines before version 13 also wrote it as the input reason
 * of a zero shipping line).
 */
export const CARRIER_NOT_RECOGNIZED_REASON = 'CARRIER_NOT_RECOGNIZED';

/** Why a shipping amount could not be resolved for a parcel or a standalone item. */
export type ShippingUnavailableReason =
  | 'UNKNOWN_DESI'
  | 'NO_CARRIER'
  | 'NO_TARIFF_VERSION'
  | 'DESI_OVERFLOW'
  | 'OWN_CONTRACT_EMPTY';

/** Which leg of the tariff tree produced the shipping net amount. */
export type ShippingTariffKind = 'BAREM' | 'DESI' | 'OWN';

/** How the parcel desi was obtained: measured by the carrier or summed from products. */
type ParcelDesiSource = 'MEASURED' | 'PRODUCTS';

/** An own tariff price with the desi key it was looked up under (recorded on the line, D4). */
export interface OwnTariffLegPrice extends OwnTariffPrice {
  readonly desiKey: string;
}

/** The tariff leg of a resolved amount; an OWN price also names the version that priced it. */
type PricedShippingKind =
  | { readonly kind: 'BAREM' | 'DESI' }
  | { readonly kind: 'OWN'; readonly ownTariff: OwnTariffLegPrice };

type ShippingNetResult =
  | ({ readonly ok: true; readonly net: Decimal } & PricedShippingKind)
  | { readonly ok: false; readonly reason: ShippingUnavailableReason };

type ShippingGrossResult =
  | ({ readonly ok: true; readonly gross: Decimal } & PricedShippingKind)
  | { readonly ok: false; readonly reason: ShippingUnavailableReason };

/** A resolved (priced) shipping gross amount. */
export type PricedShippingGross = Extract<ShippingGrossResult, { readonly ok: true }>;

/** The tariff-table key of a desi: `ceil(desi)` as an integer string. */
export function shippingDesiKey(desi: Decimal): string {
  return desi.ceil().toFixed(0);
}

/** The own tariff price behind a resolved amount; null for a Trendyol tariff leg. */
export function ownTariffPriceOf(resolved: PricedShippingGross): OwnTariffLegPrice | null {
  return resolved.kind === 'OWN' ? resolved.ownTariff : null;
}

/**
 * The own tariff inputs a SHIPPING or RETURN_SHIPPING line records when the own tariff
 * priced it (decision D4): the version, its number, the desi key and the VAT-excluded
 * price. None for a Trendyol tariff leg, so its inputs are unchanged.
 */
export function ownTariffLineInputs(price: OwnTariffLegPrice | null): ProfitLineInputs {
  if (price === null) {
    return {};
  }
  return {
    ownTariffVersionId: price.versionId,
    ownTariffVersion: price.version.toString(),
    desiKey: price.desiKey,
    priceNet: price.priceNet.toFixed(2),
  };
}

/** The candidate version that priced an own tariff leg; null when the own tariff did not price it. */
export function ownTariffPricingVersion(
  tariff: TrendyolShippingTariff,
  price: OwnTariffLegPrice | null,
): OwnTariffVersionInput | null {
  if (price === null) {
    return null;
  }
  return tariff.ownTariff.candidates.find((candidate) => candidate.id === price.versionId) ?? null;
}

/**
 * The parcel desi for a shipping estimate. The marketplace-measured desi wins when
 * present; otherwise the desi is the SUM of `unitDesi x quantity` over the active,
 * non-digital items (the total, never the quantity-weighted average). Digital items
 * do not ship (plan decision 11b), so they never add to the desi and their unknown
 * desi never makes the result unknown. The result is `null` when an active
 * non-digital item has an unknown desi or there is no active item to sum.
 */
export function parcelDesi(
  snapshot: ParcelSnapshot,
): { readonly desi: Decimal; readonly source: ParcelDesiSource } | null {
  if (snapshot.measuredDesi !== null) {
    return { desi: snapshot.measuredDesi, source: 'MEASURED' };
  }

  const items = activeItems(snapshot);
  if (items.length === 0) {
    return null;
  }

  let total = ZERO;
  for (const item of items) {
    if (item.isDigital) {
      continue;
    }
    if (item.unitDesi === null) {
      return null;
    }
    total = total.add(item.unitDesi.mul(item.quantity));
  }
  return { desi: total, source: 'PRODUCTS' };
}

/**
 * Resolves the VAT-exclusive (net) shipping tariff for a desi and basket. The desi
 * lookup key is `ceil(desi)` as an integer string. Barem is looked up only in the
 * `baremTier` table (null = no Barem) and only when the carrier supports Barem and the
 * desi is within its Barem limit; a basket in no band of that table falls back to the
 * desi tariff. The Barem limit uses the unrounded desi on purpose; only the tariff-table
 * key is rounded up. The engine's pure counterpart of `resolveTariffForDesi` (which only
 * the products list's variant estimator uses), without the database.
 */
export function resolveTrendyolShippingNet(params: {
  readonly desi: Decimal;
  readonly basketGross: Decimal;
  readonly baremTier: TrendyolBaremTier | null;
  readonly tariff: TrendyolShippingTariff;
}): ShippingNetResult {
  const { desi, basketGross, baremTier, tariff } = params;
  const key = shippingDesiKey(desi);

  switch (tariff.source) {
    case ShippingTariffSource.OWN_CONTRACT: {
      // The first candidate version holding the key: the order's business-day-end version,
      // else the first later one (decision D2); the current version on an order-less screen.
      const price = chooseOwnTariffPrice(tariff.ownTariff.candidates, key);
      if (price === null) {
        return { ok: false, reason: 'OWN_CONTRACT_EMPTY' };
      }
      return { ok: true, net: price.priceNet, kind: 'OWN', ownTariff: { ...price, desiKey: key } };
    }
    case ShippingTariffSource.TRENDYOL_CONTRACT: {
      const carrier = tariff.carrier;
      if (carrier === null) {
        return { ok: false, reason: 'NO_CARRIER' };
      }
      // A carrier with no tariff version in force has empty tariffs; say so instead of
      // reporting every desi as an overflow.
      if (tariff.tariffVersionMissing) {
        return { ok: false, reason: 'NO_TARIFF_VERSION' };
      }

      if (baremTier !== null && carrier.supportsBarem && desi.lte(carrier.maxBaremDesi)) {
        const band = tariff.baremBands.find(
          (candidate) =>
            candidate.tier === baremTier &&
            candidate.minOrderAmount.lte(basketGross) &&
            basketGross.lte(candidate.maxOrderAmount),
        );
        if (band !== undefined) {
          return { ok: true, net: band.priceNet, kind: 'BAREM' };
        }
      }

      const net = tariff.desiTariffNet.get(key);
      if (net === undefined) {
        return { ok: false, reason: 'DESI_OVERFLOW' };
      }
      return { ok: true, net, kind: 'DESI' };
    }
    default: {
      const exhaustive: never = tariff.source;
      throw new Error(`Unhandled shipping tariff source: ${exhaustive}`);
    }
  }
}

/**
 * Resolves the VAT-inclusive (gross) shipping tariff: `resolveTrendyolShippingNet`
 * followed by `grossFromNet`. The single place where a shipping tariff becomes a
 * gross amount, shared by the parcel, standalone and return shipping estimates.
 */
export function resolveTrendyolShippingGross(params: {
  readonly desi: Decimal;
  readonly basketGross: Decimal;
  readonly baremTier: TrendyolBaremTier | null;
  readonly tariff: TrendyolShippingTariff;
  readonly vatRatePct: Decimal;
}): ShippingGrossResult {
  const resolved = resolveTrendyolShippingNet({
    desi: params.desi,
    basketGross: params.basketGross,
    baremTier: params.baremTier,
    tariff: params.tariff,
  });
  if (!resolved.ok) {
    return { ok: false, reason: resolved.reason };
  }
  const gross = grossFromNet(resolved.net, params.vatRatePct);
  if (resolved.kind === 'OWN') {
    return { ok: true, gross, kind: 'OWN', ownTariff: resolved.ownTariff };
  }
  return { ok: true, gross, kind: resolved.kind };
}

/**
 * The Barem table a resolved shipping amount was priced at: the looked-up table for a
 * BAREM result, null for a desi or own-contract price (also when the looked-up table
 * had no band for the basket).
 */
export function pricedTrendyolBaremTier(
  kind: ShippingTariffKind,
  baremTier: TrendyolBaremTier | null,
): TrendyolBaremTier | null {
  return kind === 'BAREM' ? baremTier : null;
}

/** The carrier code recorded on the line: the carrier for Trendyol kinds, null for OWN. */
export function trendyolCarrierCodeForKind(
  kind: ShippingTariffKind,
  tariff: TrendyolShippingTariff,
): string | null {
  if (kind === 'OWN') {
    return null;
  }
  return tariff.carrier === null ? null : tariff.carrier.code;
}

/**
 * The standalone (as-if-shipped-alone) gross of one item's desi on a shipping leg, used
 * as an allocation weight, shared by the outbound and the return leg. A Trendyol tariff
 * prices it like the leg (Barem table and basket given). An own-contract leg reads ONLY
 * the version that priced the leg (`ownTariffPriceIn`), never a later candidate, so a row
 * added later cannot move a priced leg's allocation basis; when the own tariff did not
 * price the leg (`pricingVersion` null) there is no standalone amount. Null also when the
 * price cannot be resolved.
 */
export function standaloneLegGross(params: {
  readonly desi: Decimal;
  readonly basketGross: Decimal;
  readonly baremTier: TrendyolBaremTier | null;
  readonly tariff: TrendyolShippingTariff;
  readonly vatRatePct: Decimal;
  readonly pricingVersion: OwnTariffVersionInput | null;
}): Decimal | null {
  const { desi, basketGross, baremTier, tariff, vatRatePct, pricingVersion } = params;
  switch (tariff.source) {
    case ShippingTariffSource.OWN_CONTRACT: {
      if (pricingVersion === null) {
        return null;
      }
      const net = ownTariffPriceIn(pricingVersion, shippingDesiKey(desi));
      return net === null ? null : grossFromNet(net, vatRatePct);
    }
    case ShippingTariffSource.TRENDYOL_CONTRACT: {
      const resolved = resolveTrendyolShippingGross({
        desi,
        basketGross,
        baremTier,
        tariff,
        vatRatePct,
      });
      return resolved.ok ? resolved.gross : null;
    }
    default: {
      const exhaustive: never = tariff.source;
      throw new Error(`Unhandled shipping tariff source: ${exhaustive}`);
    }
  }
}

/**
 * The standalone (as-if-shipped-alone) shipping gross for one item, used as an
 * allocation weight. The item desi is `unitDesi x quantity`, the basket is the
 * item's own sale, and the Barem table is the parcel's (`standaloneLegGross`). Returns
 * `null` when the desi is unknown, the tariff cannot be resolved or the shipping VAT
 * rate is unknown (a missing SHIPPING definition).
 */
function standaloneShippingGross(params: {
  readonly item: ParcelItemSnapshot;
  readonly baremTier: TrendyolBaremTier | null;
  readonly tariff: TrendyolShippingTariff;
  readonly shippingVatRatePct: Decimal | null;
  readonly pricingVersion: OwnTariffVersionInput | null;
}): Decimal | null {
  const { item, baremTier, tariff, shippingVatRatePct, pricingVersion } = params;
  if (item.unitDesi === null || shippingVatRatePct === null) {
    return null;
  }

  return standaloneLegGross({
    desi: item.unitDesi.mul(item.quantity),
    basketGross: item.saleGross,
    baremTier,
    tariff,
    vatRatePct: shippingVatRatePct,
    pricingVersion,
  });
}

/**
 * The single parcel-level SHIPPING estimate plus the per-item standalone amounts
 * that weight the allocation. The line is ESTIMATE / RULE at PARCEL level. An
 * unknown desi or an unresolvable tariff yields a blocking
 * SHIPPING_ESTIMATE_UNAVAILABLE issue (reason in `detail`) and no line; a zero gross
 * yields neither. A not-recognized carrier on a Trendyol-contract order yields no line
 * and a blocking CARRIER_NOT_RECOGNIZED issue (provider name in `detail`); a
 * seller-cargo-agreement order never meets it, since the loader prices it from the
 * seller's own tariff, which never consults the carrier (design 6.13).
 * Digital items do not ship (plan decision 11b): an all-digital parcel
 * carries no shipping (no line, no issue) and every digital item's standalone amount
 * is zero. A missing SHIPPING definition (a null shipping VAT rate; the loader recorded
 * REFERENCE_DATA_MISSING) writes no line and leaves every standalone amount null.
 * The standalone amounts are computed for every outcome (`standaloneLegGross`): on a
 * Trendyol tariff even when the parcel line itself fails; on an own-contract leg only
 * from the version that priced the leg, none when the own tariff did not price it.
 * The Barem table comes from `selectTrendyolBaremTier` (the order's promise and ship
 * timing on a two-tier version, the old fast-delivery rule on a single-tier one); the
 * parcel line and the standalone amounts share it. `outboundBaremTier` is the table the
 * parcel line was priced at (null when it was not priced at Barem, so always null for an
 * own-tariff price); the return leg reads it. `pricedFromOwnTariff` is true when the seller's own tariff priced the leg
 * (the line records the version, decision D4), a zero price included.
 */
export function estimateShippingLine(params: {
  readonly snapshot: ParcelSnapshot;
  readonly attributes: TrendyolParcelAttributes;
  readonly reference: TrendyolReferenceData;
}): {
  readonly line: ProfitLine | null;
  readonly issues: readonly ProfitIssue[];
  readonly standaloneByItem: ReadonlyMap<string, Decimal | null>;
  readonly outboundBaremTier: TrendyolBaremTier | null;
  readonly pricedFromOwnTariff: boolean;
} {
  const { snapshot, attributes, reference } = params;
  const items = activeItems(snapshot);

  if (items.length === 0) {
    return {
      line: null,
      issues: [],
      standaloneByItem: new Map(),
      outboundBaremTier: null,
      pricedFromOwnTariff: false,
    };
  }

  const tariff = reference.shipping;
  const barem = selectTrendyolBaremTier({ attributes, baremBands: tariff.baremBands });
  const shippingVatRatePct = reference.fees.shippingVatRatePct;

  const leg = estimateParcelShippingLeg({
    snapshot,
    items,
    tariff,
    barem,
    shippingVatRatePct,
  });
  // The weights read only the version that priced the leg (none when it was not priced
  // from the own tariff; a Trendyol tariff does not use it).
  const pricingVersion = ownTariffPricingVersion(tariff, leg.ownTariff);
  const standaloneByItem = new Map<string, Decimal | null>();
  for (const item of items) {
    standaloneByItem.set(
      item.orderItemId,
      item.isDigital
        ? ZERO
        : standaloneShippingGross({
            item,
            baremTier: barem.tier,
            tariff,
            shippingVatRatePct,
            pricingVersion,
          }),
    );
  }

  return {
    line: leg.line,
    issues: leg.issues,
    standaloneByItem,
    outboundBaremTier: leg.outboundBaremTier,
    pricedFromOwnTariff: leg.ownTariff !== null,
  };
}

/** The parcel SHIPPING leg's outcome; `ownTariff` is the own price that priced it, if any. */
interface ParcelShippingLeg {
  readonly line: ProfitLine | null;
  readonly issues: readonly ProfitIssue[];
  readonly outboundBaremTier: TrendyolBaremTier | null;
  readonly ownTariff: OwnTariffLegPrice | null;
}

/** The parcel SHIPPING line and its issues (see `estimateShippingLine`), without the weights. */
function estimateParcelShippingLeg(params: {
  readonly snapshot: ParcelSnapshot;
  readonly items: readonly ParcelItemSnapshot[];
  readonly tariff: TrendyolShippingTariff;
  readonly barem: ReturnType<typeof selectTrendyolBaremTier>;
  readonly shippingVatRatePct: Decimal | null;
}): ParcelShippingLeg {
  const { snapshot, items, tariff, barem, shippingVatRatePct } = params;

  // Digital items do not ship (plan decision 11b): an all-digital parcel carries no
  // shipping, exactly like the service-fee exemption.
  if (items.every((item) => item.isDigital)) {
    return { line: null, issues: [], outboundBaremTier: null, ownTariff: null };
  }

  // A not-recognized carrier on a Trendyol-contract order cannot be priced from any
  // tariff. This is distinct from a scenario with no carrier, which stays NO_CARRIER /
  // unavailable (its outcome is null); an own-contract leg (a seller-agreement order) is
  // unaffected and falls through to its own tariff below.
  const carrierOutcome = tariff.orderCarrierOutcome;
  if (
    tariff.source === ShippingTariffSource.TRENDYOL_CONTRACT &&
    carrierOutcome !== null &&
    carrierOutcome.kind === 'not-recognized'
  ) {
    // An order shipped under Trendyol's agreement gets no SHIPPING line and a blocking
    // CARRIER_NOT_RECOGNIZED issue (provider name in `detail`): the order is not computable
    // until the carrier is recognized or a cargo invoice arrives. A return leg records its
    // own cause (SHIPPING_ESTIMATE_UNAVAILABLE, `RETURN_CARRIER_NOT_RECOGNIZED`), which only
    // a return cargo invoice lifts.
    return {
      line: null,
      issues: [
        {
          code: ProfitIssueCode.CARRIER_NOT_RECOGNIZED,
          orderItemId: null,
          detail: carrierOutcome.providerName,
        },
      ],
      outboundBaremTier: null,
      ownTariff: null,
    };
  }

  // A missing SHIPPING definition leaves the shipping VAT unknown (the loader recorded a
  // blocking REFERENCE_DATA_MISSING): the leg cannot be priced, so it writes no line.
  if (shippingVatRatePct === null) {
    return { line: null, issues: [], outboundBaremTier: null, ownTariff: null };
  }

  const desi = parcelDesi(snapshot);
  if (desi === null) {
    return {
      line: null,
      issues: [
        {
          code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
          orderItemId: null,
          detail: 'UNKNOWN_DESI',
        },
      ],
      outboundBaremTier: null,
      ownTariff: null,
    };
  }

  const basketGross = items.reduce((sum, item) => sum.add(item.saleGross), ZERO);
  const resolved = resolveTrendyolShippingGross({
    desi: desi.desi,
    basketGross,
    baremTier: barem.tier,
    tariff,
    vatRatePct: shippingVatRatePct,
  });
  if (!resolved.ok) {
    return {
      line: null,
      issues: [
        {
          code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
          orderItemId: null,
          detail: resolved.reason,
        },
      ],
      outboundBaremTier: null,
      ownTariff: null,
    };
  }

  // The table the leg was priced at; null for a desi or own-tariff price, so a
  // seller-agreement order's return is never priced at Barem.
  const outboundBaremTier = pricedTrendyolBaremTier(resolved.kind, barem.tier);
  const ownTariff = ownTariffPriceOf(resolved);
  const gross = resolved.gross;
  if (gross.equals(ZERO)) {
    return { line: null, issues: [], outboundBaremTier, ownTariff };
  }

  const amount: LineMoney = {
    gross,
    vat: vatFromGross(gross, shippingVatRatePct),
  };
  const line = createProfitLine({
    type: ProfitLineType.SHIPPING,
    level: ProfitLineLevel.PARCEL,
    orderItemId: null,
    certainty: ProfitLineCertainty.ESTIMATE,
    source: ProfitLineSource.RULE,
    amount,
    vatRatePct: shippingVatRatePct,
    inputs: {
      desi: desi.desi.toString(),
      desiSource: desi.source,
      basketGross: basketGross.toFixed(2),
      tariffKind: resolved.kind,
      carrierCode: trendyolCarrierCodeForKind(resolved.kind, tariff),
      baremTier: outboundBaremTier,
      shipTiming: barem.shipTiming,
      ...ownTariffLineInputs(ownTariff),
    },
    externalRecord: null,
  });

  return { line, issues: [], outboundBaremTier, ownTariff };
}
