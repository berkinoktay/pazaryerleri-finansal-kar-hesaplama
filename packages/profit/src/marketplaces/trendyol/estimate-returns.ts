import { Decimal } from 'decimal.js';
import {
  ProfitIssueCode,
  ProfitLineCertainty,
  ProfitLineLevel,
  ProfitLineSource,
  ProfitLineType,
  ShippingTariffSource,
} from '@pazarsync/db/enums';

import { type AllocationItem } from '../../core/allocation/allocation-weights';
import {
  activeItems,
  assertAcceptedReturns,
  type AcceptedReturn,
  type ParcelItemSnapshot,
  type ParcelSnapshot,
} from '../../core/parcel-snapshot';
import { type ProfitIssue, RETURN_SHIPPING_ISSUE_DETAIL_PREFIX } from '../../core/profit-issue';
import { createProfitLine, type LineMoney, type ProfitLine } from '../../core/profit-line';
import { buildCostReturnLines } from '../../core/seller-costs/build-cost-return-lines';
import { type OwnTariffVersionInput } from '../../core/shipping/own-tariff-version';
import { roundMoney } from '../../money';
import { saleVatRatePct } from '../../tax/tr/sale-vat';
import { buildStoppageRefundLines } from '../../tax/tr/stoppage-lines';
import { vatFromGross } from '../../tax/tr/vat';
import { selectTrendyolReturnBaremTier, type TrendyolBaremTier } from './barem-tier';
import {
  CARRIER_NOT_RECOGNIZED_REASON,
  type OwnTariffLegPrice,
  ownTariffLineInputs,
  ownTariffPriceOf,
  ownTariffPricingVersion,
  pricedTrendyolBaremTier,
  resolveTrendyolShippingGross,
  standaloneLegGross,
  trendyolCarrierCodeForKind,
} from './estimate-shipping';
import { type OverseasReturnTier, type TrendyolReferenceData } from './trendyol-inputs';

const ZERO = new Decimal(0);
/** Percent rates are expressed per hundred; the divisor that turns a rate into a factor. */
const PERCENT = new Decimal(100);

/**
 * The `detail` of the REFERENCE_DATA_MISSING issue an export return records when no
 * micro-export return tier in force covers the item's unit sale.
 */
export const MISSING_EXPORT_RETURN_TIER_DETAIL = 'EXPORT_RETURN_TIER';

/**
 * The shape every return estimator returns: lines, issues, the returned-item set, and
 * whether the seller's own tariff priced the return shipping leg.
 */
interface ReturnEstimate {
  readonly lines: ProfitLine[];
  readonly issues: ProfitIssue[];
  readonly returnedItems: AllocationItem[];
  readonly pricedFromOwnTariff: boolean;
}

/** One accepted return paired with its snapshot item, in snapshot item order. */
interface AcceptedEntry {
  readonly item: ParcelItemSnapshot;
  readonly acceptedQuantity: number;
}

/**
 * Return estimates for one Trendyol parcel. A domestic parcel reverses the sale,
 * commission, seller cost, stoppage and return shipping for the accepted share of
 * each returned item; an export parcel reverses none of these and charges the
 * overseas return operation fee instead (the sale stays with the seller and the
 * commission is not refunded). The returned-item set drives the allocation of the
 * return legs. All amounts are in Turkish lira; the module never writes a
 * zero-amount line. `outboundBaremTier` is the Barem table the forward leg was priced
 * at (`estimateShippingLine`); it decides whether the domestic return shipping may be
 * priced at Barem table 1. `usesSellerCargoAgreement` is the order's own flag
 * (`TrendyolParcelAttributes`): such an order is exempt from the not-recognized carrier
 * rule on the return leg too. `pricedFromOwnTariff` is true when the seller's own tariff
 * priced the return shipping leg (its version may differ from the outbound leg's).
 */
export function estimateReturnLines(params: {
  readonly snapshot: ParcelSnapshot;
  readonly accepted: readonly AcceptedReturn[];
  readonly commissionLines: readonly ProfitLine[];
  readonly costLines: readonly ProfitLine[];
  readonly reference: TrendyolReferenceData;
  readonly outboundBaremTier: TrendyolBaremTier | null;
  readonly usesSellerCargoAgreement: boolean;
}): ReturnEstimate {
  const {
    snapshot,
    accepted,
    commissionLines,
    costLines,
    reference,
    outboundBaremTier,
    usesSellerCargoAgreement,
  } = params;
  assertAcceptedReturns(snapshot, accepted);

  if (accepted.length === 0) {
    return { lines: [], issues: [], returnedItems: [], pricedFromOwnTariff: false };
  }

  const acceptedByItem = new Map<string, number>();
  for (const entry of accepted) {
    acceptedByItem.set(entry.orderItemId, entry.acceptedQuantity);
  }

  const commissionByItem = new Map<string, ProfitLine>();
  for (const line of commissionLines) {
    if (line.type === ProfitLineType.COMMISSION && line.orderItemId !== null) {
      commissionByItem.set(line.orderItemId, line);
    }
  }

  const acceptedEntries: AcceptedEntry[] = [];
  for (const item of activeItems(snapshot)) {
    const acceptedQuantity = acceptedByItem.get(item.orderItemId);
    if (acceptedQuantity === undefined) {
      continue;
    }
    acceptedEntries.push({ item, acceptedQuantity });
  }

  if (snapshot.isExportSale) {
    return estimateExportReturns({ acceptedEntries, commissionByItem, reference });
  }
  const carrier = reference.shipping.carrier;
  return estimateDomesticReturns({
    acceptedEntries,
    commissionByItem,
    costLines,
    reference,
    returnBaremTier: selectTrendyolReturnBaremTier({
      appliesToReturns: carrier !== null && carrier.baremAppliesToReturns,
      outboundBaremTier,
    }),
    usesSellerCargoAgreement,
  });
}

/**
 * The standalone (as-if-returned-alone) return shipping gross for one returned item,
 * used as an allocation weight. The desi is `unitDesi x acceptedQuantity`, the basket
 * is the item's own returned sale, and the Barem table is the parcel return's; an
 * own-contract return reads only the version that priced the return leg
 * (`standaloneLegGross`). Returns `null` when the desi is unknown, the tariff cannot be
 * resolved or the return shipping VAT rate is unknown (a missing SHIPPING definition).
 */
function standaloneReturnShippingGross(params: {
  readonly item: ParcelItemSnapshot;
  readonly acceptedQuantity: number;
  readonly saleReturnGross: Decimal;
  readonly reference: TrendyolReferenceData;
  readonly returnBaremTier: TrendyolBaremTier | null;
  readonly pricingVersion: OwnTariffVersionInput | null;
}): Decimal | null {
  const { item, acceptedQuantity, saleReturnGross, reference, returnBaremTier, pricingVersion } =
    params;
  const vatRatePct = reference.fees.returnShippingVatRatePct;
  if (item.unitDesi === null || vatRatePct === null) {
    return null;
  }

  return standaloneLegGross({
    desi: item.unitDesi.mul(acceptedQuantity),
    basketGross: saleReturnGross,
    baremTier: returnBaremTier,
    tariff: reference.shipping,
    vatRatePct,
    pricingVersion,
  });
}

/**
 * Return legs for a domestic parcel, per accepted item then the parcel return
 * shipping. Digital items do not ship (plan decision 11b): they never add to the
 * return desi and an all-digital return writes no return shipping line. The return
 * shipping and its standalone amounts share `returnBaremTier`
 * (`selectTrendyolReturnBaremTier`; null = the desi tariff).
 */
function estimateDomesticReturns(params: {
  readonly acceptedEntries: readonly AcceptedEntry[];
  readonly commissionByItem: ReadonlyMap<string, ProfitLine>;
  readonly costLines: readonly ProfitLine[];
  readonly reference: TrendyolReferenceData;
  readonly returnBaremTier: TrendyolBaremTier | null;
  readonly usesSellerCargoAgreement: boolean;
}): ReturnEstimate {
  const {
    acceptedEntries,
    commissionByItem,
    costLines,
    reference,
    returnBaremTier,
    usesSellerCargoAgreement,
  } = params;

  const saleReturnLines: ProfitLine[] = [];
  const commissionRefundLines: ProfitLine[] = [];
  const ratioByItem = new Map<string, Decimal>();
  // Weighted once the return leg is priced: an own-contract return weighs its items only
  // from the version that priced it.
  const returnedEntries: Array<AcceptedEntry & { readonly saleReturnGross: Decimal }> = [];

  let anyDesiUnknown = false;
  let returnDesi = ZERO;
  let returnBasketGross = ZERO;

  for (const { item, acceptedQuantity } of acceptedEntries) {
    const ratio = new Decimal(acceptedQuantity).div(item.quantity);
    ratioByItem.set(item.orderItemId, ratio);

    const saleReturnGross = roundMoney(item.saleGross.mul(ratio));
    const saleVat = saleVatRatePct(item.saleVatRatePct, false);
    if (!saleReturnGross.equals(ZERO)) {
      const amount: LineMoney = {
        gross: saleReturnGross,
        vat: vatFromGross(saleReturnGross, saleVat),
      };
      saleReturnLines.push(
        createProfitLine({
          type: ProfitLineType.SALE_RETURN,
          level: ProfitLineLevel.ITEM,
          orderItemId: item.orderItemId,
          certainty: ProfitLineCertainty.ESTIMATE,
          source: ProfitLineSource.RULE,
          amount,
          vatRatePct: saleVat,
          inputs: {
            acceptedQuantity: acceptedQuantity.toString(),
            quantity: item.quantity.toString(),
          },
          externalRecord: null,
        }),
      );
    }
    returnBasketGross = returnBasketGross.add(saleReturnGross);

    // A missing COMMISSION_INVOICE definition leaves no commission line to refund (and no
    // VAT rate for one), so the refund is skipped too.
    const commissionLine = commissionByItem.get(item.orderItemId);
    const commissionVatRatePct = reference.fees.commissionVatRatePct;
    if (commissionLine !== undefined && commissionVatRatePct !== null) {
      const gross = roundMoney(commissionLine.amount.gross.mul(ratio));
      if (!gross.equals(ZERO)) {
        const amount: LineMoney = {
          gross,
          vat: vatFromGross(gross, commissionVatRatePct),
        };
        commissionRefundLines.push(
          createProfitLine({
            type: ProfitLineType.COMMISSION_REFUND,
            level: ProfitLineLevel.ITEM,
            orderItemId: item.orderItemId,
            certainty: ProfitLineCertainty.ESTIMATE,
            source: ProfitLineSource.RULE,
            amount,
            vatRatePct: commissionVatRatePct,
            inputs: { ratio: ratio.toString() },
            externalRecord: null,
          }),
        );
      }
    }

    // Digital items do not ship (plan decision 11b): they never add to the return
    // desi and their unknown desi never raises the unknown-desi issue.
    if (item.isDigital) {
      // nothing to add to the return desi
    } else if (item.unitDesi === null) {
      anyDesiUnknown = true;
    } else {
      returnDesi = returnDesi.add(item.unitDesi.mul(acceptedQuantity));
    }

    returnedEntries.push({ item, acceptedQuantity, saleReturnGross });
  }

  const costReturnLines = buildCostReturnLines({ costLines, ratioByItem });
  // A missing STOPPAGE definition wrote no stoppage, so there is none to refund.
  const stoppageRatePct = reference.fees.stoppageRatePct;
  const stoppageRefundLines =
    stoppageRatePct === null
      ? []
      : buildStoppageRefundLines({
          saleReturnLines,
          ratePct: stoppageRatePct,
          isExportSale: false,
        });

  const lines: ProfitLine[] = [
    ...saleReturnLines,
    ...commissionRefundLines,
    ...costReturnLines,
    ...stoppageRefundLines,
  ];
  const issues: ProfitIssue[] = [];

  // Digital items do not ship (plan decision 11b): an all-digital return has no
  // return shipping line and no unknown-desi issue.
  const hasPhysicalReturn = acceptedEntries.some((entry) => !entry.item.isDigital);
  let returnOwnTariff: OwnTariffLegPrice | null = null;
  if (hasPhysicalReturn) {
    const returnShipping = buildReturnShippingLine({
      anyDesiUnknown,
      desi: returnDesi,
      basketGross: returnBasketGross,
      reference,
      returnBaremTier,
      usesSellerCargoAgreement,
    });
    if (returnShipping.line !== null) {
      lines.push(returnShipping.line);
    }
    if (returnShipping.issue !== null) {
      issues.push(returnShipping.issue);
    }
    returnOwnTariff = returnShipping.ownTariff;
  }

  // The weights read only the version that priced the return leg (none when it was not
  // priced from the own tariff; a Trendyol tariff does not use it).
  const pricingVersion = ownTariffPricingVersion(reference.shipping, returnOwnTariff);
  const returnedItems: AllocationItem[] = returnedEntries.map(
    ({ item, acceptedQuantity, saleReturnGross }) => ({
      orderItemId: item.orderItemId,
      saleGross: saleReturnGross,
      standaloneAmount: item.isDigital
        ? ZERO
        : standaloneReturnShippingGross({
            item,
            acceptedQuantity,
            saleReturnGross,
            reference,
            returnBaremTier,
            pricingVersion,
          }),
    }),
  );

  return { lines, issues, returnedItems, pricedFromOwnTariff: returnOwnTariff !== null };
}

/**
 * The single parcel-level RETURN_SHIPPING line. A not-recognized carrier on a
 * Trendyol-contract order yields no line and a blocking SHIPPING_ESTIMATE_UNAVAILABLE
 * issue whose detail is `RETURN_CARRIER_NOT_RECOGNIZED`, unless the order uses a seller
 * cargo agreement: that order is exempt (design 6.13) and keeps a zero line recording why,
 * with no issue. An unknown desi on any accepted item or an unresolvable tariff yields a
 * blocking SHIPPING_ESTIMATE_UNAVAILABLE issue (reason in `detail`, prefixed `RETURN_`)
 * and no line; a zero gross yields neither, and neither does an unknown return shipping
 * VAT rate (a missing SHIPPING definition, already recorded by the loader).
 * Barem is looked up only in `returnBaremTier` (null = the desi tariff), and only
 * when the return desi is within the carrier's Barem limit and the returned sale falls
 * in a band of that table.
 */
function buildReturnShippingLine(params: {
  readonly anyDesiUnknown: boolean;
  readonly desi: Decimal;
  readonly basketGross: Decimal;
  readonly reference: TrendyolReferenceData;
  readonly returnBaremTier: TrendyolBaremTier | null;
  readonly usesSellerCargoAgreement: boolean;
}): {
  readonly line: ProfitLine | null;
  readonly issue: ProfitIssue | null;
  readonly ownTariff: OwnTariffLegPrice | null;
} {
  const {
    anyDesiUnknown,
    desi,
    basketGross,
    reference,
    returnBaremTier,
    usesSellerCargoAgreement,
  } = params;
  const vatRatePct = reference.fees.returnShippingVatRatePct;

  // A not-recognized carrier on a Trendyol-contract order cannot be priced from any tariff.
  // This mirrors the forward leg; an own-contract store is unaffected and falls through to
  // its own tariff below.
  const carrierOutcome = reference.shipping.orderCarrierOutcome;
  if (
    reference.shipping.source === ShippingTariffSource.TRENDYOL_CONTRACT &&
    carrierOutcome !== null &&
    carrierOutcome.kind === 'not-recognized'
  ) {
    // An order shipped under Trendyol's agreement gets no return line and a blocking
    // return-leg issue: a zero line would read as a known cost once the forward cargo
    // invoice lifts the forward cause in the best-known view. A return cargo invoice lifts
    // this one in turn (`issuesForView`).
    if (!usesSellerCargoAgreement) {
      return {
        line: null,
        issue: {
          code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
          orderItemId: null,
          detail: `${RETURN_SHIPPING_ISSUE_DETAIL_PREFIX}${CARRIER_NOT_RECOGNIZED_REASON}`,
        },
        ownTariff: null,
      };
    }
    // A seller-cargo-agreement order is exempt (design 6.13): until the seller's own tariff
    // prices it (PR-6) it keeps a zero line recording why, and no issue. With the return
    // shipping VAT unknown (see below) even the zero line is left out.
    // PR-6b T5: unreachable for an order since T3 (a flagged order is OWN_CONTRACT and
    // never enters this TRENDYOL_CONTRACT branch); T5 removes the exemption.
    if (vatRatePct === null) {
      return { line: null, issue: null, ownTariff: null };
    }
    const line = createProfitLine({
      type: ProfitLineType.RETURN_SHIPPING,
      level: ProfitLineLevel.PARCEL,
      orderItemId: null,
      certainty: ProfitLineCertainty.ESTIMATE,
      source: ProfitLineSource.RULE,
      amount: { gross: ZERO, vat: ZERO },
      vatRatePct,
      inputs: {
        reason: CARRIER_NOT_RECOGNIZED_REASON,
        providerName: carrierOutcome.providerName,
      },
      externalRecord: null,
    });
    return { line, issue: null, ownTariff: null };
  }

  // A missing SHIPPING definition leaves the return shipping VAT unknown (the loader
  // recorded a blocking REFERENCE_DATA_MISSING): no line, and no issue of its own.
  if (vatRatePct === null) {
    return { line: null, issue: null, ownTariff: null };
  }

  if (anyDesiUnknown) {
    return {
      line: null,
      issue: {
        code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
        orderItemId: null,
        detail: `${RETURN_SHIPPING_ISSUE_DETAIL_PREFIX}UNKNOWN_DESI`,
      },
      ownTariff: null,
    };
  }

  const resolved = resolveTrendyolShippingGross({
    desi,
    basketGross,
    baremTier: returnBaremTier,
    tariff: reference.shipping,
    vatRatePct,
  });
  if (!resolved.ok) {
    return {
      line: null,
      issue: {
        code: ProfitIssueCode.SHIPPING_ESTIMATE_UNAVAILABLE,
        orderItemId: null,
        detail: `${RETURN_SHIPPING_ISSUE_DETAIL_PREFIX}${resolved.reason}`,
      },
      ownTariff: null,
    };
  }

  const ownTariff = ownTariffPriceOf(resolved);
  const gross = resolved.gross;
  if (gross.equals(ZERO)) {
    return { line: null, issue: null, ownTariff };
  }

  const amount: LineMoney = {
    gross,
    vat: vatFromGross(gross, vatRatePct),
  };
  const line = createProfitLine({
    type: ProfitLineType.RETURN_SHIPPING,
    level: ProfitLineLevel.PARCEL,
    orderItemId: null,
    certainty: ProfitLineCertainty.ESTIMATE,
    source: ProfitLineSource.RULE,
    amount,
    vatRatePct,
    inputs: {
      desi: desi.toString(),
      tariffKind: resolved.kind,
      carrierCode: trendyolCarrierCodeForKind(resolved.kind, reference.shipping),
      baremTier: pricedTrendyolBaremTier(resolved.kind, returnBaremTier),
      ...ownTariffLineInputs(ownTariff),
    },
    externalRecord: null,
  });

  return { line, issue: null, ownTariff };
}

/**
 * The overseas (micro-export) return tier whose inclusive band contains the unit sale,
 * or null when no tier in force on the order date covers it.
 */
function findOverseasReturnTier(
  tiers: readonly OverseasReturnTier[],
  unitSaleGross: Decimal,
): OverseasReturnTier | null {
  const tier = tiers.find(
    (candidate) =>
      candidate.minUnitSaleGross.lte(unitSaleGross) &&
      unitSaleGross.lte(candidate.maxUnitSaleGross),
  );
  return tier ?? null;
}

/**
 * Return legs for an export parcel. No domestic leg is written: the sale stays with
 * the seller and the commission is not refunded. Each accepted item is charged one
 * INTERNATIONAL_OPERATION_FEE: `max(0, accepted sale - accepted effective commission)`
 * times the tier rate for its rounded unit sale, rounded per item. VAT is assumed
 * zero. A fee that rounds to zero writes no line. An item whose unit sale no tier in
 * force covers (no tier version yet, or a gap) writes no line and records a blocking
 * REFERENCE_DATA_MISSING issue for that item instead of failing the parcel; it still
 * joins the returned-item set. While the commission VAT is unknown (a missing
 * COMMISSION_INVOICE definition, already recorded by the loader) no item gets a line
 * either, and no issue of its own.
 */
function estimateExportReturns(params: {
  readonly acceptedEntries: readonly AcceptedEntry[];
  readonly commissionByItem: ReadonlyMap<string, ProfitLine>;
  readonly reference: TrendyolReferenceData;
}): ReturnEstimate {
  const { acceptedEntries, commissionByItem, reference } = params;

  const lines: ProfitLine[] = [];
  const issues: ProfitIssue[] = [];
  const returnedItems: AllocationItem[] = [];

  for (const { item, acceptedQuantity } of acceptedEntries) {
    const ratio = new Decimal(acceptedQuantity).div(item.quantity);
    returnedItems.push({
      orderItemId: item.orderItemId,
      saleGross: roundMoney(item.saleGross.mul(ratio)),
      standaloneAmount: null,
    });

    const unitSaleGross = roundMoney(item.saleGross.div(item.quantity));
    const tier = findOverseasReturnTier(reference.fees.overseasReturnTiers, unitSaleGross);
    if (tier === null) {
      issues.push({
        code: ProfitIssueCode.REFERENCE_DATA_MISSING,
        orderItemId: item.orderItemId,
        detail: MISSING_EXPORT_RETURN_TIER_DETAIL,
      });
      continue;
    }

    // A missing COMMISSION_INVOICE definition (the loader recorded REFERENCE_DATA_MISSING)
    // left the item without a commission line, so the fee base is unknown: no line, rather
    // than one that reads the absent commission as zero.
    if (reference.fees.commissionVatRatePct === null) {
      continue;
    }
    const commissionLine = commissionByItem.get(item.orderItemId);
    const commissionGross = commissionLine === undefined ? ZERO : commissionLine.amount.gross;
    const acceptedSale = item.saleGross.mul(ratio);
    const acceptedCommission = commissionGross.mul(ratio);
    const gross = roundMoney(
      Decimal.max(ZERO, acceptedSale.sub(acceptedCommission)).mul(tier.ratePct).div(PERCENT),
    );

    if (!gross.equals(ZERO)) {
      const amount: LineMoney = { gross, vat: ZERO };
      lines.push(
        createProfitLine({
          type: ProfitLineType.INTERNATIONAL_OPERATION_FEE,
          level: ProfitLineLevel.ITEM,
          orderItemId: item.orderItemId,
          certainty: ProfitLineCertainty.ESTIMATE,
          source: ProfitLineSource.RULE,
          amount,
          vatRatePct: ZERO,
          inputs: { ratePct: tier.ratePct.toString(), vatAssumption: 'ZERO' },
          externalRecord: null,
        }),
      );
    }
  }

  // An export return has no return shipping leg.
  return { lines, issues, returnedItems, pricedFromOwnTariff: false };
}
