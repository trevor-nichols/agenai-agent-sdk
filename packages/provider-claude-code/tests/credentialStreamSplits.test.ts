// ------------------------------------------------------------------------------------------------
//                credentialStreamSplits.test.ts - A content block at every split against the D56 oracle (checklist 6)
// ------------------------------------------------------------------------------------------------
// A content block whose key arrives split across stream deltas at every split, with each kind of final copy (none, equal,
// extending, ending inside the value, completing, diverging) and cut by a crash (tests/credentialStreams.test.ts).

import assert from 'node:assert/strict';
import test from 'node:test';


import { expectedStream } from './support/credentialOracle.js';
import { block, expectedBlock, items, turnEvents, VALUES } from './support/credentialStreamBlocks.js';
import { CREDENTIAL, ORDINARY } from './support/routes.js';

test('a content block at every split, with every final copy and a crash: its text and summary are what the oracle computes', { timeout: 600_000 }, async (t) => {
  const text = (value: string) => `Key: ${value} and done.`;
  const [from, to] = [5, 5 + CREDENTIAL.length];
  for (let at = from; at <= to; at += 1) {
    for (const [value, protectedRun] of [[CREDENTIAL, true], [ORDINARY, false]] as const) {
      const full = text(value);
      const arrangements: [readonly string[], string | undefined, boolean][] = [
        [[full.slice(0, at), full.slice(at)], full, false],
        [[full.slice(0, at), full.slice(at)], undefined, false],
        [[full.slice(0, at)], undefined, true],
        [[full.slice(0, at)], full, false],
        [[full.slice(0, at)], full.slice(0, to), false],
        [[full.slice(0, at)], full.slice(0, Math.min(to - 1, at + 4)), false],
        [[full.slice(0, at)], `Revised: ${value.slice(0, at - from)}`, false],
      ];
      for (const [deltas, frame, crash] of arrangements) {
        const [found] = items(await turnEvents(t, block(deltas, frame, crash)));
        const expected = crash ? { text: expectedStream(VALUES, deltas.join(''), [{ start: 0, text: deltas.join('') }]), summary: undefined } : expectedBlock(deltas, frame);
        const label = `${protectedRun ? 'key' : 'twin'} split at ${at}: ${JSON.stringify([deltas, frame, crash])}`;
        assert.equal(found?.text, protectedRun ? expected.text : expectedStream([], expected.text), label);
        assert.equal(found?.summary, protectedRun ? expected.summary : frame !== undefined && !frame.startsWith(deltas.join('')) && !deltas.join('').startsWith(frame) ? frame : undefined, label);
      }
    }
  }
});
