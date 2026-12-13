// ------------------------------------------------------------------------------------------------
//                credentialDifferentialSources.test.ts - A key split across a stream's pieces and its item's copies is published once, through the stream's one hold - Dependencies: credentialSources
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { KEY, K1, K2, K3, ROUTES, againstBaseline, sourcesTurn, type Source } from './support/credentialSources.js';

const INTERLEAVINGS: Readonly<Record<string, readonly Source[]>> = {
  'a piece, a running copy beyond it, a piece the copy overlaps, then a final copy beyond every piece': [
    ['start', ''], ['piece', `Run ${K1}`], ['running', `Run ${K1}${K2}`], ['piece', `${K2}${K3}`], ['final', `Run ${KEY} done.`],
  ],
  'a piece, a late start beyond it, a piece the start overlaps, then a final copy beyond every piece': [
    ['piece', `Run ${K1}`], ['start', `Run ${K1}${K2}${K3} d`], ['piece', `${K2}${K3} done`], ['final', `Run ${KEY} done.`],
  ],
  'a start Codex seeded, a piece after its text, a running copy beyond them, a piece the copy overlaps, then a final copy': [
    ['start', `Run ${K1}`], ['piece', K2], ['running', `Run ${K1}${K2}${K3}`], ['piece', `${K3} done`], ['final', `Run ${KEY} done.`],
  ],
  'pieces ending with a key prefix, then a final copy completing the key': [
    ['start', ''], ['piece', `Run ${K1}`], ['piece', K2], ['final', `Run ${KEY} done.`],
  ],
  'a final copy no piece preceded': [['start', ''], ['final', `Run ${KEY} done.`]],
  'a start Codex seeded, then pieces after its text, and the turn ending with the item open': [
    ['start', `Run ${K1}`], ['piece', K2], ['piece', `${K3} done.`],
  ],
};

for (const [route, at] of Object.entries(ROUTES)) {
  for (const [name, sources] of Object.entries(INTERLEAVINGS)) {
    test(`${route}, ${name}: the key is replaced once and no text is published twice, as with no credential configured`, async () => {
      const run = await againstBaseline(sourcesTurn(at, sources));

      assert.deepEqual(run.problems, []);
      assert.deepEqual(run.streams, ['Run [REDACTED] done.']);
    });
  }
}
