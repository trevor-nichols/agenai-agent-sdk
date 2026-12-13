// ------------------------------------------------------------------------------------------------
//                heldStreams.test.ts - A credential hold belongs to one native value, settled before the next (item 6, D56)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { OPENCODE_CREDENTIAL_PLACEHOLDER as PLACEHOLDER } from '../src/node/credentials.js';
import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_KEY as KEY, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';

const call = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_held_streams', id: 'call_held_streams' };

/** One shell call whose result carries `parts` as separate text values, as OpenCode's result `content` may. */
function shell(parts: readonly string[]): readonly OpenCodeRecordedEvent[] {
  return openCodeSyntheticTurn([
    { event: { type: 'session.tool.input.started', data: { ...call, name: 'shell' } } },
    { event: { type: 'session.tool.called', data: { ...call, input: { command: 'printenv TOKEN' }, executed: false } } },
    { event: { type: 'session.tool.success', data: { ...call, content: parts.map((text) => ({ type: 'text', text })),
      metadata: { status: 'completed', exit: 0 }, executed: false } } },
  ]);
}

async function commandOutput(parts: readonly string[]): Promise<string> {
  const harness = await createOpenCodeHarness({ events: [shell(parts)] });
  try {
    const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Show the token'));
    return events.flatMap((event) => (event.type === 'content.delta' && event.payload.streamKind === 'command_output' ? [event.payload.delta] : [])).join('');
  } finally {
    await harness.dispose();
  }
}

test('a result part ending in half a key settles its own hold: the next part\'s text never releases it', { timeout: 60_000 }, async () => {
  assert.equal(await commandOutput([`Token: ${KEY.slice(0, 20)}`, ' and more']), `Token: ${PLACEHOLDER} and more`);
});

test('a later part that completes a key whose beginning ended the part before is replaced whole: the beginning waits for it', { timeout: 60_000 }, async () => {
  assert.equal(await commandOutput([`Token: ${KEY.slice(0, 5)}`, `${KEY.slice(5)} done`]), `Token: ${PLACEHOLDER} done`);
});
