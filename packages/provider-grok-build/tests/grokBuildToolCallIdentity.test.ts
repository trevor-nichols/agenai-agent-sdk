// ------------------------------------------------------------------------------------------------
//                grokBuildToolCallIdentity.test.ts - Any tool call id ACP allows correlates natively and publishes safely
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { GrokBuildPeerMessage } from '@agen-ai/provider-grok-build/testing';

import { createGrokBuildAdapterHarness, grokBuildTurnCommand } from './support/grokBuildAdapterTestHarness.js';
import {
  approvedTools, assertCompletedWithoutCancel, assertCorrelated, CANCELLED, CHILD, digest, eventsOf, itemIdOf, KEY,
  lifecycleOf, LOGGED_IN, observe, OPTIONS, outcomeOf, sessionId, sessionUpdate, sha256, subjectOf, toolCall,
} from './support/grokBuildIdentityTurns.js';
import { done } from './support/grokBuildRequestTestSupport.js';

// ------------------------------------------------------------------------------------------------
//                Every id ACP allows, through tool calls, updates and permission requests
// ------------------------------------------------------------------------------------------------

const CASES: readonly Readonly<{ name: string; ids: readonly (readonly [id: string, published: 'kept' | 'digest'])[] }>[] = [
  { name: 'a newline, in the shape of Grok 2.0.15\'s logged-in route', ids: [[LOGGED_IN, 'digest'], ['call\n', 'digest']] },
  { name: 'other C0 and C1 control characters', ids: [
    ['call\u0000nul', 'digest'], ['call\ttab', 'digest'], ['call\rreturn', 'digest'], ['call\u001bescape', 'digest'],
    ['call\u007fdelete', 'digest'], ['call\u0085next-line', 'digest'], ['call\u009bcsi', 'digest'],
  ] },
  { name: 'surrounding whitespace, while inner spaces are kept', ids: [
    [' call-leading', 'digest'], ['call-trailing ', 'digest'], ['call-nbsp\u00a0', 'digest'], ['\u2028call', 'digest'],
    ['call inner space', 'kept'],
  ] },
  { name: 'non-ASCII text, which the protocol carries as it is', ids: [['call-é', 'kept'], ['call-工具', 'kept'], ['call-🛠️', 'kept']] },
  { name: 'the length bounds: empty, the former 256 limit, the protocol\'s 512 and far beyond', ids: [
    ['', 'digest'], ['a'.repeat(256), 'kept'], ['b'.repeat(257), 'kept'], ['c'.repeat(512), 'kept'],
    ['d'.repeat(513), 'digest'], ['e'.repeat(65_536), 'digest'],
  ] },
  { name: 'an already safe id beside an unsafe one', ids: [['call-1d5a83ef-25ba-48e0-ad69-1697337a9e8a-0', 'kept'], ['call-1d5a83ef\n0', 'digest']] },
];

for (const { name, ids } of CASES) {
  test(`a Grok tool call id with ${name} correlates its update and permission and publishes safely`, async (t) => {
    const observed = await observe(t, approvedTools(ids.map(([id]) => id)));
    for (const [id, published] of ids) assertCorrelated(observed, itemIdOf(id), published === 'kept' ? id : digest('tool', id));
    assert.equal(new Set(ids.map(([id]) => itemIdOf(id))).size, ids.length);
    assertCompletedWithoutCancel(observed, ids.length);
  });
}

test('a tool call id holding a credential and a newline publishes the private alias, never a digest of the credential', async (t) => {
  const id = `command-${KEY}\nrest`;
  const observed = await observe(t, approvedTools([id]), { credentials: { apiKey: KEY } });
  const started = eventsOf(observed.outputs).filter((event) => event.type === 'item.started');
  assert.equal(started.length, 1);
  assert.match(started[0]!.providerRefs?.itemId ?? '', /^grok-private-tool-[0-9a-f]{24}$/u);
  assert.ok(!JSON.stringify(observed.outputs).includes(KEY));
  assert.ok(!JSON.stringify(observed.outputs).includes(sha256(JSON.stringify(id))));
  assert.ok(!JSON.stringify(observed.outputs).includes(itemIdOf(id)));
  assertCompletedWithoutCancel(observed, 1);
});

test('a message id holding a credential and a newline publishes the private alias in its events and evidence', async (t) => {
  const messageId = `message-${KEY}\n1`;
  const observed = await observe(t, async (turn) => {
    turn.notify('session/update', sessionUpdate(sessionId, { sessionUpdate: 'agent_message_chunk', messageId, content: { type: 'text', text: 'Done.' } }));
  }, { credentials: { apiKey: KEY } });
  const items = observed.outputs.flatMap((output) => output.kind === 'event'
    && (output.event.type === 'item.started' || output.event.type === 'item.completed')
    ? [[output.event.type, output.event.payload.itemId, output.event.providerRefs?.itemId] as const] : []);
  const [[, itemId, reference] = []] = items;
  assert.match(reference ?? '', /^grok-private-tool-[0-9a-f]{24}$/u);
  assert.deepEqual(items, [['item.started', itemId, reference], ['item.completed', itemId, reference]]);
  const started = observed.outputs.find((output) => output.kind === 'event' && output.event.type === 'item.started');
  assert.equal(started?.kind === 'event' ? (started.evidence?.data as { messageId?: string }).messageId : undefined, reference);
  assert.ok(!JSON.stringify(observed.outputs).includes(KEY));
  assert.ok(!JSON.stringify(observed.outputs).includes(sha256(JSON.stringify(messageId))));
  assert.ok(!JSON.stringify(observed.outputs).includes(itemIdOf(messageId, 'text')));
  assertCompletedWithoutCancel(observed, 0);
});

// ------------------------------------------------------------------------------------------------
//                Grok's own resolution, subagents and cancellation name the native id
// ------------------------------------------------------------------------------------------------

for (const [name, id] of [['a newline id', LOGGED_IN], ['an empty id', ''], ['an id past 512 characters', 'f'.repeat(1_024)]] as const) {
  test(`interaction_resolved naming ${name} withdraws its open permission with Grok's cancel`, { timeout: 8_000 }, async (t) => {
    const opened = Promise.withResolvers<void>();
    let answer: Promise<GrokBuildPeerMessage> | undefined;
    const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: { async onPrompt(turn) {
      turn.notify('_x.ai/session_notification', sessionUpdate(sessionId, { sessionUpdate: 'pending_interaction', tool_call_id: id, kind: 'permission' }));
      turn.notify('session/update', sessionUpdate(sessionId, { sessionUpdate: 'tool_call', ...toolCall(id, 0), status: 'pending' }));
      answer = turn.request('session/request_permission', { sessionId, toolCall: toolCall(id, 0), options: OPTIONS }, { acknowledge: false });
      await opened.promise;
      turn.notify('_x.ai/session_notification', sessionUpdate(sessionId, { sessionUpdate: 'interaction_resolved', tool_call_id: id }));
      await answer;
      turn.notify('session/update', sessionUpdate(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed' }));
      return done(turn);
    } } });
    t.after(harness.cleanup);
    const events: AgentEvent[] = [];
    for await (const output of (await harness.createSession()).startTurn(grokBuildTurnCommand()).outputs) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (output.event.type === 'request.opened') opened.resolve();
    }
    const reference = digest('tool', id);
    assert.deepEqual((await answer)?.result, CANCELLED);
    assert.deepEqual(lifecycleOf(events, itemIdOf(id)),
      [`item.started:pending:${reference}`, 'request.opened', 'request.unavailable', `item.completed:completed:${reference}`]);
    assert.deepEqual(events.filter((event) => event.type === 'request.opened').map((event) => event.providerRefs?.itemId), [reference]);
    assert.equal(outcomeOf(events), 'completed');
  });
}

test('a message id with a newline publishes its reasoning and text items, and their evidence, by the digest', async (t) => {
  const messageId = 'message\n1';
  const observed = await observe(t, async (turn) => {
    for (const kind of ['agent_thought_chunk', 'agent_message_chunk']) {
      turn.notify('session/update', sessionUpdate(sessionId, { sessionUpdate: kind, messageId, content: { type: 'text', text: 'Done.' } }));
    }
  });
  const events = eventsOf(observed.outputs);
  for (const kind of ['reasoning', 'text']) {
    assert.deepEqual(lifecycleOf(events, itemIdOf(messageId, kind)),
      [`item.started:in_progress:${digest('tool', messageId)}`, `item.completed:completed:${digest('tool', messageId)}`]);
  }
  assert.deepEqual(observed.outputs.flatMap((output) => output.kind === 'event' && output.event.type === 'item.started'
    ? [(output.evidence?.data as { messageId?: string }).messageId] : []), [digest('tool', messageId), digest('tool', messageId)]);
  assertCompletedWithoutCancel(observed, 0);
});

// The requesting session is a subagent's, or the main session for a JSON-RPC id the protocol cannot carry. ACP's
// transport refuses C0 controls in a JSON-RPC id itself, so that id holds a C1 control.
for (const { name, session, id, rpc } of [
  { name: 'a subagent\'s request with a newline tool call id', session: CHILD, id: LOGGED_IN },
  { name: 'a subagent\'s request with a session id the protocol cannot carry', session: 'child-session\n1', id: 'call-child-1' },
  { name: 'a request whose JSON-RPC id the protocol cannot carry', session: sessionId, id: 'call-main-1', rpc: 'request-1\u0085' },
] as const) {
  test(`${name} opens on its own subject and its answer reaches Grok`, async (t) => {
    const rpcIds: unknown[] = [];
    const observed = await observe(t, async (turn, answers) => {
      const answer = await turn.request('session/request_permission', { sessionId, options: OPTIONS,
        toolCall: { ...toolCall(id, 0), _meta: { 'x.ai/requestingSessionId': session } } }, rpc === undefined ? undefined : { id: rpc });
      answers.push(answer.result);
      rpcIds.push(answer.id);
    });
    const conversationId = session === 'child-session\n1' ? digest('session', session) : session;
    const reference = id === LOGGED_IN ? digest('tool', id) : id;
    const events = eventsOf(observed.outputs);
    const opened = events.filter((event) => event.type === 'request.opened');
    assert.deepEqual(opened.map(({ providerRefs }) => [providerRefs?.conversationId, providerRefs?.itemId]), [[conversationId, reference]]);
    if (rpc !== undefined) {
      assert.deepEqual(opened.map(({ providerRefs }) => providerRefs?.requestId), [digest('request', `string:${rpc}`)]);
      assert.deepEqual(rpcIds, [rpc]);
    }
    assert.deepEqual(lifecycleOf(events, subjectOf(opened[0]!), 'conversationId'),
      [`item.started:pending:${conversationId}`, 'request.opened', `item.completed:completed:${conversationId}`]);
    assertCompletedWithoutCancel(observed, 1);
  });
}

test('interrupting a turn on a newline id\'s permission answers Grok\'s cancel and cancels that tool', { timeout: 8_000 }, async (t) => {
  const opened = Promise.withResolvers<void>();
  const canceled = Promise.withResolvers<void>();
  let answer: Promise<GrokBuildPeerMessage> | undefined;
  const harness = createGrokBuildAdapterHarness('scripted', [], [], { script: {
    onCancel() { canceled.resolve(); },
    async onPrompt(turn) {
      turn.notify('session/update', sessionUpdate(sessionId, { sessionUpdate: 'tool_call', ...toolCall(LOGGED_IN, 0), status: 'pending' }));
      answer = turn.request('session/request_permission', { sessionId, toolCall: toolCall(LOGGED_IN, 0), options: OPTIONS });
      await canceled.promise;
      return { ...done(turn), stopReason: 'cancelled' };
    },
  } });
  t.after(async () => { canceled.resolve(); await harness.cleanup(); });
  const command = grokBuildTurnCommand();
  const events: AgentEvent[] = [];
  const reading = (async () => {
    for await (const output of (await harness.startTurn(command)).outputs) {
      if (output.kind !== 'event') continue;
      events.push(output.event);
      if (output.event.type === 'request.opened') opened.resolve();
    }
  })();
  await Promise.race([opened.promise, reading]);
  assert.deepEqual(await harness.interruptTurn({ turnId: command.turnId, reason: 'user_requested' }), { status: 'canceled' });
  await reading;
  const reference = digest('tool', LOGGED_IN);
  assert.deepEqual((await answer)?.result, CANCELLED);
  assert.deepEqual(harness.peer.received.filter(({ method }) => method === 'session/cancel').map(({ params }) => params),
    [{ sessionId, _meta: { cancelTrigger: 'ctrl_c' } }]);
  assert.deepEqual(lifecycleOf(events, itemIdOf(LOGGED_IN)),
    [`item.started:pending:${reference}`, 'request.opened', 'request.unavailable', `item.completed:canceled:${reference}`]);
  assert.equal(outcomeOf(events), 'canceled');
});
