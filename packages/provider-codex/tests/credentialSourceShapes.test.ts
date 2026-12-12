// ------------------------------------------------------------------------------------------------
//                credentialSourceShapes.test.ts - An item's copy publishes only what continues its stream past every source - Dependencies: credentialSources
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { KEY, K1, ROUTES, againstBaseline, sourcesTurn } from './support/credentialSources.js';
import { piece, scriptedTurn } from './support/displayScriptedTurns.js';

import { reasoning, summaryDelta, patch, native, type ShapeCase, checkShapes } from './support/credentialSourceShapeFixtures.js';

/** A summary part ending with `K1`, followed by a second part and a snapshot of both. */
const spentPart = (first: string) => scriptedTurn([
  piece('item/started', { item: reasoning() }),
  summaryDelta(0, `First ends ${K1}`),
  summaryDelta(1, 'Second.'),
  piece('item/completed', { item: reasoning([first, 'Second.']) }),
]);

// ------------------------------------------------------------------------------------------------
//                Snapshots After Interleaved Part Text
// ------------------------------------------------------------------------------------------------

test("a continuing copy adds only its native suffix after the earlier public text", async () => {
  const run = await againstBaseline(spentPart(`First ends ${K1}, then more.`));

  assert.deepEqual(run.problems, []);
  assert.deepEqual(run.deltas, ['First ends ', K1, 'Second.', ', then more.']);
});

test("intervening native part text cannot disable the earlier part’s credential scan", async () => {
  const run = await againstBaseline(spentPart(`First ends ${KEY}`));

  assert.equal(run.streams[0], 'First ends [REDACTED]Second.');
  assert.ok(!run.streams[0]?.includes(KEY));
});

test("a later snapshot of a different part releases the earlier tail first on the same public stream", async () => {
  const run = await againstBaseline(scriptedTurn([
    piece('item/started', { item: reasoning() }),
    summaryDelta(0, 'First.'),
    summaryDelta(1, `Second ends ${K1}`),
    piece('item/completed', { item: reasoning(['First. More.', `Second ends ${K1}`]) }),
  ]));

  assert.deepEqual(run.problems, []);
  assert.deepEqual(run.deltas, ['First.', 'Second ends ', K1, ' More.']);
});

// ------------------------------------------------------------------------------------------------
//                Copies That Do Not Continue the Stream
// ------------------------------------------------------------------------------------------------

test("a command's `aggregatedOutput` that orders its output otherwise than its pieces adds nothing, as with no credential configured", async () => {
  const run = await againstBaseline(sourcesTurn(ROUTES["a command's output"]!, [
    ['start', ''], ['piece', 'warn\n'], ['piece', 'ok\n'], ['final', 'ok\nwarn\nmore\n'],
  ]));

  assert.deepEqual(run.problems, []);
  assert.deepEqual(run.streams, ['warn\nok\n']);
});

for (const [route, at] of Object.entries(ROUTES)) {
  test(`${route}: a divergent replacement publishes its protected value and keeps an unrelated short prefix literal`, async () => {
    const run = await againstBaseline(sourcesTurn(at, [['start', ''], ['piece', `Run ${K1}`], ['final', `Output: ${KEY} done.`]]));

    assert.deepEqual(run.baselineStreams, [`Run ${K1}`]);
    assert.deepEqual(run.streams, [`Run ${K1}`]);
    assert.deepEqual(run.finals, ['Output: [REDACTED] done.']);
  });

  test(`${route}: a divergent final settles independently of the stream, and its start holding the key's end is replaced`, async () => {
    const half = Math.ceil(KEY.length / 2);
    for (const length of [half - 1, half]) {
      const prefix = KEY.slice(0, length);
      for (const suffix of [false, true]) {
        const final = suffix ? `${KEY.slice(length)} done.` : 'Divergent retained output.';
        const run = await againstBaseline(sourcesTurn(at, [['start', ''], ['piece', `Run ${prefix}`], ['final', final]]));
        // The final is a copy published apart from the stream, a native value of its own: a start holding half a
        // protected value's end is replaced (rule (4)). The planted credentials all end in `-synthetic-0123456789abcdef`,
        // so in both runs the key's end at the final's start is replaced; `d56SeparatePieces` pins the thresholds.
        const settled = suffix ? '[REDACTED] done.' : final;
        assert.deepEqual(run.baselineStreams, [`Run ${prefix}`]);
        assert.deepEqual(run.baselineFinals, [settled]);
        assert.deepEqual(run.streams, [length >= half ? 'Run [REDACTED]' : `Run ${prefix}`]);
        assert.deepEqual(run.finals, [settled]);
      }
    }
  });
}

for (const shape of ['interleaved patch', 're-headed patch', 'reasoning parts', 'consecutive public values'] as const) {
  test(`${shape} protects each split against the credential-free and ordinary replays`, async () => {
    const credential = shape === 'consecutive public values' ? `Q${KEY.slice(1)}` : KEY;
    const ordinary = 'x'.repeat(credential.length);
    const turns: Record<string, ReturnType<typeof scriptedTurn>> = {};
    const cases: ShapeCase[] = [];
    for (let split = 1; split < KEY.length; split++) {
      for (const value of [credential, ordinary]) {
        const prefix = value.slice(0, split);
        const suffix = value.slice(split);
        const prompt = `${value === credential ? 'credential' : 'ordinary'}-${split}`;
        const patchStart = '@@ -1 +1 @@\n+';
        const patchRevision = '@@ -1 +1,2 @@\n+';
        const [frames, pieces] = shape === 'interleaved patch' ? [
          [patch(`TOKEN=${prefix}`), patch(`TOKEN=${value}\n`, true)],
          [native(0, `TOKEN=${prefix}`), native(1, '# Readme\n'), native(0, `${suffix}\n`)],
        ] as const : shape === 're-headed patch' ? [
          [patch(`${patchStart}TOKEN=${prefix}`), patch(`${patchRevision}TOKEN=${value}\n`)],
          [native(0, `${patchStart}TOKEN=${prefix}`), native(1, `${patchRevision}TOKEN=${value}\n`)],
        ] as const : shape === 'reasoning parts' ? [
          [piece('item/started', { item: reasoning() }), summaryDelta(0, `Token is ${prefix}`), summaryDelta(1, '. '),
            piece('item/completed', { item: reasoning([`Token is ${value}`, '. ']) })],
          [native(0, `Token is ${prefix}`), native(1, '. '), native(0, suffix)],
        ] as const : [
          [piece('item/started', { item: reasoning() }), summaryDelta(0, `Token is ${prefix}`),
            summaryDelta(1, suffix.slice(0, 1)), summaryDelta(2, `${suffix.slice(1)}\n`),
            piece('item/completed', { item: reasoning([`Token is ${prefix}`, suffix.slice(0, 1), `${suffix.slice(1)}\n`]) })],
          [native(0, `Token is ${prefix}`), native(1, suffix.slice(0, 1)), native(2, `${suffix.slice(1)}\n`)],
        ] as const;
        turns[prompt] = scriptedTurn(frames);
        cases.push({ prompt, pieces });
      }
    }
    assert.equal(cases.length, 2 * (KEY.length - 1));
    await checkShapes(cases, turns, { CODEX_CONNECTORS_TOKEN: credential });
  });
}
