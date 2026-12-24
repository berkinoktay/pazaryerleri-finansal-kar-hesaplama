// Guard: every cost version states how its cost is charged. The database column
// `cost_profile_versions.charge_basis` defaults to PER_UNIT, and the profit engine reads
// the basis from the version in force, never from the profile. A writer that forgot the
// column would therefore turn a once-per-order expense into a per-unit one, without an
// error, on every order its version prices (a rename, an archive or a restore included).
//
// This test reads every production source file of the backend, the worker and the shared
// packages and fails on:
// - a `costProfileVersion` create whose row data names neither `chargeBasis` nor
//   `versionSnapshotOf`, the cost-profile service's helper that copies the basis from the
//   profile row;
// - any version written another way, with or without the basis: nested under the `versions`
//   relation of a cost profile, or by a raw SQL insert. Every version goes through
//   `costProfileVersion`, where this test can judge it.
// It reads text, not types: a delegate or a nested write hidden behind a variable is not
// seen. Test files, test helpers and generated code are not scanned: their fixtures may
// rely on the column default.

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(here, '../../../..');

const APP_SOURCE_ROOTS = ['apps/api/src', 'apps/sync-worker/src'] as const;
const PACKAGES_DIR = 'packages';
const EXCLUDED_DIRS = new Set(['__tests__', 'generated', 'node_modules']);

// A write of new version rows: create, createMany, createManyAndReturn or upsert.
const VERSION_WRITE_RE = /\bcostProfileVersion\s*\.\s*(create\w*|upsert)\s*\(/g;
const NAMES_BASIS_RE = /\b(?:chargeBasis|versionSnapshotOf)\b/;

// The two other ways to add a version row. `versions` is the relation of CostProfile.
const VERSIONS_RELATION_RE = /\bversions\s*:\s*\{/g;
const NESTED_CREATE_KEYS = ['create', 'createMany', 'connectOrCreate', 'upsert'] as const;
const RAW_INSERT_RE = /\binsert\s+into\s+(?:"?public"?\s*\.\s*)?"?cost_profile_versions\b/gi;

const OPENING_BRACKETS = '([{';
const CLOSING_BRACKETS = ')]}';

/** Blanks line comments and block comment lines, keeping the line count. */
function withoutComments(source: string): string {
  return source.replace(/(^|[ \t])\/\/.*$/gm, '$1').replace(/^[ \t]*(?:\/\*|\*).*$/gm, '');
}

interface VersionWrite {
  readonly line: number;
  readonly namesBasis: boolean;
}

/** The text from `start` up to the bracket that closes the block `start` is in. */
function restOfBlock(code: string, start: number): string {
  let depth = 1;
  let end = start;
  while (end < code.length) {
    if (OPENING_BRACKETS.includes(code.charAt(end))) depth += 1;
    if (CLOSING_BRACKETS.includes(code.charAt(end))) depth -= 1;
    if (depth === 0) break;
    end += 1;
  }
  return code.slice(start, end);
}

/** The own properties of an object literal as `key: value` texts, nested ones not split. */
function propertiesOf(objectLiteral: string): string[] {
  const properties: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of objectLiteral) {
    if (CLOSING_BRACKETS.includes(char)) depth -= 1;
    if (depth === 1 && char === ',') {
      properties.push(current.trim());
      current = '';
    } else if (depth > 0) {
      current += char;
    }
    if (OPENING_BRACKETS.includes(char)) depth += 1;
  }
  return [...properties, current.trim()];
}

function hasKey(property: string, key: string): boolean {
  return new RegExp(`^${key}\\s*(?::|$)`).test(property);
}

/**
 * Every version write of a source text. A direct write names the basis only when its row
 * data does (`create` of an upsert, `data` of the others), so a `select` of the column does
 * not count. A nested write and a raw insert never pass.
 */
function versionWrites(source: string): VersionWrite[] {
  const code = withoutComments(source);
  const lineOf = (index: number): number => code.slice(0, index).split('\n').length;

  const direct = [...code.matchAll(VERSION_WRITE_RE)].map((match) => {
    const rowKey = match[1] === 'upsert' ? 'create' : 'data';
    const rowData = propertiesOf(restOfBlock(code, match.index + match[0].length)).find(
      (property) => hasKey(property, rowKey),
    );
    return {
      line: lineOf(match.index),
      namesBasis: rowData !== undefined && NAMES_BASIS_RE.test(rowData),
    };
  });
  const nested = [...code.matchAll(VERSIONS_RELATION_RE)]
    .filter((match) => {
      const relation = restOfBlock(code, match.index + match[0].length);
      return propertiesOf(`{${relation}}`).some((property) =>
        NESTED_CREATE_KEYS.some((key) => hasKey(property, key)),
      );
    })
    .map((match) => ({ line: lineOf(match.index), namesBasis: false }));
  const raw = [...code.matchAll(RAW_INSERT_RE)].map((match) => ({
    line: lineOf(match.index),
    namesBasis: false,
  }));

  return [...direct, ...nested, ...raw];
}

/** The production `.ts` files of the scanned roots, as repo-relative paths. */
function productionSources(): string[] {
  const packageRoots = readdirSync(path.join(REPO_ROOT, PACKAGES_DIR)).map((name) =>
    path.join(PACKAGES_DIR, name, 'src'),
  );
  return [...APP_SOURCE_ROOTS, ...packageRoots]
    .filter((root) => existsSync(path.join(REPO_ROOT, root)))
    .flatMap((root) =>
      readdirSync(path.join(REPO_ROOT, root), { recursive: true, encoding: 'utf8' })
        .filter((file) => !file.split(path.sep).some((part) => EXCLUDED_DIRS.has(part)))
        .filter((file) => /(?<!\.test|\.d)\.ts$/.test(file))
        .map((file) => path.join(root, file)),
    );
}

/** The lines of the version writes a source text is refused for. */
function flagged(source: string): number[] {
  return versionWrites(source)
    .filter((write) => !write.namesBasis)
    .map((write) => write.line);
}

describe('every cost version write names its charge basis', () => {
  it('the matcher fails a write without the basis and passes the two accepted forms', () => {
    const withoutBasis = [
      'await tx.costProfileVersion.create({',
      '  data: { profileId, version: 2, type: row.type, amountGross: row.amountGross },',
      '});',
    ].join('\n');
    expect(flagged(withoutBasis)).toEqual([1]);
    // Naming the basis outside the call, or only in a comment inside it, does not count.
    expect(flagged(`const chargeBasis = row.chargeBasis;\n${withoutBasis}`)).toEqual([2]);
    expect(
      flagged(
        'tx.costProfileVersion.create({\n  // chargeBasis: (kept)\n  data: { version: 2 },\n})',
      ),
    ).toEqual([1]);
    expect(
      flagged('tx.costProfileVersion.createMany({ data: rows.map((row) => ({ version: 1 })) })'),
    ).toEqual([1]);
    expect(flagged('tx.costProfileVersion.upsert({ where, update, create })')).toEqual([1]);

    expect(
      flagged('tx.costProfileVersion.create({ data: { ...versionSnapshotOf(row), version: 2 } })'),
    ).toEqual([]);
    expect(
      flagged(
        'tx.costProfileVersion.createMany({ data: rows.map(() => ({ chargeBasis: basis })) })',
      ),
    ).toEqual([]);
    expect(
      flagged(
        'tx.costProfileVersion.upsert({ where, update: {}, create: { version: 1, chargeBasis } })',
      ),
    ).toEqual([]);
    // A read writes no version.
    expect(flagged('tx.costProfileVersion.findMany({ where: { profileId } })')).toEqual([]);
  });

  it('the matcher counts the basis only in the row data of the write', () => {
    expect(
      flagged(
        'tx.costProfileVersion.create({ data: { version: 2 }, select: { chargeBasis: true } })',
      ),
    ).toEqual([1]);
    expect(
      flagged(
        'tx.costProfileVersion.upsert({ where, update: { chargeBasis }, create: { version: 1 } })',
      ),
    ).toEqual([1]);
  });

  it('the matcher fails a version nested under its profile, with or without the basis', () => {
    expect(
      flagged(
        [
          'await tx.costProfile.update({',
          '  where: { id },',
          '  data: { name, versions: { create: { version: 2, amountGross } } },',
          '});',
        ].join('\n'),
      ),
    ).toEqual([3]);
    expect(
      flagged('tx.costProfile.create({ data: { versions: { createMany: { data: rows } } } })'),
    ).toEqual([1]);
    expect(
      flagged(
        'tx.costProfile.update({ data: { versions: { updateMany: old, create: { chargeBasis } } } })',
      ),
    ).toEqual([1]);

    // A filter or a read over the relation writes no version.
    expect(
      flagged('tx.costProfile.findMany({ where: { versions: { some: { name: null } } } })'),
    ).toEqual([]);
    expect(
      flagged('tx.costProfile.findMany({ select: { versions: { orderBy: { createdAt } } } })'),
    ).toEqual([]);
  });

  it('the matcher fails a raw insert of versions, with or without the basis', () => {
    expect(
      flagged(
        [
          'await tx.$executeRaw`',
          '  INSERT INTO cost_profile_versions (id, profile_id, version)',
          '  VALUES (${id}::uuid, ${profileId}::uuid, 2)`;',
        ].join('\n'),
      ),
    ).toEqual([2]);
    expect(
      flagged('tx.$executeRaw`insert into "public"."cost_profile_versions" (charge_basis) ...`'),
    ).toEqual([1]);

    // Another table and a read are not a version write.
    expect(flagged('tx.$executeRaw`INSERT INTO cost_profiles (id) VALUES (${id})`')).toEqual([]);
    expect(flagged('tx.$queryRaw`SELECT id FROM cost_profile_versions`')).toEqual([]);
  });

  it('no production source writes a cost version without the basis', () => {
    const writes = productionSources().flatMap((file) =>
      versionWrites(readFileSync(path.join(REPO_ROOT, file), 'utf8')).map((write) => ({
        file,
        ...write,
      })),
    );

    // Positive control: the scan reached the two services that write cost versions.
    const writers = new Set(writes.map((write) => path.basename(write.file)));
    expect(writers).toContain('cost-profile.service.ts');
    expect(writers).toContain('quick-cost.service.ts');

    expect(writes.filter((write) => !write.namesBasis)).toEqual([]);
  });
});
