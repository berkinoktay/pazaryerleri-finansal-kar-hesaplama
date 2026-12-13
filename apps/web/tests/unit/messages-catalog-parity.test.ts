// Message catalog parity guard.
//
// next-intl types message keys against tr.json only (global.d.ts), and every
// component test renders with the Turkish catalog only (tests/helpers/render.tsx).
// A key added to tr.json alone therefore compiles and passes every test, while
// the English UI shows the raw key path. A message whose ICU arguments differ
// between the catalogs drops a value in one language with no error either.
// This test compares the whole of both catalogs: the same leaf keys on each
// side, every leaf a string, and the same ICU argument names per message.
//
// Limits of ARGUMENT_PATTERN:
// - It compares argument NAMES only, not argument types or plural categories.
//   tr `{count}` or `plural {other}` against en `plural {one other}` is a
//   legitimate difference between the languages and passes; many messages
//   differ this way today.
// The misreads below do not occur in the catalogs today:
// - A plural or select branch whose whole text is one ASCII word (for example
//   `one {item}`) is read as an argument named `item`.
// - Apostrophe-escaped braces (`'{name}'`) are read as an argument.
// - Rich-text tags and the `#` placeholder are not compared.
// - An argument name that does not start with an ASCII letter or `_` is never
//   matched.

import { describe, expect, it } from 'vitest';

import en from '../../messages/en.json';
import tr from '../../messages/tr.json';

const ARGUMENT_PATTERN = /\{\s*([A-Za-z_]\w*)\s*[,}]/g;

function collectLeaves(node: unknown, path: string, out: Map<string, unknown>): void {
  if (typeof node === 'object' && node !== null && !Array.isArray(node)) {
    const entries: ReadonlyArray<readonly [string, unknown]> = Object.entries(node);
    for (const [key, value] of entries) {
      collectLeaves(value, path === '' ? key : `${path}.${key}`, out);
    }
    return;
  }
  out.set(path, node);
}

function leavesOf(catalog: unknown): Map<string, unknown> {
  const out = new Map<string, unknown>();
  collectLeaves(catalog, '', out);
  return out;
}

function argumentNames(message: string): string {
  const names = new Set<string>();
  for (const match of message.matchAll(ARGUMENT_PATTERN)) {
    const name = match[1];
    if (name !== undefined) names.add(name);
  }
  return [...names].sort().join(', ');
}

const TR = leavesOf(tr);
const EN = leavesOf(en);

describe('message catalog parity', () => {
  it('every Turkish key has an English message', () => {
    expect([...TR.keys()].filter((key) => !EN.has(key))).toEqual([]);
  });

  it('every English key has a Turkish message', () => {
    expect([...EN.keys()].filter((key) => !TR.has(key))).toEqual([]);
  });

  it('every message is a string', () => {
    const nonStrings = [
      ...[...TR].filter(([, value]) => typeof value !== 'string').map(([key]) => `tr ${key}`),
      ...[...EN].filter(([, value]) => typeof value !== 'string').map(([key]) => `en ${key}`),
    ];
    expect(nonStrings).toEqual([]);
  });

  it('a message names the same ICU arguments in both catalogs', () => {
    const mismatches: string[] = [];
    for (const [key, trValue] of TR) {
      const enValue = EN.get(key);
      if (typeof trValue !== 'string' || typeof enValue !== 'string') continue;
      const trArguments = argumentNames(trValue);
      const enArguments = argumentNames(enValue);
      if (trArguments !== enArguments) {
        mismatches.push(`${key}: tr [${trArguments}] en [${enArguments}]`);
      }
    }
    expect(mismatches).toEqual([]);
  });
});

describe('argument pattern', () => {
  it.each([
    ['Remove the {name} profile', 'name'],
    ['{ count }', 'count'],
    ['{count, plural, one {# store} other {# stores}}', 'count'],
    ['{count, plural, one {# variant: {amount}.} other {# variants: {amount}.}}', 'amount, count'],
    ['{filled, plural, =0 {No products} other {# products}}', 'filled'],
    // Known limit: a branch whose whole text is one ASCII word reads as an argument.
    ['{n, plural, one {item} other {items}}', 'item, items, n'],
    // Known limit: apostrophe-escaped braces still read as an argument.
    ["'{name}'", 'name'],
  ])('reads %j as [%s]', (message, expected) => {
    expect(argumentNames(message)).toBe(expected);
  });
});
