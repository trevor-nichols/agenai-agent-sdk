// ------------------------------------------------------------------------------------------------
//                additivePromptStopReasons.test.ts - Compatibility for additive ACP prompt results
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAcpTestHarness, withTestDeadline } from './harness.js';

for (const scenario of ['additive', 'strict', 'invalid-envelope'] as const) {
  test(`ACP prompt stop reason validation handles the ${scenario} case`, async (t) => {
    const observations: unknown[][] = [];
    const harness = createAcpTestHarness(scenario === 'strict' ? {} : {
      additivePromptStopReasons: { onAccepted: (...data) => { observations.push(data); } },
    });
    t.after(() => harness.client.dispose());
    const prompt = { sessionId: 'native-session', prompt: [{ type: 'text', text: 'Hello' }] };
    const result = { stopReason: 'future_private_reason', ...(scenario === 'invalid-envelope' ? { _meta: false } : {}) };
    const pending = harness.client.request('session/prompt', prompt);
    const wire = await harness.nextOutbound();
    harness.send({ jsonrpc: '2.0', id: wire.id, result });
    if (scenario !== 'additive') {
      await assert.rejects(pending, { reasonCode: 'acp_method_payload_invalid' });
      assert.equal((await withTestDeadline(harness.client.closed, 500)).kind, 'fatal');
      assert.deepEqual(observations, []);
      return;
    }
    assert.deepEqual(await pending, result);
    assert.deepEqual(observations, [[]]);
    const next = harness.client.request('session/prompt', prompt);
    const nextWire = await harness.nextOutbound();
    harness.send({ jsonrpc: '2.0', id: nextWire.id, result: { stopReason: 'end_turn' } });
    assert.deepEqual(await next, { stopReason: 'end_turn' });
    assert.deepEqual(observations, [[]]);
  });
}
