import { describe, expect, it } from 'vitest';

import { readMigrationSql } from '../../helpers/workbook-migrations';

/**
 * The `profit_rule_cutovers` migration creates the rule enum and the cutover table,
 * closes the table to the client roles, and nothing else. A rule without a row is not
 * in force, and the row is written only by the operator script at release: a row
 * inserted by the migration would put days that have already closed under the new
 * rule on every database it runs on. The drift check compares only the schema shape,
 * so this test pins the text itself.
 */

const MIGRATION_FOLDER = /^\d+_profit_rule_cutovers$/;

/** Collapses every whitespace run to one space, so line breaks and indentation never matter. */
function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** The statements of `sql` (comments already stripped), whitespace collapsed, without the `;`. */
function statementsOf(sql: string): string[] {
  return sql
    .split(';')
    .map(collapseWhitespace)
    .filter((statement) => statement.length > 0);
}

/** The one statement that starts with `prefix`; fails the test otherwise. */
function onlyStatementStartingWith(statements: readonly string[], prefix: string): string {
  const matches = statements.filter((statement) => statement.startsWith(prefix));
  expect(matches).toHaveLength(1);
  const [only] = matches;
  if (only === undefined) throw new Error(`no statement starts with ${prefix}`);
  return only;
}

describe('profit_rule_cutovers migration', () => {
  const statements = statementsOf(readMigrationSql(MIGRATION_FOLDER));

  it('creates the ProfitRule enum with the purchase cost rule as its only member', () => {
    expect(statements).toContain(`CREATE TYPE "ProfitRule" AS ENUM ('PURCHASE_COST_REQUIRED')`);
  });

  it('creates the cutover table keyed by the rule, with a required day-start instant', () => {
    const create = onlyStatementStartingWith(statements, 'CREATE TABLE "profit_rule_cutovers"');

    expect(create).toContain('"rule" "ProfitRule" NOT NULL');
    expect(create).toContain('"effective_from" TIMESTAMP(3) NOT NULL');
    expect(create).toContain('"created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP');
    expect(create).toContain('"updated_at" TIMESTAMP(3) NOT NULL');
    expect(create).toContain('PRIMARY KEY ("rule")');
  });

  it('closes the table to the client roles until apply-policies adds the read policy', () => {
    expect(statements).toContain('ALTER TABLE "profit_rule_cutovers" ENABLE ROW LEVEL SECURITY');
  });

  it('holds only the enum, the table and its RLS switch: no row is inserted', () => {
    expect(statements.some((statement) => /\bINSERT\b/i.test(statement))).toBe(false);
    expect(statements).toHaveLength(3);
  });
});
