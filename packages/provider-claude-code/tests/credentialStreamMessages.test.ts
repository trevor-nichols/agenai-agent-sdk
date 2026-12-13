// ------------------------------------------------------------------------------------------------
//                credentialStreamMessages.test.ts - A key split across messages against the D56 oracle (checklist 6)
// ------------------------------------------------------------------------------------------------
// A reply cut at max_tokens and its continuation, in the same turn or the next, and a continuation cut again before the key
// ends (rule 4): neither side shows half the key (tests/credentialStreams.test.ts).

import assert from 'node:assert/strict';
import test from 'node:test';


import { expectedStream } from './support/credentialOracle.js';
import { continued, items, OPTIONS, splitCovered, turnEvents, twiceContinued, VALUES } from './support/credentialStreamBlocks.js';
import { openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { CREDENTIAL, ORDINARY, PLACEHOLDER } from './support/routes.js';

test('a key split across messages: a max_tokens cut and its continuation, in the same turn or the next, never shows half the key', { timeout: 600_000 }, async (t) => {
  for (const nextTurn of [false, true]) {
    for (let at = 1; at < CREDENTIAL.length; at += 1) {
      for (const [value, protectedRun] of [[CREDENTIAL, true], [ORDINARY, false]] as const) {
        const [cut, continuation] = [`Your ANTHROPIC_API_KEY is ${value.slice(0, at)}`, `${value.slice(at)} (from the environment).`];
        const { instance, directory } = await openTestInstance(t, [continued(cut, continuation, nextTurn)], OPTIONS);
        const { session } = await openTestSession(instance, directory);
        const events = [...(await runTestTurn(session as never, 'Go.', () => undefined, 'turn-1')).events,
          ...nextTurn ? (await runTestTurn(session as never, 'Continue.', () => undefined, 'turn-2')).events : []];
        await session.close({ reason: 'shutdown' });
        const found = items(events).slice(0, 2).map((entry) => entry.text);
        const label = `${protectedRun ? 'key' : 'twin'} ${nextTurn ? 'next turn' : 'same turn'} split at ${at}`;
        assert.deepEqual(found, protectedRun ? [cut, continuation].map((text) => expectedStream(VALUES, text, [{ start: 0, text }])) : [cut, continuation], label);
        if (protectedRun) splitCovered([found[0]?.replace('Your ANTHROPIC_API_KEY is ', 'Key: '), found[1]], at);
      }
    }
  }
});

test('a continuation that starts inside the key and is cut again before its end is replaced when it holds half the key or more (rule 4)', { timeout: 300_000 }, async (t) => {
  const half = Math.ceil(CREDENTIAL.length / 2);
  for (const length of [half - 1, half, CREDENTIAL.length - 2]) {
    for (const at of new Set([1, 2, CREDENTIAL.length - length - 1])) {
      for (const [value, protectedRun] of [[CREDENTIAL, true], [ORDINARY, false]] as const) {
        const texts = [`Your ANTHROPIC_API_KEY is ${value.slice(0, at)}`, value.slice(at, at + length), `${value.slice(at + length)} (from the environment).`];
        const found = items(await turnEvents(t, twiceContinued(texts[0]!, texts[1]!, texts[2]!))).slice(0, 3).map((entry) => entry.text);
        const label = `${protectedRun ? 'key' : 'twin'} cut at ${at} and ${at + length}`;
        assert.deepEqual(found, protectedRun ? texts.map((text) => expectedStream(VALUES, text, [{ start: 0, text }])) : texts, label);
        if (protectedRun) assert.equal(found[1] === PLACEHOLDER, length * 2 >= CREDENTIAL.length, `${label}: the middle is replaced exactly when it holds half the key`);
      }
    }
  }
});
