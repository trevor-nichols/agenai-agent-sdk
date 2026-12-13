// ------------------------------------------------------------------------------------------------
//                nativeIdVerbatim.test.ts - OpenCode's ids pass verbatim, whatever declared secret they hold (item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';
import type { AgentProviderSession } from '@agen-ai/agent-runtime';

import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, OPENCODE_TEST_SESSION_ID, openCodeResumableSession,
  openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, type OpenCodeHarness } from './support/harness.js';

/** Ten characters of OpenCode's own session id, declared secret by the application; OpenCode's message ids carry it too. */
const SECRET = OPENCODE_TEST_SESSION.slice(4, 14);
const turn = (ordinal: number) => openCodeSyntheticTurn([], `msg_${SECRET}${ordinal}`);
const options = { options: { extraSecretValues: [SECRET] } };

const context = (harness: OpenCodeHarness) => ({ sessionId: OPENCODE_TEST_SESSION_ID, workingDirectory: harness.workspace,
  configuration: openCodeSelectedConfiguration() });
const conversations = (events: readonly AgentEvent[]) => new Set(events.map((event) => event.providerRefs?.conversationId));

async function resume(harness: OpenCodeHarness, binding: AgentProviderSession['binding']): Promise<AgentProviderSession> {
  const { resumption } = harness.instance.adapter;
  if (resumption.kind !== 'supported') throw new Error('unreachable');
  return resumption.resumeSession({ ...context(harness), binding });
}

test('a declared secret inside OpenCode\'s session and message ids: they are published verbatim, each turn completes, and the session resumes by '
  + 'its binding in this instance and in a new one', { timeout: 60_000 }, async () => {
  let binding: AgentProviderSession['binding'] | undefined;
  const first = await createOpenCodeHarness({ events: [[...turn(1), ...turn(2)]], persistReplay: true } as never, options);
  try {
    const session = await first.instance.adapter.createSession({ ...context(first), onBindingCreated: (created) => { binding = created; } });
    const one = await collectOpenCodeTurn(session, openCodeTurn('Work', '1'));
    assert.equal(one.events.at(-1)?.type, 'turn.completed');
    assert.deepEqual(binding, { conversationId: OPENCODE_TEST_SESSION });
    assert.deepEqual([...conversations(one.events)], [OPENCODE_TEST_SESSION], 'every event names OpenCode\'s session as OpenCode wrote it');
    assert.equal(one.events.at(-1)?.providerRefs?.historyAnchor, `msg_${SECRET}1`, 'and its message');
    assert.ok(one.events.every((event) => event.type !== 'runtime.warning'), 'an identifier that only contains a secret is never withheld');
    await session.close({ reason: 'idle' });

    const resumed = await resume(first, binding);
    const two = await collectOpenCodeTurn(resumed, openCodeTurn('Continue', '2'));
    assert.equal(two.events.at(-1)?.type, 'turn.completed');
    assert.equal(first.requests().filter((entry) => entry.kind === 'request' && entry.method === 'POST' && entry.path === '/api/session').length, 1,
      'resuming opens OpenCode\'s own session, never a new one');
    await resumed.close({ reason: 'idle' });
  } finally {
    await first.dispose();
  }

  // A new process holds nothing but the binding the application kept.
  const second = await createOpenCodeHarness({ events: [turn(3)], sessions: openCodeResumableSession() }, options);
  try {
    const resumed = await resume(second, binding!);
    const three = await collectOpenCodeTurn(resumed, openCodeTurn('Again', '3'));
    assert.equal(three.events.at(-1)?.type, 'turn.completed');
  } finally {
    await second.dispose();
  }
});

test('an optional identifier that is, as a whole, a declared secret is left out with the content-free refusal warning, and the turn completes',
  { timeout: 30_000 }, async () => {
    const callId = 'call_whole_secret_0001';
    const call = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_whole_secret', id: callId };
    const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
      { event: { type: 'session.tool.input.started', data: { ...call, name: 'read' } } },
      { event: { type: 'session.tool.called', data: { ...call, input: { filePath: 'notes.txt' }, executed: true } } },
      { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: 'notes' }], metadata: {}, executed: true } } },
    ])] }, { options: { extraSecretValues: [callId] } });
    try {
      const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Read'));
      assert.equal(events.at(-1)?.type, 'turn.completed');
      const tool = events.filter((event) => (event.type === 'item.started' || event.type === 'item.completed') && event.payload.itemKind === 'dynamic_tool_call');
      assert.deepEqual(tool.map((event) => [event.type, event.providerRefs?.itemId, event.providerRefs?.conversationId]),
        [['item.started', undefined, OPENCODE_TEST_SESSION], ['item.completed', undefined, OPENCODE_TEST_SESSION]]);
      const withheld = events.filter((event) => event.type === 'runtime.warning' && event.payload.code === 'opencode_identifier_withheld');
      assert.ok(withheld.length > 0);
      assert.ok(withheld.every((event) => event.type === 'runtime.warning' && event.payload.context?.operation === 'itemId'
        && !JSON.stringify(event).includes(callId)));
      assert.ok(events.every((event) => !JSON.stringify(event).includes(callId)));
    } finally {
      await harness.dispose();
    }
  });
