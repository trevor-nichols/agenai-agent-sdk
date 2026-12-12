// ------------------------------------------------------------------------------------------------
//                credentialStreams.test.ts - The provider's public streams against the D56 oracle (checklist 6)
// ------------------------------------------------------------------------------------------------
// Through the real provider: a content block whose key arrives split across stream deltas at every split,
// with each kind of final copy (none, equal, extending, ending inside the value, completing, diverging)
// and cut by a crash; a key split across a command's stdout and stderr; two blocks, each its own item and
// public stream; and a key split across messages (a reply cut at max_tokens and its continuation, in the
// same turn or the next). The block's text and summary, the command's output and every item's text are
// compared with the oracle computed from the full native text, and across a split neither side shows half
// the key: the first value's end or the second value's start is replaced. Each case has an ordinary twin.
// The longer splits run in credentialStreamSplits, credentialStreamOutputs and credentialStreamMessages, so the runner parallelises them.

import assert from 'node:assert/strict';
import test from 'node:test';


import { expectedStream } from './support/credentialOracle.js';
import { block, items, retried, settled, turnEvents, VALUES } from './support/credentialStreamBlocks.js';
import { approve, openTestInstance, openTestSession, runTestTurn } from './support/harness.js';
import { editedRecording } from './support/recordings.js';
import { CREDENTIAL, ORDINARY } from './support/routes.js';

test('a diverged run past half the key stays text when the key begins again right after it: stream chunks are never judged as whole values', { timeout: 30_000 }, async (t) => {
  const { instance, directory } = await openTestInstance(t, [block([`Key: ${CREDENTIAL.slice(0, 25)}${CREDENTIAL.slice(0, 4)}`, ' end'], undefined)],
    { credentials: { apiKey: CREDENTIAL } });
  const { session } = await openTestSession(instance, directory);
  const { events } = await runTestTurn(session as never, 'Go.', approve('allow-once'), 'turn-1');
  await session.close({ reason: 'shutdown' });
  assert.equal(items(events)[0]?.text, `Key: ${CREDENTIAL.slice(0, 25)}${CREDENTIAL.slice(0, 4)} end`);
});

test('a final copy holding the key elsewhere proves nothing about the stream: `Use the keys` stays, and the copy is its own value', { timeout: 30_000 }, async (t) => {
  const [found] = items(await turnEvents(t, block(['Use the keys'], `Use the key ${CREDENTIAL} now`)));
  assert.deepEqual(found, { text: 'Use the keys', summary: 'Use the key [REDACTED] now' });
});

test('a diverging final value ending in half the key or more is replaced there, as one native value', { timeout: 30_000 }, async (t) => {
  const [found] = items(await turnEvents(t, block(['Draft.'], `Revised: ${CREDENTIAL.slice(0, 21)}`)));
  assert.equal(found?.summary, 'Revised: [REDACTED]');
});

test('a diverging final value beginning with the key\'s suffix of half or more is replaced at its start, as its own native value', { timeout: 30_000 }, async (t) => {
  const [found] = items(await turnEvents(t, block(['Draft.'], `${CREDENTIAL.slice(1)} revised.`)));
  assert.equal(found?.summary, '[REDACTED] revised.');
});

test('a command result beginning with all but the key\'s first character is replaced at its start: the result is its own native value', { timeout: 60_000 }, async (t) => {
  const events = await turnEvents(t, editedRecording('native-turn', (recorded) => {
    Object.assign(recorded[23]!.message.tool_use_result, { stdout: `${CREDENTIAL.slice(1)} and more`, stderr: '' });
  }));
  const output = events.filter((event) => event.type === 'content.delta' && (event.payload as { streamKind: string }).streamKind === 'command_output')
    .map((event) => (event.payload as { delta: string }).delta).join('');
  assert.ok(!output.includes(CREDENTIAL.slice(1, 17)) && output.includes('[REDACTED] and more'), output);
});

test('a diverging final value too long for a summary, ending in half the key, is replaced at its end on its sibling item', { timeout: 30_000 }, async (t) => {
  const events = await turnEvents(t, block(['Draft.'], `${'x'.repeat(2_100)} ${CREDENTIAL.slice(0, 21)}`));
  const sibling = events.filter((event) => event.type === 'content.delta' && (event.payload as { itemId: string }).itemId.endsWith(':final'))
    .map((event) => (event.payload as { delta: string }).delta).join('');
  assert.equal(sibling, `${'x'.repeat(2_100)} [REDACTED]`);
});

test('a retry is a new request: the attempt stays its own open item, and the retried reply never releases or repeats its text', { timeout: 300_000 }, async (t) => {
  for (let at = 1; at <= CREDENTIAL.length; at += 1) {
    for (const [value, protectedRun] of [[CREDENTIAL, true], [ORDINARY, false]] as const) {
      const [partial, reply] = [`Here is the key: ${value.slice(0, at)}`, `Here is the key: ${value.slice(0, at)}… regenerated.`];
      const [attempt, again] = settled(await turnEvents(t, retried(partial, reply)));
      const label = `${protectedRun ? 'key' : 'twin'} attempt cut at ${at}`;
      const shown = (text: string) => protectedRun ? expectedStream(VALUES, text, [{ start: 0, text }]) : text;
      assert.deepEqual([attempt?.text, again?.text], [shown(partial), shown(reply)], label);
      // Claude never reported the attempt's block: the turn settles it, after the retried reply completed on Claude's own frame.
      assert.equal(again?.status, 'completed', label);
      assert.notEqual(attempt?.status, 'completed', label);
      assert.ok(attempt!.at! > again!.at!, `${label}: the attempt stays open across the retry`);
    }
  }
});

test('a retry whose new attempt fails too: both attempts stay open until the turn fails, each settled from its own text', { timeout: 300_000 }, async (t) => {
  for (let at = 1; at <= CREDENTIAL.length; at += 1) {
    const [partial, reply] = [`Here is the key: ${CREDENTIAL.slice(0, at)}`, `Here is the key: ${CREDENTIAL.slice(at)}`];
    const events = await turnEvents(t, retried(partial, reply, { fails: true }));
    const items = settled(events);
    assert.deepEqual(items.map((entry) => entry.text), [partial, reply].map((text) => expectedStream(VALUES, text, [{ start: 0, text }])), `cut at ${at}`);
    assert.deepEqual(items.map((entry) => entry.status), ['failed', 'failed'], `cut at ${at}`);
    assert.equal((events.findLast((event) => event.type === 'turn.completed')?.payload as { outcome?: string } | undefined)?.outcome, 'failed');
  }
});

test('a retry in the middle of an item: the block Claude finished completes, the open one stays open, and nothing is published twice', { timeout: 300_000 }, async (t) => {
  for (let at = 1; at <= CREDENTIAL.length; at += 1) {
    const [done, partial, reply] = ['First, the setup.', `Here is the key: ${CREDENTIAL.slice(0, at)}`, 'First, the setup. Then the rest.'];
    const [first, open, again] = settled(await turnEvents(t, retried(partial, reply, { done })));
    assert.deepEqual([first?.text, open?.text, again?.text], [done, expectedStream(VALUES, partial, [{ start: 0, text: partial }]), reply], `cut at ${at}`);
    assert.deepEqual([first?.status, again?.status], ['completed', 'completed'], `cut at ${at}`);
    assert.notEqual(open?.status, 'completed', `cut at ${at}`);
    assert.ok(open!.at! > again!.at!, `cut at ${at}: the open block stays open across the retry`);
  }
});
