// ------------------------------------------------------------------------------------------------
//                closeBufferedChild.test.ts - Buffered child output after the parent's native terminal
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentEvent } from '@agen-ai/agent-protocol';

import { ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, until } from './support/harness.js';
import { createIngressHarness } from './support/ingressHarness.js';
import { createTransport } from './support/transport.js';

test('close flushes child frames from the same read after the root execution ended', async () => {
  const child = 'ses_closed_buffered_child';
  const part = { sessionID: child, assistantMessageID: 'msg_closed_buffered_text', ordinal: 0 };
  const secret = 'opencode-close-buffered-child-secret';
  const ordinary = 'abcdefghijkl';
  const transport = createTransport({ after(event) {
    if (event.type !== 'session.execution.succeeded') return [];
    return [...ordinary, secret.slice(0, 18), secret.slice(18)].map((delta) => ({ type: 'session.text.delta', data: { ...part, delta } }));
  } });
  const harness = await createIngressHarness({ events: [openCodeSyntheticTurn([
    { event: { type: 'session.created', data: { sessionID: child, parentID: OPENCODE_TEST_SESSION, title: 'Keep counting' } } },
    { event: { type: 'session.execution.started', data: { sessionID: child } } },
    { event: { type: 'session.text.started', data: part } },
  ])] }, { limits: { maximumItems: 6 }, native: true, options: { fetch: transport.fetch, extraSecretValues: [secret] } });
  try {
    const session = await harness.createSession();
    const outputs = session.startTurn(openCodeTurn('Delegate')).outputs[Symbol.asyncIterator]();
    const events: AgentEvent[] = [];
    try {
      for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
        if (next.value.kind !== 'event') continue;
        events.push(next.value.event);
        if (next.value.event.type === 'item.started') break;
      }
      assert.deepEqual(ofType(events, 'item.started').map((event) => event.providerRefs?.conversationId), [child]);
      await until(() => transport.events.some((event) => event.type === 'session.execution.succeeded'), 'the read with root terminal and child frames');
      await session.close({ reason: 'shutdown' });
      for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
        if (next.value.kind === 'event') events.push(next.value.event);
      }
      const text = ofType(events, 'content.delta').map((event) => event.payload.delta).join('');
      assert.equal(text, ordinary + '[REDACTED]');
      assert.deepEqual(ofType(events, 'item.completed').map((event) => [event.providerRefs?.conversationId, event.payload.status]),
        [[child, 'failed']]);
      assert.deepEqual(ofType(events, 'turn.completed').map((event) => event.payload.outcome), ['completed']);
    } finally {
      await outputs.return?.();
    }
  } finally {
    await harness.dispose();
  }
});
