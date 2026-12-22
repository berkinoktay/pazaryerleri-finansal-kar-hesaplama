import { Decimal } from 'decimal.js';
import type { Prisma } from '@pazarsync/db';
import { Platform } from '@pazarsync/db/enums';
import { resolveProfitSettings, type ResolvedProfitSettings } from '@pazarsync/utils';

import { type ItemCostProfileInput } from '../core/seller-costs/build-seller-cost-lines';
import { type ProfitRuleCutovers } from '../core/seller-costs/purchase-cost-rule';
import { isTrendyolBaremEligible } from '../marketplaces/trendyol/barem-eligibility';
import { type TrendyolScenarioBase } from '../marketplaces/trendyol/scenario';
import { type TrendyolReferenceData } from '../marketplaces/trendyol/trendyol-inputs';
import { loadShippingTariffVersion } from '../shipping/tariff-version';
import { UnsupportedPlatformError } from './errors';
import { loadProfitRuleCutovers } from './profit-rule-cutovers';
import {
  buildShippingTariff,
  decOrNull,
  loadCommissionRulesForCategories,
  loadCostProfilesByVariant,
  loadFeeParams,
} from './trendyol-reference-loaders';

/**
 * The Turkish standard VAT rate (percent) a scenario uses when a variant carries no
 * explicit sale VAT rate. Replaces the legacy `?? 20` literal of the product-pricing
 * assembly; a variant's own rate always wins when present.
 */
const DEFAULT_SALE_VAT_RATE_PCT = 20;

/**
 * The outcome of loading one variant's scenario base. `VARIANT_NOT_FOUND` is the
 * only unavailable reason: a variant that is not this organization and store's. A
 * missing carrier, a missing desi or a missing commission rule are NOT load
 * failures -- they surface as estimate issues when the base is evaluated, exactly
 * as they do for a stored order.
 */
export type ScenarioLoadResult =
  | { readonly kind: 'ready'; readonly base: TrendyolScenarioBase }
  | { readonly kind: 'unavailable'; readonly reason: 'VARIANT_NOT_FOUND' };

/** One variant to price. */
interface ScenarioVariantRequest {
  readonly variantId: string;
}

/** The variant columns the scenario base reads, with its product's category and brand. */
interface VariantForScenario {
  readonly id: string;
  readonly barcode: string;
  readonly vatRate: number | null;
  readonly isDigital: boolean;
  readonly syncedCommissionRate: Prisma.Decimal | null;
  readonly syncedDimensionalWeight: Prisma.Decimal | null;
  readonly dimensionalWeightOverride: Prisma.Decimal | null;
  readonly deliveryDuration: number | null;
  readonly product: { readonly categoryId: bigint | null; readonly brandId: bigint | null };
}

/** The store columns the scenario base reads, with its default shipping carrier. */
interface StoreForScenario {
  readonly platform: Platform;
  readonly shippingTariffSource: TrendyolReferenceData['shipping']['source'];
  readonly profitSettings: Prisma.JsonValue;
  readonly defaultShippingCarrier: { readonly id: string; readonly code: string } | null;
}

/** Builds one variant's scenario base from the pre-loaded, store-wide reference data. */
function buildScenarioBase(params: {
  readonly variant: VariantForScenario;
  readonly scenarioDate: Date;
  readonly carrierMaxBaremDurationDays: number | null;
  readonly reference: TrendyolReferenceData;
  readonly settings: ResolvedProfitSettings;
  readonly costs: readonly ItemCostProfileInput[];
  readonly cutovers: ProfitRuleCutovers;
}): TrendyolScenarioBase {
  const { variant, scenarioDate, carrierMaxBaremDurationDays, reference, settings, costs } = params;

  return {
    product: {
      variantId: variant.id,
      barcode: variant.barcode,
      saleVatRatePct: new Decimal(variant.vatRate ?? DEFAULT_SALE_VAT_RATE_PCT),
      // The user override wins when set, else the synced desi; both null = no desi
      // (the engine reports UNKNOWN_DESI). Any stored value counts, a stored 0
      // included (a seller desi is at least 1).
      unitDesi: decOrNull(variant.dimensionalWeightOverride ?? variant.syncedDimensionalWeight),
      isDigital: variant.isDigital,
      categoryId: variant.product.categoryId?.toString() ?? null,
      brandId: variant.product.brandId?.toString() ?? null,
      syncedCommissionRatePct: decOrNull(variant.syncedCommissionRate),
    },
    quantity: 1,
    commissionRatePctOverride: null,
    scenarioDate,
    fastDelivery: isTrendyolBaremEligible({
      deliveryDurationDays: variant.deliveryDuration,
      carrierMaxBaremDurationDays,
    }),
    isExportSale: false,
    reference,
    costs,
    settings,
    cutovers: params.cutovers,
  };
}

/**
 * Builds the scenario input (`TrendyolScenarioBase`) for many variants of one store
 * in one pass, sharing the order loader's sub-loaders. Reads only, with a constant
 * number of queries regardless of how many variants are passed: the store, the
 * variants, their cost profiles, the commission rules, the fee + shipping reference and
 * the profit rule cutovers are each read once.
 *
 * Each variant's base prices one unit (`quantity: 1`) at the given `scenarioDate`,
 * with no commission override and as a domestic (non-export) sale; the screen that
 * calls `evaluateTrendyolScenario` supplies its own unit price and rate override.
 * Barem eligibility, the store's profit settings and the variant's attached cost
 * profiles (dropping any without a version) all come from here. Tariff bands are never
 * resolved here -- a campaign screen passes its chosen band rate as the override.
 *
 * A variant that is not this organization and store's is `VARIANT_NOT_FOUND`. A
 * missing carrier, desi or commission rule is not a failure -- it surfaces as an
 * estimate issue on evaluation. A store-wide fee reference problem throws (unlike a
 * stored order, which records it as a REFERENCE_DATA_MISSING issue instead):
 * `FeeDefinitionNotFoundError` when no fee definition covers the date,
 * `IncompleteFeeDefinitionError` when a used definition lacks its amount; the caller
 * turns that into empty profit with a log. A store that is not Trendyol throws
 * `UnsupportedPlatformError`.
 */
export async function loadTrendyolScenarioBases(
  tx: Prisma.TransactionClient,
  params: {
    readonly organizationId: string;
    readonly storeId: string;
    readonly scenarioDate: Date;
    readonly variants: readonly ScenarioVariantRequest[];
  },
): Promise<ReadonlyMap<string, ScenarioLoadResult>> {
  const { organizationId, storeId, scenarioDate, variants } = params;

  const result = new Map<string, ScenarioLoadResult>();

  const store = await tx.store.findFirst({
    where: { id: storeId, organizationId },
    include: { defaultShippingCarrier: true },
  });
  // No store for this organization means none of its variants are either: every
  // request degrades to VARIANT_NOT_FOUND rather than throwing.
  if (store === null) {
    for (const request of variants) {
      result.set(request.variantId, { kind: 'unavailable', reason: 'VARIANT_NOT_FOUND' });
    }
    return result;
  }
  if (store.platform !== Platform.TRENDYOL) {
    throw new UnsupportedPlatformError(store.platform);
  }

  const variantIds = [...new Set(variants.map((request) => request.variantId))];
  const rows = await tx.productVariant.findMany({
    where: { organizationId, storeId, id: { in: variantIds } },
    include: { product: true },
  });
  const variantById = new Map<string, VariantForScenario>(rows.map((row) => [row.id, row]));

  // Every found variant is priced from one shared reference load; a request for a
  // variant that is not this store's is VARIANT_NOT_FOUND.
  const foundVariants = rows;
  if (foundVariants.length === 0) {
    for (const request of variants) {
      result.set(request.variantId, { kind: 'unavailable', reason: 'VARIANT_NOT_FOUND' });
    }
    return result;
  }

  // Store-wide reference, read once and shared by every variant's base. The reads
  // run sequentially (not Promise.all), exactly like the order loader: this loader
  // takes a Prisma.TransactionClient and a caller may run it inside an interactive
  // transaction, where concurrent queries would contend on the single connection.
  const fees = await loadFeeParams(tx, {
    orderDate: scenarioDate,
    isExport: false,
    fastDeliveryType: null,
  });
  // The default carrier's tariff version in force on the scenario date, read once:
  // the desi/Barem prices and the Barem delivery window both come from this one
  // version, so they can never mix two versions. No carrier or no version in force
  // -> no Barem window, which makes no variant Barem-eligible.
  const carrier: StoreForScenario['defaultShippingCarrier'] = store.defaultShippingCarrier;
  const version =
    carrier === null
      ? null
      : await loadShippingTariffVersion(tx, { carrierId: carrier.id, at: scenarioDate });
  const shipping = await buildShippingTariff(tx, {
    organizationId,
    storeId,
    source: store.shippingTariffSource,
    carrier,
    version,
    // An order-less screen prices with the store's current own tariff version.
    ownTariff: { kind: 'current' },
  });
  const carrierMaxBaremDurationDays = version?.maxBaremEligibleDeliveryDuration ?? null;
  const commission = await loadCommissionRulesForCategories(tx, {
    categoryIds: foundVariants
      .map((variant) => variant.product.categoryId)
      .filter((categoryId): categoryId is bigint => categoryId !== null),
  });
  const costProfilesByVariant = await loadCostProfilesByVariant(tx, {
    organizationId,
    variantIds: foundVariants.map((variant) => variant.id),
  });
  // The stored profit rule cutovers, judged at the scenario date's business-day end like
  // an order of that date.
  const cutovers = await loadProfitRuleCutovers(tx);

  const reference: TrendyolReferenceData = { fees, shipping, commission };
  const settings = resolveProfitSettings(store.profitSettings);

  for (const request of variants) {
    const variant = variantById.get(request.variantId);
    if (variant === undefined) {
      result.set(request.variantId, { kind: 'unavailable', reason: 'VARIANT_NOT_FOUND' });
      continue;
    }
    const base = buildScenarioBase({
      variant,
      scenarioDate,
      carrierMaxBaremDurationDays,
      reference,
      settings,
      costs: costProfilesByVariant.get(variant.id) ?? [],
      cutovers,
    });
    result.set(request.variantId, { kind: 'ready', base });
  }

  return result;
}
