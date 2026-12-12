// ------------------------------------------------------------------------------------------------
//                textExactlyOnceSplits.test.ts - A text streamed up to every split point, then copied whole, is published exactly once - Dependencies: support/textExactlyOnce
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_TEXT_MAX_LENGTH } from '@agen-ai/agent-protocol';

import {
  FINAL, ROUTES, TEXT, boundaries, casesOf, cut, insidePair, itemDeltas, playExact, points, policySaw, streamed, wrong, type PartStep,
} from './support/textExactlyOnce.js';

const POINTS = boundaries(TEXT).length;
/** At each point, one piece and one per scalar value, then two pieces cut at each interior point before it. */
const SINGLE_PART_CASES = POINTS * 2 + (POINTS - 2) * (POINTS - 1) / 2;

// ------------------------------------------------------------------------------------------------
//                Every split point
// ------------------------------------------------------------------------------------------------

for (const [name, route] of Object.entries(ROUTES)) {
  test(`${name}: streamed up to every split point, in one delta or several, then copied whole at its outcome, is published exactly once`, async () => {
    const cases = casesOf(route, TEXT, (text) => boundaries(text).flatMap((k) => [
      [...streamed([text.slice(0, k)]), FINAL],
      [...streamed([...text.slice(0, k)]), FINAL],
      ...boundaries(text).filter((j) => j > 0 && j < k).map((j) => [...streamed(cut(text.slice(0, k), [j])), FINAL]),
    ]));
    assert.equal(cases.length, SINGLE_PART_CASES * route.kinds.length);
    const run = await playExact(route, cases);
    assert.deepEqual(wrong(route, cases, run.published), []);
  });

  test(`${name}: with a display policy, the policy sees every character once, the streamed ones and the copy's tail`, async () => {
    const cases = casesOf(route, TEXT, (text) => boundaries(text).flatMap((k) => [
      [...streamed([text.slice(0, k)]), FINAL],
      [...streamed([...text.slice(0, k)]), FINAL],
    ]));
    const run = await playExact(route, cases, { policy: true });
    assert.deepEqual(wrong(route, cases, run.published), []);
    for (const kind of new Set(route.kinds)) {
      const texts = cases.flatMap(({ parts }) => parts.filter((_, index) => route.kinds[index] === kind));
      assert.equal(policySaw(run, kind), texts.join(''));
    }
  });

  test(`${name}: every split with each item's messages interleaved with the other items' keeps one position per item`, async () => {
    const cases = casesOf(route, TEXT, (text) => boundaries(text).map((k) => [
      ...streamed([...text.slice(0, k)]), ...(route.open ? [['running', k] as const] : []), FINAL,
    ]));
    assert.equal(cases.length, POINTS * route.kinds.length);
    const run = await playExact(route, cases, { interleaved: true });
    assert.deepEqual(wrong(route, cases, run.published), []);
  });
}

/** Codex starts an agent message with the text it has so far, which its deltas then continue: core `session/turn.rs:3221-3240`. */
for (const [name, route] of Object.entries(ROUTES).filter(([, value]) => value.seeded)) {
  test(`${name}: started with the text up to every point, streamed on to every later point, then copied whole, is published exactly once`, async () => {
    const cases = casesOf(route, TEXT, (text) => boundaries(text).flatMap((seed) => boundaries(text).filter((k) => k >= seed).flatMap((k) => [
      [['start', seed], ...streamed([text.slice(seed, k)]), FINAL],
      [['start', seed], ...streamed([...text.slice(seed, k)]), FINAL],
    ] as PartStep[][])));
    assert.equal(cases.length, POINTS * (POINTS + 1));
    const run = await playExact(route, cases);
    assert.deepEqual(wrong(route, cases, run.published), []);
  });
}

/** A subagent's item can outlive the parent's turn: its pieces and its copy can fall in different parent turns. */
for (const [name, route] of Object.entries(ROUTES).filter(([, value]) => value.before !== undefined)) {
  test(`${name}: streamed up to every split point in one parent turn and finished in the next is published exactly once`, async () => {
    const cases = casesOf(route, TEXT, (text) => boundaries(text).flatMap((k) => [
      [...streamed([text.slice(0, k)]), ['turn'], FINAL],
      [...streamed([...text.slice(0, k)]), ['turn'], ...streamed([text.slice(k)]), FINAL],
    ] as PartStep[][]));
    assert.equal(cases.length, POINTS * 2);
    const run = await playExact(route, cases);
    assert.deepEqual(wrong(route, cases, run.published), []);
  });
}

/** A copy's tail past the Agent Protocol's text limit is published in several chunks, none splitting a surrogate pair. */
for (const [name, route] of Object.entries(ROUTES)) {
  test(`${name}: a copy whose tail exceeds the protocol's text limit publishes it in whole characters, exactly once`, async () => {
    const long = '😀中e\u0301 '.repeat(1_400);
    const cases = casesOf(route, long, (text) => boundaries(text).filter((k) => k < 12 || k > text.length - 12).map((k) => [...streamed([text.slice(0, k)]), FINAL]));
    const run = await playExact(route, cases);
    assert.deepEqual(wrong(route, cases, run.published), []);
    const deltas = [...itemDeltas(run.published).values()].flatMap((kinds) => Object.values(kinds).flat());
    const cutsPair = (delta: string) => /[\uD800-\uDBFF]$/u.test(delta) || /^[\uDC00-\uDFFF]/u.test(delta);
    assert.deepEqual(deltas.filter((delta) => delta.length > AGENT_PROTOCOL_TEXT_MAX_LENGTH || cutsPair(delta)), []);
    assert.ok(deltas.some((delta) => delta.length === AGENT_PROTOCOL_TEXT_MAX_LENGTH - 1), 'a chunk ended early to keep a pair whole');
  });
}

// ------------------------------------------------------------------------------------------------
//                Splits Codex never sends
// ------------------------------------------------------------------------------------------------

/**
 * Every Codex delta is a Rust `String` (app-server-protocol `event_mapping.rs:371-404`; a command's output is
 * decoded per read with `String::from_utf8_lossy`, `:446-456`), so none ends between the halves of a surrogate
 * pair. JSON can still carry a lone half; the provider publishes each piece as it came.
 */
for (const [name, route] of Object.entries(ROUTES)) {
  test(`${name}: pieces that end inside a surrogate pair are published as they came, and the copy's tail exactly once`, async () => {
    const inside = points(TEXT).filter((k) => insidePair(TEXT, k));
    const cases = casesOf(route, TEXT, (text) => inside.flatMap((k) => [
      [...streamed([text.slice(0, k)]), FINAL],
      [...streamed(text.slice(0, k).split('')), FINAL],
    ]));
    assert.equal(cases.length, inside.length * 2 * route.kinds.length);
    const run = await playExact(route, cases);
    assert.deepEqual(wrong(route, cases, run.published), []);
    const deltas = itemDeltas(run.published);
    for (const { id, parts, steps } of cases) {
      const pieces = steps.flatMap((step) => (step[0] === 'piece' ? [step] : []));
      const tails = parts.map((part, index) => part.slice(pieces.filter((step) => step[1] === index).map((step) => step[2]).join('').length));
      const published = [...new Set(route.kinds)].flatMap((kind) => deltas.get(id)?.[kind] ?? []);
      assert.deepEqual(published, [...pieces.map((step) => step[2]), ...tails.filter((tail) => tail !== '')]);
    }
  });
}

/**
 * `from_utf8_lossy` on the reads "Ok \xF0\x9F" and "\x91\x8D\xF0\x9F\x8F\xBD" gives one replacement for the cut
 * prefix and one per orphaned continuation byte, while `aggregatedOutput` is decoded whole (core
 * `exec.rs:810-812`), and a call's pieces stop at its delta cap while aggregation goes on (`exec.rs:83-85`).
 */
test('command output: a read cut inside a character gives lossy pieces, published once, and a whole copy that adds nothing', async () => {
  const route = ROUTES['command output']!;
  const cases = [
    ...casesOf(route, 'Ok 👍🏽', () => [[...streamed(['Ok \uFFFD', '\uFFFD\uFFFD🏽']), FINAL]]),
    ...casesOf(route, 'Ok 👍🏽 and more', () => [[...streamed(['Ok \uFFFD']), FINAL]]).map((value) => ({ ...value, id: 'item-capped' })),
  ];
  const run = await playExact(route, cases);
  const deltas = itemDeltas(run.published);
  assert.deepEqual(cases.map(({ id }) => deltas.get(id)), [{ command_output: ['Ok \uFFFD', '\uFFFD\uFFFD🏽'] }, { command_output: ['Ok \uFFFD'] }]);
});
