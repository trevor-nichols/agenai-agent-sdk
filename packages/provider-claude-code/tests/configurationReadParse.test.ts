// ------------------------------------------------------------------------------------------------
//                configurationReadParse.test.ts - A text the instance has parsed reads as a fresh parse of it, for any text
// ------------------------------------------------------------------------------------------------
// For every JSON fixture the package carries and texts generated from a fixed seed (`__proto__` entries, plain and escaped, keys
// an object already has, integer-like keys, numbers written `1.0` or past 2^53, escapes, non-ASCII text, nesting deeper than a
// copy is kept for), three reads through the instance's parsed documents (parsedJson.ts) and one through the uncached parser give
// the same prototypes, extensibility, own keys in order, property attributes, values and field spellings, and no object, spelling
// or spelling's offsets shared between any two of them; a text the instance can keep is resident (its later reads walk nothing);
// changing the first read's document and the second's, spellings included, changes no later read; a text that is not JSON throws
// the uncached parser's error at every read. Fake values only.

import assert from 'node:assert/strict';
import test from 'node:test';

import { credentialFieldSpelling, parseCredentialJson, recordCredentialJsonSpellings } from '../src/node/credentialSpellings.js';
import { ClaudeCodeParsedJson } from '../src/node/parsedJson.js';
import { fixtures, generated, nested, seeded } from './support/jsonCorpus.js';
import { walksIn } from './support/spellingWalks.js';

/** Holds `actual` to `expected`, another parse of the same text, object by object; collects `actual`'s objects and spellings. */
function sameParse(actual: unknown, expected: unknown, owned: Set<object>): void {
  const pending: [unknown, unknown, string][] = [[actual, expected, '$']];
  while (pending.length > 0) {
    const [one, other, at] = pending.pop()!;
    if (one === null || typeof one !== 'object' || other === null || typeof other !== 'object') {
      assert.ok(Object.is(one, other), `${at}: ${String(one)} is ${String(other)}`);
      continue;
    }
    assert.notEqual(one, other, `${at}: an object of its own`);
    owned.add(one);
    assert.equal(Object.getPrototypeOf(one), Object.getPrototypeOf(other), `${at}: prototype`);
    assert.equal(Object.isExtensible(one), Object.isExtensible(other), `${at}: extensible`);
    const keys = Reflect.ownKeys(one);
    assert.deepEqual(keys, Reflect.ownKeys(other), `${at}: own keys in order`);
    for (const key of keys) {
      const mine: PropertyDescriptor = Object.getOwnPropertyDescriptor(one, key)!;
      const theirs: PropertyDescriptor = Object.getOwnPropertyDescriptor(other, key)!;
      assert.deepEqual([mine.writable, mine.enumerable, mine.configurable, 'get' in mine], [theirs.writable, theirs.enumerable, theirs.configurable, 'get' in theirs],
        `${at}.${String(key)}: attributes`);
      pending.push([mine.value, theirs.value, `${at}.${String(key)}`]);
      if (typeof key !== 'string') continue;
      const spelled = credentialFieldSpelling(one, key);
      const spelledToo = credentialFieldSpelling(other, key);
      assert.deepEqual(spelled, spelledToo, `${at}.${key}: spelling`);
      if (spelled) {
        assert.notEqual(spelled, spelledToo, `${at}.${key}: a spelling of its own`);
        owned.add(spelled);
        owned.add(spelled.offsets);
      }
    }
  }
}

/** Changes a document wherever it can: a new key, every object's first value replaced, an array's new element, every spelling. */
function scribble(document: unknown): void {
  const pending = [document];
  while (pending.length > 0) {
    const next = pending.pop();
    if (next === null || typeof next !== 'object') continue;
    const record = next as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      pending.push(record[key]);
      const spelling = credentialFieldSpelling(record, key) as { text: string; offsets: number[] } | undefined;
      if (spelling) {
        spelling.text = 'scribbled';
        spelling.offsets.push(-1);
      }
    }
    if (Array.isArray(next)) next.push('scribbled');
    else {
      const [first] = Object.keys(record);
      if (first !== undefined && first !== '__proto__') record[first] = 'scribbled';
      record.scribbled = true;
    }
  }
}

test('every text reads, through the instance\'s parsed documents, as a fresh parse of it: three reads and the uncached parser\'s', () => {
  const next = seeded(53);
  const found = fixtures();
  assert.ok(found.length > 0, 'the package carries JSON fixtures');
  // The deepest nests two-element arrays: a spelling lookup follows a one-element array into its element, once per level.
  const texts = [...found, ...Array.from({ length: 400 }, () => generated(next)), nested(40), nested(300), `${'[1,'.repeat(20_000)}1${']'.repeat(20_000)}`];
  const parsed = new ClaudeCodeParsedJson();
  for (const text of texts) {
    const reads = [parsed.parse(text)];
    // A text the instance can keep (an object or an array, within its depth and size) is resident: the next reads walk nothing;
    // any other text is walked by each read as by the uncached parser.
    const hits = walksIn(text, () => reads.push(parsed.parse(text), parsed.parse(text)));
    let fresh: unknown;
    const walked = walksIn(text, () => { fresh = parseCredentialJson(text); });
    const eligible = fresh !== null && typeof fresh === 'object' && recordCredentialJsonSpellings(fresh, 1 << 20) !== undefined;
    assert.equal(hits, eligible ? 0 : 2 * walked, `${text.slice(0, 60)}: resident ${eligible}, walked ${hits} times on the next reads`);
    const owned = reads.map(() => new Set<object>());
    reads.forEach((read, index) => sameParse(read, fresh, owned[index]!));
    for (const [index, objects] of owned.entries()) {
      for (const other of owned.slice(index + 1)) assert.ok(![...objects].some((object) => other.has(object)), `${text.slice(0, 60)}: shared between reads`);
    }
    scribble(reads[0]);
    scribble(reads[1]);
    sameParse(parsed.parse(text), fresh, new Set());
  }
});

test('a text that is not JSON throws the uncached parser\'s error at every read', () => {
  const parsed = new ClaudeCodeParsedJson();
  const next = seeded(54);
  for (const text of ['{"a":', '{"a":1,}', '[1 2]', '"\\x"', '', ...Array.from({ length: 50 }, () => generated(next).slice(0, -1))]) {
    let expected: Error | undefined;
    try {
      parseCredentialJson(text);
    } catch (error) {
      expected = error as Error;
    }
    if (!expected) continue;
    for (let read = 0; read < 2; read += 1) assert.throws(() => parsed.parse(text), { name: expected.name, message: expected.message });
  }
});
