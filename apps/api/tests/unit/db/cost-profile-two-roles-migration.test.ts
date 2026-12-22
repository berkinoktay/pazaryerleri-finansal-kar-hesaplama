import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { readMigrationSql } from '../../helpers/workbook-migrations';

/**
 * The `cost_profile_two_roles` migration shrinks `CostProfileType` to COGS and OTHER
 * and `ProfitLineType` to its single extra-expense line type. Prisma's own enum
 * conversion casts `"type"::text` straight to the new enum, which fails on every row
 * of a retired label, so the SQL is hand-edited into one transaction that maps each
 * retired label with a CASE and rewrites the labels stored in `profit_lines.inputs`.
 * The drift check replays migrations on an empty database and the test database is
 * built with `prisma db push`, so neither executes the mapping on real rows: this test
 * pins the text itself.
 */

const REPO_ROOT = resolve(__dirname, '../../../../..');
const CHECK_CONSTRAINTS_FILE = resolve(REPO_ROOT, 'supabase/sql/check-constraints.sql');

const MIGRATION_FOLDER = /^\d+_cost_profile_two_roles$/;
const SCOPE_SHAPE_CHECK = 'cost_profiles_scope_shape_check';

const RETIRED_PROFILE_TYPES = "IN ('PACKAGING', 'SHIPPING', 'SOFTWARE', 'MARKETING')";
const RETIRED_LINE_TYPES =
  "IN ('COST_PACKAGING', 'COST_SHIPPING', 'COST_SOFTWARE', 'COST_MARKETING')";
const RETIRED_LINE_TYPE_NAMES = [
  'COST_PACKAGING',
  'COST_SHIPPING',
  'COST_SOFTWARE',
  'COST_MARKETING',
] as const;
const KEPT_COST_LINE_TYPES = ['COST_COGS', 'COST_OTHER', 'COST_RETURN'] as const;

const PROFILE_TYPE_CASE = `WHEN "type"::text = 'COGS' THEN 'COGS' ELSE 'OTHER' END`;
const LINE_TYPE_CASE = `THEN 'COST_OTHER' ELSE "type"::text END`;

const ALTER_COLUMN_TYPE_PATTERN = /^ALTER TABLE "([a-z_]+)" ALTER COLUMN "type" TYPE /;
const CHECK_BODY_PATTERN = /CHECK \(.*$/;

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

/** The index of the one statement that satisfies `predicate`; fails the test otherwise. */
function indexOfOnly(statements: readonly string[], predicate: (s: string) => boolean): number {
  const indexes = statements.flatMap((statement, index) => (predicate(statement) ? [index] : []));
  expect(indexes).toHaveLength(1);
  const [only] = indexes;
  if (only === undefined) throw new Error('statement not found');
  return only;
}

/** The `CHECK (...)` text of an `ADD CONSTRAINT cost_profiles_scope_shape_check` statement. */
function checkBodyOf(statement: string): string {
  const body = CHECK_BODY_PATTERN.exec(statement)?.[0];
  if (body === undefined) throw new Error(`no CHECK body in: ${statement}`);
  return body;
}

/** The scope shape CHECK as supabase/sql/check-constraints.sql writes it. */
function policyCheckBody(): string {
  const statements = statementsOf(
    readFileSync(CHECK_CONSTRAINTS_FILE, 'utf8').replace(/--[^\n]*/g, ''),
  );
  const add =
    statements[indexOfOnly(statements, (s) => s.includes(`ADD CONSTRAINT ${SCOPE_SHAPE_CHECK}`))];
  if (add === undefined) throw new Error('scope shape check not found in check-constraints.sql');
  return checkBodyOf(add);
}

describe('cost_profile_two_roles migration SQL', () => {
  const statements = statementsOf(readMigrationSql(MIGRATION_FOLDER));
  const at = (index: number): string => statements[index] ?? '';

  it('runs as one transaction: BEGIN first, COMMIT last, no other transaction control', () => {
    expect(statements[0]).toBe('BEGIN');
    expect(statements.at(-1)).toBe('COMMIT');
    expect(statements.filter((s) => s === 'BEGIN')).toHaveLength(1);
    expect(statements.filter((s) => s === 'COMMIT')).toHaveLength(1);
  });

  it('creates the two-value cost profile type', () => {
    expect(statements).toContain(`CREATE TYPE "CostProfileType_new" AS ENUM ('COGS', 'OTHER')`);
  });

  it('creates the profit line type without the four retired cost line types', () => {
    const create = at(
      indexOfOnly(statements, (s) => s.startsWith('CREATE TYPE "ProfitLineType_new"')),
    );
    for (const kept of KEPT_COST_LINE_TYPES) {
      expect(create).toContain(`'${kept}'`);
    }
    for (const retired of RETIRED_LINE_TYPE_NAMES) {
      expect(create).not.toContain(retired);
    }
  });

  it('converts the three type columns with a CASE that maps every retired label', () => {
    const alters = statements.filter((s) => ALTER_COLUMN_TYPE_PATTERN.test(s));
    expect(alters.map((s) => ALTER_COLUMN_TYPE_PATTERN.exec(s)?.[1])).toEqual([
      'cost_profiles',
      'cost_profile_versions',
      'profit_lines',
    ]);
    for (const alter of alters) {
      expect(alter).toContain('USING (CASE');
    }
    const [profiles, versions, lines] = alters;
    expect(profiles).toContain(PROFILE_TYPE_CASE);
    expect(profiles).toContain('::"CostProfileType_new"');
    expect(versions).toContain(PROFILE_TYPE_CASE);
    expect(versions).toContain('::"CostProfileType_new"');
    expect(lines).toContain(RETIRED_LINE_TYPES);
    expect(lines).toContain(LINE_TYPE_CASE);
    expect(lines).toContain('::"ProfitLineType_new"');
  });

  it('drops the scope shape check before the conversion and re-adds the policy text after it', () => {
    const drop = indexOfOnly(
      statements,
      (s) => s === `ALTER TABLE "cost_profiles" DROP CONSTRAINT IF EXISTS "${SCOPE_SHAPE_CHECK}"`,
    );
    const alterProfiles = indexOfOnly(statements, (s) =>
      s.startsWith('ALTER TABLE "cost_profiles" ALTER COLUMN "type" TYPE'),
    );
    const dropOldType = indexOfOnly(
      statements,
      (s) => s === 'DROP TYPE "public"."CostProfileType_old"',
    );
    const add = indexOfOnly(statements, (s) =>
      s.startsWith(`ALTER TABLE "cost_profiles" ADD CONSTRAINT "${SCOPE_SHAPE_CHECK}"`),
    );
    expect(drop).toBeLessThan(alterProfiles);
    expect(add).toBeGreaterThan(dropOldType);
    expect(checkBodyOf(at(add))).toBe(policyCheckBody());
  });

  it('rewrites the retired labels stored inside profit_lines.inputs', () => {
    const updates = statements.filter((s) => s.startsWith('UPDATE "profit_lines"'));
    expect(updates).toHaveLength(2);
    const profileType = updates.find((s) => s.includes(`'{profileType}', '"OTHER"'::jsonb`));
    const returnOf = updates.find((s) => s.includes(`'{returnOf}', '"COST_OTHER"'::jsonb`));
    expect(profileType).toContain(`"inputs"->>'profileType' ${RETIRED_PROFILE_TYPES}`);
    expect(returnOf).toContain(`"inputs"->>'returnOf' ${RETIRED_LINE_TYPES}`);
    for (const update of updates) {
      expect(update).toContain('"updated_at" = now()');
    }
  });

  it('drops both old enum types', () => {
    expect(statements).toContain('DROP TYPE "public"."CostProfileType_old"');
    expect(statements).toContain('DROP TYPE "public"."ProfitLineType_old"');
  });
});
