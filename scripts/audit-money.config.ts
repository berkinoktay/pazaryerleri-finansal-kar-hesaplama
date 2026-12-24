/**
 * Tuning knobs for `scripts/audit-money.ts`.
 *
 * The money gate scans the Decimal-only profit core for numeric-coercion
 * tokens that escape decimal.js (`Number(`, `parseFloat(`, `parseInt(`,
 * `.toNumber(`, and unary `+`). Money math MUST stay in Decimal end to end;
 * a single coercion in this surface silently reintroduces floating-point
 * error into the product's core promise ("how much did I actually make?").
 *
 * ROOTS is intentionally narrow. apps/api services legitimately coerce
 * integer row counts (`Number(row.profile_count)`) and the desi weight tier
 * (`Math.ceil(desi.toNumber())`) -- neither is money, both would be false
 * positives. Widen ROOTS only alongside an ALLOWED entry for each non-money
 * coercion you drag in. (The desi tier resolver moved into packages/profit/src
 * with the shipping-into-profit-estimate work, so its desi-ceil now lives in
 * ROOTS and carries an ALLOWED entry below.)
 *
 * To exempt a genuinely-legitimate coercion, add an ALLOWED entry keyed by
 * repo-relative file + the exact trimmed source line (`snippet`), with a
 * reason. Matching by line text, not line number, keeps an exemption valid
 * when lines are added or removed elsewhere in the file. Every entry must match
 * exactly one coercion line of its file: an entry that matches none (stale) or
 * several identical lines (ambiguous) fails the gate, so the list cannot
 * silently drift. An audited exception in this file beats an unaudited
 * `// eslint-disable` in the source.
 *
 * Policy lives here; the runner (`audit-money.ts`) does not change to tune.
 */

/** Repo-relative directories scanned recursively for `*.ts` (excluding tests). */
export const ROOTS = ['packages/profit/src', 'packages/order-sync/src'] as const;

export interface AllowedCoercion {
  /** Repo-relative path, exactly as the runner reports it. */
  readonly file: string;
  /**
   * The exempted source line, trimmed: exactly the `snippet` the runner reports
   * for the hit. Compared by exact string equality (no substring, no regex);
   * one entry covers every coercion hit on its matching line.
   */
  readonly snippet: string;
  /** Why this coercion is not a money bug (non-money integer, index, etc.). */
  readonly reason: string;
}

/**
 * Audited exemptions. The money math itself stays coercion-free, which is
 * exactly the invariant this gate pins; each entry documents one non-money
 * coercion. Add entries here (never silence in source) when a legitimate
 * non-money coercion lands in ROOTS. Each entry must match exactly one coercion
 * line of its file and appear once, otherwise the gate fails as a stale or
 * ambiguous exemption.
 */
export const ALLOWED: readonly AllowedCoercion[] = [
  {
    file: 'packages/profit/src/shipping/resolve-tariff.ts',
    snippet: 'return Math.ceil(desi.toNumber());',
    reason:
      'desi is a dimensional-weight quantity, NOT money. Math.ceil(desi.toNumber()) yields the ' +
      "integer desi tier for the own_shipping_tariff_rows Int key lookup and the tariff version's " +
      'Int desi rows. Both hold a JS number, so the coercion is unavoidable and non-money. Exactly the ' +
      'desi-tier false positive this gate anticipates; the resolver moved into ROOTS with PR shipping.',
  },
  {
    file: 'packages/profit/src/read/item-cost-components.ts',
    snippet: 'const quantity = Number(text);',
    reason:
      'A link quantity or a returned quantity, NOT money: a profit line records it as text, and the ' +
      'read layer returns it as an integer. Only a text of decimal digits reaches the coercion, the ' +
      'result must be a positive integer, and no amount is multiplied by it.',
  },
] as const;
