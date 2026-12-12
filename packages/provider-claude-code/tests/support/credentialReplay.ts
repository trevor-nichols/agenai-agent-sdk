// ------------------------------------------------------------------------------------------------
//                credentialReplay.ts - Differential planting in every recording (checklist 6)
// ------------------------------------------------------------------------------------------------
// Design, per recording (plant.ts, routes.ts, credentialCompare.ts, and credentialReplayCases.ts for each lane's cases):
// - sweep: every string position and every content-key position, at every location (start, middle,
//   end), crossed with every route class: routes grouped by the values their guard protects, which is
//   how a route reaches publication (computed by the provider's own credential collection); within a
//   class the routes are taken in turn, so every route recurs across positions;
// - partial plants: every position with the shortest piece D56 replaces, ending the value inside the
//   key (rule 3) and starting it inside the key (rule 4); the piece must never be published;
// - stream and key cells: every location x split (one, two or three delta frames) on the recording's
//   stream text, and every location on its first content key (keys always arrive whole: the provider
//   publishes tool input from complete blocks, never from input_json_delta chunks), with every route in
//   the exhaustive lane (tests/exhaustive/) and each factor class's routes in turn in the default lane;
// - a key split across messages: a reply cut at max_tokens and its continuation, in the same turn or
//   the next, at splits where either piece or both reach half the key.
// Each case is replayed with the credential, with an ordinary value under the same route, and with the
// ordinary value and no credential configured at all. A planting that leaves a turn Claude Code never
// ends is closed at a recorded event, never by a timer (credentialRuns.ts). Probes, authentication
// status and cut streams are planted in tests/mechanicalCredentialProbes.test.ts. Each lane spreads its recordings over
// files, weighed by their cost, so their replays run in parallel processes.

import { claudeCodeLearnedText } from '../../src/node/credentialVariables.js';
import assert from 'node:assert/strict';
import test from 'node:test';

import { listClaudeCodeFixtures, loadClaudeCodeFixture } from '@agen-ai/provider-claude-code/testing';

import { runPlanted } from './credentialRuns.js';
import { distinctRoutes, recordingCases, SPLIT_CASES, STREAM_CELLS, sweepRoute, sweptByDefault, type ReplayLane } from './credentialReplayCases.js';
import { producible, replayProgram } from './program.js';
import { REPLAY_SUITE_MS } from './replay.js';
import { credentialOf, CREDENTIAL_ROUTES, LOCATIONS, SHORT_CREDENTIAL_ROUTES, type CredentialRoute } from './routes.js';
import { claudeCodeCredentialValues, createClaudeCodeEnvironments } from '../../src/node/environment.js';

export type { ReplayLane } from './credentialReplayCases.js';
export const routes = [...CREDENTIAL_ROUTES, ...SHORT_CREDENTIAL_ROUTES];
/** Files each lane's recordings are spread over. */
export const REPLAY_SHARDS: Readonly<Record<ReplayLane, number>> = { default: 8, exhaustive: 4 };
const STREAM = routes.length * STREAM_CELLS.length;
const KEY = routes.length * LOCATIONS.length;

/** The values a route's guard protects, from the provider's own credential collection, and the route's planted credential. */
function protectedValues(route: CredentialRoute) {
  const [credential] = credentialOf(route);
  const options = route.options(credential);
  const credentials = options.credentials ?? 'harness-login';
  const values = claudeCodeCredentialValues({
    environments: createClaudeCodeEnvironments({ ...(options.env ? { env: options.env as Record<string, string> } : {}), credentials }), credentials,
    ...(options.mcpServers ? { mcpServers: options.mcpServers } : {}), ...(options.extraSecretValues ? { extraSecretValues: options.extraSecretValues } : {}),
  });
  return { credential, values };
}

function grouped(key: (route: CredentialRoute) => string): readonly Readonly<{ key: string; members: readonly CredentialRoute[] }>[] {
  const classes = new Map<string, CredentialRoute[]>();
  for (const route of routes) classes.set(key(route), [...(classes.get(key(route)) ?? []), route]);
  return [...classes.entries()].map(([key, members]) => ({ key, members }));
}

/** The sweep's route classes: routes grouped by the values their guard protects, each holding the planted credential one marker. */
export const routeClassKeys = grouped((route) => {
  const { credential, values } = protectedValues(route);
  // A value holding the planted credential (a header's whole value beside its token) protects nothing apart from it.
  return [...new Set(values.map(claudeCodeLearnedText).map((value) => (value.includes(credential) ? '<planted>' : value)))].sort().join('\n');
});
export const classes = routeClassKeys.map((entry) => entry.members);

/**
 * The factor classes, which the default lane takes its representatives from: routes grouped by what decides how their guard holds
 * and releases a plant's fragments. That is each value with the planted credential marked inside the text around it, a scheme
 * token's bounds, a second protected value, whether the plant sits at the 8-character floor, and its half-value threshold (the
 * shortest run the guard replaces where a view's text ends).
 */
export const factorClassKeys = grouped((route) => {
  const { credential, values } = protectedValues(route);
  const length = `${credential.length <= 8 ? 'at the floor' : 'above the floor'}, half ${Math.ceil(credential.length / 2)}`;
  return [...new Set(values.map((value) => `${claudeCodeLearnedText(value).replaceAll(credential, '<planted>')}`
    + `${typeof value === 'string' ? '' : ` [${value.tokenStart}, ${value.tokenEnd})`}`)), `plant ${length}`].sort().join('\n');
});
export const factorClasses = factorClassKeys.map((entry) => entry.members);

/** [string positions, content-key positions, stream cells, key cells] per recording, in the exhaustive lane. */
export const EXPECTED: Readonly<Record<string, readonly [number, number, number, number]>> = {
  'bad-cwd': [1, 0, 0, 0], 'compact-resume-fork': [116, 4, STREAM, KEY], 'compact-resume-fork-compact': [156, 6, STREAM, KEY],
  'compact-resume-fork-fork': [118, 4, STREAM, KEY], 'compact-resume-fork-resume': [118, 4, STREAM, KEY], config: [202, 9, STREAM, KEY],
  crash: [94, 3, STREAM, KEY], 'image-turn': [123, 4, STREAM, KEY], interrupt: [178, 9, STREAM, KEY], 'invalid-key': [91, 2, 0, KEY],
  mcp: [182, 12, STREAM, KEY], 'native-turn': [212, 10, STREAM, KEY], 'owner-executable': [141, 8, STREAM, KEY], 'plan-mode': [204, 10, STREAM, KEY],
  questions: [167, 8, STREAM, KEY], steering: [175, 8, STREAM, KEY], 'structured-output': [153, 8, STREAM, KEY], subagents: [243, 9, STREAM, KEY],
  'user-dialog': [124, 5, STREAM, KEY], web: [182, 10, STREAM, KEY],
};

/** The counts in `lane`: the default lane's stream and key cells are one per factor class each. */
export function expectedCounts(name: string, lane: ReplayLane): readonly [number, number, number, number] {
  const [strings, keys, stream, key] = EXPECTED[name]!;
  return lane === 'exhaustive' ? [strings, keys, stream, key]
    : [strings, keys, stream && STREAM_CELLS.length * factorClasses.length, key && LOCATIONS.length * factorClasses.length];
}

/** Each recording's mean time, in seconds, for all its exhaustive cells (EP-20261201-001 ms001-baselines.md, run on 2034e3f7af). */
const MEASURED_SECONDS: Readonly<Record<string, number>> = {
  'bad-cwd': 1, 'compact-resume-fork': 130, 'compact-resume-fork-compact': 194, 'compact-resume-fork-fork': 132, 'compact-resume-fork-resume': 132,
  config: 229, crash: 82, 'image-turn': 131, interrupt: 229, 'invalid-key': 86, mcp: 193, 'native-turn': 281, 'owner-executable': 145,
  'plan-mode': 252, questions: 173, steering: 168, 'structured-output': 154, subagents: 307, 'user-dialog': 120, web: 166,
};

const distinct = distinctRoutes(classes, factorClasses);

/** A recording's cases in `lane` (the message splits counted at most). */
function caseCount(name: string, lane: ReplayLane): number {
  const [strings, keys, stream, key] = expectedCounts(name, lane);
  const positions = strings + keys;
  const sweep = Array.from({ length: positions }, (_, index) => LOCATIONS.map((_location, offset) => classes.filter((members, member) =>
    lane === 'exhaustive' || sweptByDefault(index, offset, member, positions, classes.length, distinct.has(sweepRoute(members, index, offset)))).length))
    .flat().reduce((sum, cells) => sum + cells, 0);
  return sweep + positions * 2 + stream + key + 2 * SPLIT_CASES;
}

/** `lane`'s recordings spread over its files, heaviest first onto the lightest, each weighed by its measured time and its share of cases. */
export function replayShards(lane: ReplayLane): ReadonlyMap<string, number> {
  const weight = (name: string) => (MEASURED_SECONDS[name] ?? 0) * caseCount(name, lane) / caseCount(name, 'exhaustive');
  const loads = Array.from({ length: REPLAY_SHARDS[lane] }, () => 0);
  const shard = new Map<string, number>();
  for (const name of [...listClaudeCodeFixtures()].sort((a, b) => weight(b) - weight(a) || a.localeCompare(b))) {
    const lightest = loads.indexOf(Math.min(...loads));
    shard.set(name, lightest);
    loads[lightest]! += weight(name);
  }
  return shard;
}

/** The recordings of `lane`'s file `shard`: one test each. */
export function replayRecordings(shard: number, lane: ReplayLane = 'default'): void {
  const plan = replayShards(lane);
  for (const [order, name] of listClaudeCodeFixtures().entries()) {
    if (plan.get(name) !== shard) continue;
    test(`${name}: every route, location, split and partial piece is replaced everywhere and changes nothing else`, { timeout: REPLAY_SUITE_MS }, async () => {
      const fixture = producible(loadClaudeCodeFixture(name));
      const program = replayProgram(fixture);
      const { strings, keys, sweep, stream, keyed, messages, anchor } = recordingCases(name, order, fixture, program, lane, routes, classes, factorClasses);
      const cells = new Map<string, number>();
      for (const entry of [...stream, ...keyed]) cells.set(entry.label.replace(`${name} `, ''), (cells.get(entry.label.replace(`${name} `, '')) ?? 0) + 1);
      assert.ok([...cells.values()].every((count) => count === 1), 'one case per route, location and split cell');
      // Every pair of the sweep's factors runs: each position at each location and in each class, and each class at each location.
      const whole = sweep.filter(({ cell }) => cell?.kind === 'sweep');
      const pairs = (first: string, second: string) => new Set(whole.map(({ cell }) => `${cell![first]}\n${cell![second]}`)).size;
      assert.equal(pairs('position', 'location'), (strings + keys) * LOCATIONS.length, `${name} positions x locations`);
      assert.equal(pairs('position', 'class'), (strings + keys) * classes.length, `${name} positions x classes`);
      assert.equal(pairs('class', 'location'), classes.length * LOCATIONS.length, `${name} classes x locations`);
      // Every cell the exhaustive lane plants with a distinct route runs here too.
      const planted = new Set(whole.map(({ label }) => label));
      const owed = recordingCases(name, order, fixture, program, 'exhaustive', routes, classes, factorClasses).sweep
        .filter(({ cell, route }) => cell?.kind === 'sweep' && distinct.has(route)).map(({ label }) => label).filter((label) => !planted.has(label));
      assert.deepEqual(owed, [], `${name} distinct routes' cells`);
      const started = Date.now();
      const failures = await runPlanted([...sweep, ...stream, ...keyed, ...messages], () => program);
      process.stdout.write(`${name}: ${strings} string and ${keys} key positions x ${LOCATIONS.length} locations x ${classes.length} route classes `
        + `and 2 partial pieces, ${stream.length} stream, ${keyed.length} key and ${messages.length} message-split cells, in ${Date.now() - started} ms\n`);
      for (const failure of failures) process.stdout.write(`CREDENTIAL FAILURE ${failure}\n`);
      assert.deepEqual([strings, keys, stream.length, keyed.length], expectedCounts(name, lane), `${name} case counts`);
      assert.equal(messages.length, anchor < 0 ? 0 : 2 * SPLIT_CASES);
      assert.deepEqual(failures, []);
    });
  }
}
