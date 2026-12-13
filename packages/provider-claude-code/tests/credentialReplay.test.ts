// ------------------------------------------------------------------------------------------------
//                credentialReplay.test.ts - Differential planting in every recording, the default lane (checklist 6)
// ------------------------------------------------------------------------------------------------
// Design, per recording (support/credentialReplay.ts, support/credentialReplayCases.ts, support/plant.ts,
// support/routes.ts, support/credentialCompare.ts):
// - sweep: every string position and every content-key position, at every location (start, middle,
//   end), each location in one route class, the classes taken in turn, so each position meets every class
//   and each class every location, and every cell planted with a distinct route (a short plant or a scheme
//   token) as the exhaustive lane plants it; a recording with fewer positions than locations plants its
//   whole sweep. Routes are grouped by the values their guard protects, which is how a route reaches publication
//   (computed by the provider's own credential collection); within a class the routes are taken in turn, so every
//   route recurs across positions. The three-way cross of position, location and class for the common
//   reading's routes runs in tests/exhaustive/;
// - partial plants: every position with the shortest piece D56 replaces, ending the value inside the
//   key (rule 3) and starting it inside the key (rule 4); the piece must never be published;
// - stream and key cells: every location x split (one, two or three delta frames) on the recording's
//   stream text, and every location on its first content key, once per factor class (the route classes
//   split by the plant's half-value threshold and the floor, a scheme token's bounds and a
//   second protected value), the class's routes taken in turn across cells and recordings (every route x
//   cell runs in tests/exhaustive/);
// - a key split across messages: a reply cut at max_tokens and its continuation, in the same turn or
//   the next, at splits where either piece or both reach half the key.
// The recordings are spread over eight files (credentialReplay*.test.ts), weighed by their cost, so their replays run in
// parallel processes. Each case is replayed with the credential, with an ordinary value under the same route, and with the
// ordinary value and no credential configured at all. Probes, authentication status and cut streams
// are planted in tests/mechanicalCredentialProbes.test.ts.

import assert from 'node:assert/strict';
import test from 'node:test';

import { listClaudeCodeFixtures } from '@agen-ai/provider-claude-code/testing';

import {
  classes, EXPECTED, factorClasses, factorClassKeys, REPLAY_SHARDS, replayRecordings, replayShards, routeClassKeys, routes,
} from './support/credentialReplay.js';
import { rotatedRoutes, STREAM_CELLS } from './support/credentialReplayCases.js';
import { credentialOf, LOCATIONS, SHORT_CREDENTIAL_ROUTES } from './support/routes.js';
import { CLAUDE_CODE_HEADER_MAP_VARIABLES, CLAUDE_CODE_OTEL_HEADER_VARIABLES, CLAUDE_CODE_SIGN_IN_VARIABLES } from '../src/node/credentialVariables.js';

test('every SDK recording has case counts', () => {
  assert.deepEqual([...listClaudeCodeFixtures()].sort(), Object.keys(EXPECTED).sort());
});

test('every documented route is planted, and the route classes partition them: the key alone, and the key beside another', () => {
  // The key option, an MCP scheme token, a literal and an environment-filled `PRIVATE-TOKEN` header, and `extraSecretValues`.
  assert.equal(routes.length, 2 * CLAUDE_CODE_SIGN_IN_VARIABLES.length + 2 * CLAUDE_CODE_HEADER_MAP_VARIABLES.length + CLAUDE_CODE_OTEL_HEADER_VARIABLES.length
    + 7 + SHORT_CREDENTIAL_ROUTES.length);
  assert.ok(SHORT_CREDENTIAL_ROUTES.some((route) => route.credential![0].length >= 8 && route.credential![0].length <= 12));
  assert.ok(SHORT_CREDENTIAL_ROUTES.every((route) => route.credential![0].length < 20 && route.credential![0].length === route.credential![1].length));
  assert.equal(classes.length, 2);
  assert.equal(classes.flat().length, routes.length);
  assert.deepEqual(classes.map((members) => members.every((route) => route.name.includes('beside'))).sort(), [false, true]);
  // Each class's guard protects the planted credential: the provider's own collection adds it under every route.
  assert.ok(routeClassKeys.every(({ key }) => key.split('\n').includes('<planted>')), routeClassKeys.map(({ key }) => key).join(' | '));
});

test('the factor classes split the route classes by the plant\'s half-value threshold, a scheme token\'s bounds and a second protected value', () => {
  assert.equal(factorClasses.flat().length, routes.length);
  assert.ok(factorClasses.every((members) => classes.some((sweep) => members.every((route) => sweep.includes(route)))), 'each within one route class');
  const half = (route: (typeof routes)[number]) => Math.ceil(credentialOf(route)[0].length / 2);
  assert.ok(factorClasses.every((members) => members.every((route) => half(route) === half(members[0]!))), 'one half-value threshold a class');
  const of = (name: string) => factorClassKeys.find(({ members }) => members.some((route) => route.name === name))!;
  const short = SHORT_CREDENTIAL_ROUTES.map((route) => of(route.name).key);
  assert.equal(new Set(short).size, 3, 'the 8-, 12- and 16-character plants, thresholds 4, 6 and 8');
  assert.ok(of('ANTHROPIC_CUSTOM_HEADERS scheme token').key.includes('Bearer <planted> [7, 48)'), 'a scheme token\'s bounds');
  assert.notEqual(of('apiKey option').key, of('inherited ANTHROPIC_API_KEY beside an explicit apiKey').key, 'a second protected value');
  assert.equal(factorClasses.length, 6);
});

test('the default lane takes every route of each factor class in its stream cells and in its key cells, across the recordings', () => {
  const recordings = [...listClaudeCodeFixtures().entries()];
  for (const [index, cells] of [[2, STREAM_CELLS.length], [3, LOCATIONS.length]] as const) {
    const taken = new Set(recordings.filter(([, name]) => EXPECTED[name]![index] > 0)
      .flatMap(([order]) => rotatedRoutes(factorClasses, order, cells).flat().map((route) => route.name)));
    assert.deepEqual([...taken].sort(), routes.map((route) => route.name).sort(), index === 2 ? 'stream cells' : 'key cells');
  }
});

test('each lane spreads every recording over its files exactly once', () => {
  for (const lane of ['default', 'exhaustive'] as const) {
    const plan = replayShards(lane);
    assert.deepEqual([...plan.keys()].sort(), [...listClaudeCodeFixtures()].sort(), lane);
    assert.deepEqual([...new Set(plan.values())].sort(), Array.from({ length: REPLAY_SHARDS[lane] }, (_, shard) => shard), lane);
  }
});

replayRecordings(0);
