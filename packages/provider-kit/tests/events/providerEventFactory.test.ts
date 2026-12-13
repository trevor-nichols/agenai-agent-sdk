// ------------------------------------------------------------------------------------------------
//                providerEventFactory.test.ts - Canonical event correlation and native observations
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { AGENT_PROTOCOL_VERSION, parseAgentSessionId, parseAgentTurnId } from '@agen-ai/agent-protocol';
import { createProviderRuntimeEvent } from '../../src/index.js';

test('event construction uses canonical correlation and keeps native evidence out of the event', () => {
  const sessionId = parseAgentSessionId('session:example');
  const turnId = parseAgentTurnId('turn:default');
  const occurredAt = '2026-11-01T00:00:00Z';
  const payload = { itemId: 'item:1', streamKind: 'assistant_text', delta: 'hello' };
  const observed = createProviderRuntimeEvent({
    context: { sessionId, turnId },
    occurredAt,
    event: { type: 'content.delta', turnId: 'turn:explicit', payload },
    source: { method: 'delta', payload: { native: 'message' } },
  });
  assert.deepEqual(observed.event, {
    protocolVersion: AGENT_PROTOCOL_VERSION,
    sessionId,
    turnId: 'turn:explicit',
    occurredAt,
    type: 'content.delta',
    payload,
  });
  assert.equal(observed.evidence?.category, 'provider_event');
  assert.equal(observed.evidence?.source, 'delta');
  assert.deepEqual(observed.evidence?.data, { native: 'message' });
  const ordinary = createProviderRuntimeEvent({ context: { sessionId, turnId }, occurredAt, event: { type: 'content.delta', payload } });
  assert.equal(ordinary.event.turnId, turnId);
  assert.equal(ordinary.evidence, undefined);
});
