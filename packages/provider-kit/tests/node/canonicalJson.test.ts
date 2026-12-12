// ------------------------------------------------------------------------------------------------
//                canonicalJson.test.ts - Provider helper behavior
// ------------------------------------------------------------------------------------------------


import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGENT_ENVIRONMENT_CANONICAL_JSON_MAX_BYTES,
  AGENT_ENVIRONMENT_CANONICAL_JSON_MAX_DEPTH,
} from '../../src/node/index.js';

import { canonicalJsonSha256, hasExactObjectKeys, serializeCanonicalJson, serializeBoundedCanonicalJson } from '../../src/node/index.js';

function canonicalEnvironmentJson(value: unknown): string {
  return serializeBoundedCanonicalJson(value, {
    maximumBytes: AGENT_ENVIRONMENT_CANONICAL_JSON_MAX_BYTES,
    maximumDepth: AGENT_ENVIRONMENT_CANONICAL_JSON_MAX_DEPTH,
  });
}

test('canonical JSON sorts object keys while preserving array order', () => {
  assert.equal(
    canonicalEnvironmentJson({ z: [2, 1], a: { b: true, A: null }, '10': 'ten', '2': 'two' }),
    '{"10":"ten","2":"two","a":{"A":null,"b":true},"z":[2,1]}',
  );

  const shared = { value: 'repeated' };
  assert.equal(
    canonicalEnvironmentJson({ first: shared, second: shared }),
    '{"first":{"value":"repeated"},"second":{"value":"repeated"}}',
  );
});

test('canonical JSON rejects values outside the admitted JSON subset', () => {
  const invalidValues: unknown[] = [
    undefined,
    1n,
    Symbol('invalid'),
    () => 'invalid',
    new Date('2026-01-01T00:00:00.000Z'),
    new Map([['key', 'value']]),
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    { nested: undefined },
  ];

  for (const value of invalidValues) {
    assert.throws(() => canonicalEnvironmentJson(value));
  }

  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.throws(() => canonicalEnvironmentJson(cyclic), /cycle/u);

  const accessor: Record<string, unknown> = {};
  Object.defineProperty(accessor, 'value', { get: () => 1, enumerable: true });
  assert.throws(() => canonicalEnvironmentJson(accessor), /accessor/u);
});

test('canonical JSON enforces depth and serialized UTF-8 bounds', () => {
  let nested: unknown = null;
  for (let depth = 0; depth < AGENT_ENVIRONMENT_CANONICAL_JSON_MAX_DEPTH; depth += 1) {
    nested = { nested };
  }
  assert.doesNotThrow(() => canonicalEnvironmentJson(nested));
  nested = { nested };
  assert.throws(() => canonicalEnvironmentJson(nested), /maximum depth/u);

  const oversized = 'x'.repeat(AGENT_ENVIRONMENT_CANONICAL_JSON_MAX_BYTES);
  assert.throws(() => canonicalEnvironmentJson(oversized), /maximum UTF-8 size/u);
});

test('canonical JSON fingerprints the same content in any insertion order', () => {
  const value = { b: 2, a: 1 };
  assert.equal(serializeCanonicalJson(value), '{"a":1,"b":2}');
  assert.equal(canonicalJsonSha256(value), '43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777');
  assert.equal(hasExactObjectKeys(value, ['a', 'b']), true);
  assert.equal(hasExactObjectKeys(value, ['a', 'c']), false);
});
