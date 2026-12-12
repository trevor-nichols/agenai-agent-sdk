import assert from 'node:assert/strict';
import test from 'node:test';
import type { AgentProviderOutput } from '@agen-ai/agent-runtime';
import { collectRemaining, createSessionPeer, type SessionPeer } from './fixtures/session-peer.js';

import { collect, events, open, turnInput } from './fixtures/session-runtime.js';

const REFUSAL = {
  status: 'rejected',
  requestState: 'unavailable',
  error: {
    category: 'invalid_request', code: 'acp_request_not_pending',
    message: 'The ACP request callback is no longer available.', recovery: { kind: 'none' },
  },
};

const holdRequest = (kind: 'approval' | 'form', peer: SessionPeer) => {
  if (kind === 'approval') {
    peer.batch([
      peer.update({ sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'Tool', status: 'in_progress' }),
      peer.permission('held', 'tool'),
    ]);
    return;
  }
  peer.send({ jsonrpc: '2.0', id: 'held', method: 'elicitation/create', params: {
    mode: 'form', message: 'Choose.', sessionId: peer.sessionId,
    requestedSchema: { type: 'object', properties: { value: { type: 'boolean' } }, required: ['value'] },
  } });
};

// Runtime v6 keeps a request pending through an interruption until the turn's own events settle it, so a caller can
// still answer it after ACP confirmed the cancellation and before the reader drains the turn.
for (const kind of ['approval', 'form'] as const) {
  test(`${kind}: an answer after a confirmed interruption is refused and the session takes the next turn`, { timeout: 5_000 }, async (t) => {
    let prompts = 0;
    const peer = createSessionPeer({ onPrompt(current) {
      prompts += 1;
      if (prompts === 1) { holdRequest(kind, current); return; }
      current.send(current.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'NEW' } }));
      current.complete();
    } });
    const { registry, session } = await open(peer);
    t.after(async () => { await registry.dispose(); peer.dispose(); });
    const execution = session.startTurn(turnInput());
    const iterator = execution.outputs[Symbol.asyncIterator]();
    const seen: AgentProviderOutput[] = [];
    for (;;) {
      const next = await iterator.next();
      if (next.done) assert.fail('the turn ended before its request');
      seen.push(next.value);
      if (next.value.kind === 'event' && next.value.event.type === 'turn.state_changed'
        && next.value.event.payload.state === 'waiting_for_request') break;
    }
    const opened = events(seen).find((event) => event.type === 'request.opened');
    assert.ok(opened?.type === 'request.opened');
    const { request } = opened.payload;
    assert.ok(session.interruption.kind === 'supported');
    assert.equal((await session.interruption.interruptTurn({ turnId: turnInput().turnId, reason: 'user_requested' })).status, 'canceled');
    await new Promise<void>((resolve) => setImmediate(resolve));
    const resolution = kind === 'approval'
      ? { requestKind: 'approval' as const, requestId: request.requestId, disposition: 'canceled' as const }
      : { requestKind: 'elicitation' as const, requestId: request.requestId, disposition: 'canceled' as const };
    assert.deepEqual(await execution.resolveRequest({ resolution }), REFUSAL);
    assert.equal(events(await collectRemaining(iterator)).filter((event) => event.type === 'turn.completed').length, 1);
    const following = events(await collect(session.startTurn(turnInput('turn:2')).outputs));
    assert.equal(following.filter((event) => event.type === 'content.delta').map((event) => event.payload.delta).join(''), 'NEW');
    assert.equal(peer.frames.filter((frame) => frame.id === 'held' && frame.method === undefined).length, 1, 'one native cancelled reply');
  });
}
