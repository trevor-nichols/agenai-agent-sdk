// ------------------------------------------------------------------------------------------------
//                jsonCorpus.ts - JSON texts that exercise every way a parse builds a document
// ------------------------------------------------------------------------------------------------
// The package's own JSON fixtures, and texts generated from a seed: `__proto__` entries, plain and escaped, keys an object already
// has or inherits, integer-like keys, numbers written `1.0` or past 2^53, escapes, surrogate pairs and non-ASCII text, and nests of
// an object-array pair (twice as many levels as the count). Built before any test changes the host.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE = fileURLToPath(new URL('../..', import.meta.url));

/** Every JSON fixture under the package's `fixtures` and `tests/support` (the observation traces aside). */
export function fixtures(): string[] {
  const found: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== 'observations') walk(join(directory, entry.name));
      else if (entry.isFile() && entry.name.endsWith('.json')) found.push(readFileSync(join(directory, entry.name), 'utf8'));
    }
  };
  walk(join(PACKAGE, 'fixtures'));
  walk(join(PACKAGE, 'tests', 'support'));
  return found;
}

/** A seeded generator (mulberry32). */
export function seeded(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const KEYS = ['__proto__', '\\u005f\\u005fproto\\u005f\\u005f', 'constructor', 'toString', 'hasOwnProperty', 'command', 'env', 'API_TOKEN', '0', '1', '10',
  '-1', '', 'a b', 'é', '\\u00e9', 'line\\nkey'];
const STRINGS = ['plain', 'line\\none', 'quote \\"q\\"', 'back\\\\slash', '\\u0041\\u00e9', 'é non-ASCII', '\u{1f600}', '\\ud83d\\ude00', '\\/slash', 'tab\\t', ''];
const NUMBERS = ['0', '-0', '1.0', '1.50', '1e5', '1E-3', '-12', '0.1', '12345678901234567890', '3.14159', '2.5e+300'];

/** A JSON text written by hand, so it may repeat keys and spell values as JSON allows. */
export function generated(next: () => number, depth = 0): string {
  const pick = <Value>(list: readonly Value[]) => list[Math.floor(next() * list.length)]!;
  const space = () => pick(['', ' ', '\n  ', '\t']);
  const roll = next();
  if (depth > 4 || roll < 0.3) return pick([`"${pick(STRINGS)}"`, pick(NUMBERS), 'true', 'false', 'null']);
  const count = Math.floor(next() * 5);
  if (roll < 0.7) {
    return `{${space()}${Array.from({ length: count }, () => `"${pick(KEYS)}"${space()}:${space()}${generated(next, depth + 1)}`).join(`,${space()}`)}${space()}}`;
  }
  return `[${space()}${Array.from({ length: count }, () => generated(next, depth + 1)).join(`,${space()}`)}${space()}]`;
}

export const nested = (depth: number) => `${'{"a":['.repeat(depth)}"\\u0041"${']}'.repeat(depth)}`;

/** The round-6 review's texts: a settings token written in escapes, an escape before 139 more units, a number written `1.0`. */
export const REVIEWED = ['{"env":{"FILE_ONLY_TOKEN":"\\u0074\\u0065\\u0073\\u0074-value-123456789"}}', `{"s":"\\u0041${'x'.repeat(139)}"}`, '{"n":1.0}'];

/** The fixtures, `count` generated texts from `seed`, three nests (80 and 600 levels, 20,000 levels of two-element arrays) and the reviewed texts. */
export function jsonCorpus(seed: number, count: number): string[] {
  const next = seeded(seed);
  return [...fixtures(), ...Array.from({ length: count }, () => generated(next)), nested(40), nested(300), `${'[1,'.repeat(20_000)}1${']'.repeat(20_000)}`, ...REVIEWED];
}
