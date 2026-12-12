// ------------------------------------------------------------------------------------------------
//                toolResultResend.test.ts - A resent tool result: the same text is a replay, other text publishes (checklist 4)
// ------------------------------------------------------------------------------------------------
// Review 6 A's shape, under the parent's ruling: a result resent with the same ID and the same text is dropped with a diagnostic;
// one with different text is published apart, as its own native value.

import assert from 'node:assert/strict';
import test from 'node:test';
import { launched, result, run } from './support/planPeer.js';
import { openRealPeer, PEER_SESSION, peerUuid } from './support/realPeer.js';

test('an exact tool result retransmission is deduplicated and changed text is published', { timeout: 15_000 }, async (t) => {
  const toolId = 'toolu_replayed_result';
  const assistant = {
    type: 'assistant', session_id: PEER_SESSION, parent_tool_use_id: null, uuid: peerUuid(35000),
    message: { id: 'msg_replayed_result', type: 'message', role: 'assistant', model: 'claude-test',
      content: [{ type: 'tool_use', id: toolId, name: 'Bash', input: { command: 'printf test' } }],
    },
  };
  const output = (text: string) => ({
    type: 'user', session_id: PEER_SESSION, parent_tool_use_id: null, uuid: peerUuid(35001),
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolId, is_error: false, content: text }] },
  });
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitUser: 'prompt-1' }, { write: assistant },
    { write: output('stdout: first') }, { write: output('stdout: first') }, { write: output('stdout: changed') },
    { write: { ...output('stdout: first'), uuid: peerUuid(35002) } },
    { write: result('prompt-1', 1) },
  ] }, {}, true);
  const session = await peer.session();
  const events = await run(session, 'replay-result', 'default');
  const text = events.filter((event) => event.type === 'content.delta')
    .map((event) => (event.payload as { delta?: string }).delta).join('');
  assert.equal(text.match(/stdout: first/g)?.length, 2);
  assert.equal(text.match(/stdout: changed/g)?.length, 1);
});

test('an assistant frame replayed with the same native identity publishes its text once', { timeout: 15_000 }, async (t) => {
  const frame = { type: 'assistant', session_id: PEER_SESSION, parent_tool_use_id: null, uuid: peerUuid(35100),
    message: { id: 'msg_replayed_text', type: 'message', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'said once' }] } };
  const peer = await openRealPeer(t, { responses: { initialize: [launched('default')] }, steps: [
    { awaitUser: 'prompt-1' }, { write: frame }, { write: frame },
    { write: { ...frame, message: { ...frame.message, content: [{ type: 'text', text: 'said once and extended' }] } } }, { write: result('prompt-1', 1) },
  ] }, {}, true);
  const events = await run(await peer.session(), 'turn-replayed-frame', 'default');
  const messages = events.filter((event) => event.type === 'item.completed' && (event.payload as { itemKind?: string }).itemKind === 'assistant_message');
  assert.equal(messages.length, 2);
  const pieces = events.filter((event) => event.type === 'content.delta').map((event) => event.payload.delta);
  assert.deepEqual(pieces, ['said once', ' and extended']);
});
