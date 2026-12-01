/**
 * Raw SQL CTE that computes per-variant shipping estimate inline with the
 * products list. The canonical algorithm lives in `shipping-estimator.service.ts`
 * (see `estimateShippingCostForVariant`); this SQL is a performance mirror to
 * avoid N+1 on a paginated products list (same pattern as cost-profile's
 * `current_cost_try` in `cost-aggregate.service.ts`). The equivalence test
 * `apps/api/tests/integration/shipping-estimator-equivalence.test.ts` asserts
 * the two implementations agree on every documented outcome state and on the
 * Barem table rule (deliveryDuration only, see `hasFastDeliverySetup`: table 1
 * within the window, table 2 otherwise).
 *
 * Parameters: $1 = organizationId, $2 = storeId, $3 = at (an ISO-8601 instant,
 * `at.toISOString()`; the store's default carrier is priced with its tariff
 * version in force at this instant, the latest effective_from <= $3)
 *
 * Returned row shape:
 *   { id, estimated_shipping_net, shipping_tariff_applied,
 *     shipping_estimate_status, shipping_carrier_code }
 *
 * The CTE returns one row per variant in the (organization, store) scope.
 * Callers join the result against the page of variants they have already
 * loaded; rows for variants outside the current page are simply ignored.
 * The store filter mirrors the sister `fetchCostAggregates`
 * (`cost-aggregate.service.ts`) constraint —
 * the products list endpoint is always store-scoped, so constraining at
 * the CTE level avoids scanning every variant in the org. The query plan
 * is dominated by the `(organization_id, store_id)` filter (indexed) plus
 * four LATERAL lookups: the tariff version in force (unique index
 * (carrier_id, effective_from), read backwards with LIMIT 1), then the own,
 * Barem and desi rows (own: the store's current own tariff version through the
 * unique index (store_id, version) read backwards, then its row through
 * (version_id, desi); Barem: (version_id, tier, min_order_amount,
 * max_order_amount); desi: (version_id, desi)). The carrier tariff version table
 * is global reference data and carries no tenant column; the own tariff tables are
 * tenant data, filtered by $1 / $2 like the variants. A carrier with no version
 * in force has a NULL version_id, so neither Barem nor desi resolves and the
 * status falls through to DESI_OVERFLOW; NO_CARRIER is only a missing default
 * carrier.
 * Barem parity: the lookup reads only the variant's Barem table (table 1 or 2);
 * when several bands of that table contain the price it takes the one with the
 * lowest min_order_amount, as the service does.
 *
 * CASE branch ordering for `shipping_estimate_status` mirrors the service's
 * resolver (`resolveTariffForDesi` in `@pazarsync/profit`):
 *   1. NO_CARRIER  (TRENDYOL_CONTRACT + null carrier) takes precedence over
 *      the NO_DESI check, as the resolver checks the carrier first.
 *   2. NO_DESI     (effective desi NULL: no seller override and no desi from
 *      the marketplace). Any stored desi is priced (a seller desi is at least 1).
 *   3. OWN_CONTRACT_EMPTY (OWN_CONTRACT + no row for the desi in the store's
 *      current own tariff version).
 *   4. OK          (any tariff resolved).
 *   5. DESI_OVERFLOW (fall-through).
 * The resolver's OWN_CONTRACT branch evaluates NO_DESI BEFORE
 * OWN_CONTRACT_EMPTY; the order above honours that on the OWN_CONTRACT
 * source by checking NO_DESI before OWN_CONTRACT_EMPTY.
 */
export const SHIPPING_ESTIMATE_CTE_SQL = `
WITH variant_with_carrier AS (
  SELECT pv.id, pv.store_id, pv.sale_price, pv.delivery_duration,
         pv.dimensional_weight_override, pv.synced_dimensional_weight,
         s.shipping_tariff_source, s.default_shipping_carrier_id,
         sc.code AS carrier_code,
         stv.id AS version_id, stv.supports_barem_destek, stv.max_barem_desi,
         stv.max_barem_eligible_delivery_duration,
         COALESCE(pv.dimensional_weight_override, pv.synced_dimensional_weight) AS eff_desi
  FROM product_variants pv
  JOIN stores s ON s.id = pv.store_id
  LEFT JOIN shipping_carriers sc ON sc.id = s.default_shipping_carrier_id
  -- The default carrier's tariff version in force at $3. effective_from is a
  -- timestamp without time zone that holds a UTC instant, so AT TIME ZONE 'UTC'
  -- only normalises $3 to that form; it is not a business-day computation.
  LEFT JOIN LATERAL (
    SELECT id, supports_barem_destek, max_barem_desi, max_barem_eligible_delivery_duration
      FROM shipping_tariff_versions
     WHERE carrier_id = s.default_shipping_carrier_id
       AND effective_from <= ($3::timestamptz AT TIME ZONE 'UTC')
     ORDER BY effective_from DESC
     LIMIT 1
  ) stv ON true
  WHERE pv.organization_id = $1::uuid
    AND pv.store_id = $2::uuid
),
estimates AS (
  SELECT
    vwc.id,
    -- Cast to text so Prisma's $queryRawUnsafe returns a string, matching
    -- the wire shape the validator expects (Decimal-as-string, consistent
    -- with every other monetary field on the response). Without ::text
    -- Prisma surfaces a Decimal object that the equivalence test must
    -- coerce by hand.
    (
      CASE
        WHEN vwc.shipping_tariff_source = 'OWN_CONTRACT' THEN own_tariff.price_net
        WHEN barem.price_net IS NOT NULL THEN barem.price_net
        ELSE desi_tariff.price_net
      END
    )::text AS estimated_shipping_net,
    CASE
      WHEN vwc.shipping_tariff_source = 'OWN_CONTRACT' AND own_tariff.price_net IS NOT NULL THEN 'OWN_CONTRACT'
      WHEN barem.price_net IS NOT NULL THEN 'BAREM'
      WHEN desi_tariff.price_net IS NOT NULL THEN 'NORMAL'
      ELSE NULL
    END AS shipping_tariff_applied,
    CASE
      WHEN vwc.shipping_tariff_source = 'TRENDYOL_CONTRACT'
           AND vwc.default_shipping_carrier_id IS NULL THEN 'NO_CARRIER'
      WHEN vwc.eff_desi IS NULL THEN 'NO_DESI'
      WHEN vwc.shipping_tariff_source = 'OWN_CONTRACT'
           AND own_tariff.price_net IS NULL THEN 'OWN_CONTRACT_EMPTY'
      -- own_tariff joins only on OWN_CONTRACT, barem and desi_tariff only on
      -- TRENDYOL_CONTRACT, so any resolved price is the store's own source.
      WHEN own_tariff.price_net IS NOT NULL
           OR barem.price_net IS NOT NULL
           OR desi_tariff.price_net IS NOT NULL THEN 'OK'
      ELSE 'DESI_OVERFLOW'
    END AS shipping_estimate_status,
    -- An own-tariff price is not sourced from a carrier: report 'OWN', the literal the
    -- TypeScript estimator (resolveTariffForDesi) returns, never the store's default
    -- carrier an OWN_CONTRACT store may still keep.
    CASE
      WHEN own_tariff.price_net IS NOT NULL THEN 'OWN'
      ELSE vwc.carrier_code
    END AS shipping_carrier_code,
    -- Effective desi (override ?? synced), text-cast like estimated_shipping_net.
    -- Carried for callers that persist ShippingEstimate.baseDesiAtEstimate; products-list
    -- ignores this column.
    vwc.eff_desi::text AS eff_desi
  FROM variant_with_carrier vwc
  -- The row for CEIL(eff_desi) of the store's current own tariff version: the
  -- version is chosen first (the highest number of this organization's store), then
  -- its row for the desi, so a desi only an older version holds, or a cleared current
  -- version, never resolves. The version subquery is uncorrelated (evaluated once).
  LEFT JOIN LATERAL (
    SELECT otr.price_net FROM own_shipping_tariff_rows otr
     WHERE otr.version_id = (
             SELECT otv.id FROM own_shipping_tariff_versions otv
              WHERE otv.organization_id = $1::uuid
                AND otv.store_id = $2::uuid
              ORDER BY otv.version DESC
              LIMIT 1
           )
       AND otr.organization_id = $1::uuid
       AND otr.store_id = $2::uuid
       AND otr.desi = CEIL(vwc.eff_desi)::int
     LIMIT 1
  ) own_tariff ON vwc.shipping_tariff_source = 'OWN_CONTRACT'
  LEFT JOIN LATERAL (
    SELECT sbt.price_net FROM shipping_barem_tariffs sbt
     WHERE sbt.version_id = vwc.version_id
       AND vwc.supports_barem_destek = true
       AND vwc.eff_desi <= vwc.max_barem_desi
       -- The Barem table mirrors hasFastDeliverySetup + resolveTrendyolCatalogBaremTier:
       -- a known deliveryDuration within the window is table 1, anything else (a NULL
       -- duration or window included) table 2. A version with no table 2 band finds
       -- no row here, so the variant falls back to the desi tariff.
       AND sbt.tier = CASE
             WHEN vwc.delivery_duration IS NOT NULL
                  AND vwc.delivery_duration <= vwc.max_barem_eligible_delivery_duration
               THEN 'TABLE_1'::"BaremTier"
             ELSE 'TABLE_2'::"BaremTier"
           END
       AND vwc.sale_price >= sbt.min_order_amount
       AND vwc.sale_price <= sbt.max_order_amount
     -- Lowest lower bound of the table first, like the service (the version's Barem
     -- rows come ordered by min_order_amount and it keeps the first of the table), so
     -- both paths pick the same band if bands of one table overlap.
     ORDER BY sbt.min_order_amount ASC
     LIMIT 1
  ) barem ON vwc.shipping_tariff_source = 'TRENDYOL_CONTRACT'
  LEFT JOIN LATERAL (
    SELECT price_net FROM shipping_desi_tariffs
     WHERE version_id = vwc.version_id AND desi = CEIL(vwc.eff_desi)::int
     LIMIT 1
  ) desi_tariff ON vwc.shipping_tariff_source = 'TRENDYOL_CONTRACT'
)
SELECT id, estimated_shipping_net, shipping_tariff_applied, shipping_estimate_status, shipping_carrier_code, eff_desi
FROM estimates;
` as const;

/**
 * Wire shape of one row from `SHIPPING_ESTIMATE_CTE_SQL`. Exported alongside
 * the SQL so callers (the products list service + the equivalence test)
 * share a single source of truth for the column types.
 */
export interface ShippingEstimateRow {
  id: string;
  estimated_shipping_net: string | null;
  shipping_tariff_applied: 'NORMAL' | 'BAREM' | 'OWN_CONTRACT' | null;
  shipping_estimate_status:
    | 'OK'
    | 'NO_CARRIER'
    | 'NO_DESI'
    | 'OWN_CONTRACT_EMPTY'
    | 'DESI_OVERFLOW';
  shipping_carrier_code: string | null;
  /** Effective desi (override ?? synced), text-cast. Null only if both are null. */
  eff_desi: string | null;
}
