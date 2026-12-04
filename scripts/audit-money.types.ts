export type Severity = 'error';

/** A single numeric-coercion hit inside the Decimal-only money core. */
export interface MoneyViolation {
  severity: Severity;
  /** Repo-relative path. */
  file: string;
  /** 1-based line number. */
  line: number;
  /** 1-based column of the matched token. */
  column: number;
  /** The coercion token that matched (e.g. `Number(`, `parseFloat(`, `unary +`). */
  pattern: string;
  /** The trimmed source line, for context. */
  snippet: string;
  message: string;
}

/** An ALLOWED entry whose snippet matched no coercion hit in its file, or that repeats an earlier entry. */
export interface StaleExemption {
  /** Repo-relative path, as written in the ALLOWED entry. */
  file: string;
  /** The ALLOWED entry's snippet that no longer matches any coercion line. */
  snippet: string;
}

/** An ALLOWED entry whose snippet matched coercion hits on more than one line. */
export interface AmbiguousExemption {
  /** Repo-relative path, as written in the ALLOWED entry. */
  file: string;
  /** The ALLOWED entry's snippet that matches several coercion lines. */
  snippet: string;
  /** 1-based line numbers the snippet matched, ascending. */
  lines: number[];
}

export interface MoneyAuditReport {
  /** Repo-relative roots that were scanned. */
  roots: string[];
  /** How many .ts source files were read. */
  scannedFiles: number;
  violations: MoneyViolation[];
  /** ALLOWED entries that match no coercion line (fail the gate). */
  staleExemptions: StaleExemption[];
  /** ALLOWED entries that match more than one coercion line (fail the gate). */
  ambiguousExemptions: AmbiguousExemption[];
}
