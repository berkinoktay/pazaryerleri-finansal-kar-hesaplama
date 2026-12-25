/**
 * Profit engine version. Stamped onto every profit statement so a stored result
 * can be told apart from one produced by a later engine. Bump when a change to the
 * engine would alter the computed numbers for the same inputs.
 *
 * 3: statements of excluded orders no longer carry a net profit or margins.
 * 4: every statement records a reconciliation status derived from its selected lines.
 * 5: tariff period bounds are matched at the real instant on a half-open interval,
 *    so an order near a period boundary can resolve to a different commission band.
 * 6: the order's own carrier (matched from its cargoProviderName) drives the shipping
 *    estimate instead of always the store's default carrier.
 * 7: an order's commission no longer consults product tariff bands; the chain is the
 *    order rate, then the synced product rate, then the category rule.
 * 8: an order whose carrier Trendyol does not name recognizably gets a zero shipping
 *    estimate (recording the reason) instead of the store default or an unavailable gap.
 * 9: an order whose carrier is not recognized records a non-blocking CARRIER_NOT_RECOGNIZED
 *    issue, and a seller-cargo-agreement order on a Trendyol-contract store keeps its
 *    shipping as an estimate with a non-blocking seller-cargo warning issue (retired in 13).
 * 10: a stored order reads the product and seller inputs captured when it was first
 *     computed (order profit snapshot) instead of their live values.
 * 11: Barem picks table 1 or table 2 by the order's fast-delivery promise and whether it
 *     shipped by Trendyol's agreed ship-by date (two-tier versions only); a return of an
 *     order that went out at table 1 is priced at table 1 when the version says so.
 * 12: a not-recognized carrier on a Trendyol-agreement order blocks the profit (no zero
 *     shipping line, and no zero return shipping line either: the return leg records
 *     RETURN_CARRIER_NOT_RECOGNIZED; a seller-cargo-agreement order is exempt); a carrier
 *     with no tariff version in force reports NO_TARIFF_VERSION; a missing fee definition
 *     or micro-export return tier records REFERENCE_DATA_MISSING and leaves that fee out
 *     instead of throwing, so every order gets a statement; that issue holds reconciliation
 *     like a settlement gap, and an export return fee is not written while the commission
 *     VAT is unknown. Each statement view keeps its own issues: in the best-known view a
 *     cargo invoice lifts the carrier and shipping-estimate causes of the leg it bills.
 * 13: an order's own seller cargo agreement flag decides its shipping tariff: a
 *     seller-agreement order (Alternative Delivery included) is priced from the seller's
 *     own versioned tariff (the version in force at the end of the order's business day,
 *     else the first later version holding the desi), every other order from the Trendyol
 *     tariff; each own-tariff leg is confirmed by its cycle's payment order (the sale one
 *     the outbound, the return one the return leg); the seller-cargo warning issue is
 *     retired, so its zero shipping lines and settlement exemption are gone.
 * 14: a line is costed only by a purchase cost (a quick amount or a product cost profile)
 *     for orders whose business day starts at or after the stored cutover; an extra
 *     expense alone leaves the item MISSING_COST. Earlier days keep the previous rule.
 * 15: a cost line is the version's amount times the quantity of the product's link to the
 *     profile times the ordered quantity, and records that link quantity in its inputs. An
 *     order whose links all have quantity 1 keeps its amounts.
 * 16: an extra expense whose version is charged once per order is written once per parcel
 *     and profile, split equally over the active items, for orders whose business day
 *     starts at or after the stored cutover; earlier days charge it for every unit. The
 *     cost total and the return on cost include it, and the return on cost is empty when
 *     the net product cost is zero. A cost line records in its inputs the basis it was charged by.
 * 17: an accepted return takes back only the purchase cost, in proportion to the returned
 *     units, for orders whose business day starts at or after the stored cutover; extra
 *     expenses charged per unit stay spent with their input VAT, and the cost return records
 *     the profile and version of the line it takes back. Earlier days take back every cost
 *     line. The return on cost is empty when no cost is left on units that were not returned;
 *     an export return takes back no cost, so such an order keeps it.
 * 18: a cost line also records its version id, its unit amount and whether it was a quick
 *     amount, and a cost whose amount is zero writes a line of 0.00 (and a per-order one its
 *     zero shares). No amount, issue or status changes.
 */
export const PROFIT_ENGINE_VERSION = 18;
