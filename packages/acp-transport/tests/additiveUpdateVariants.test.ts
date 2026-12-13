// ------------------------------------------------------------------------------------------------
//                additiveUpdateVariants.test.ts - Nested ACP updates and strict default validation
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createAcpTestHarness, withTestDeadline } from './harness.js';

for (const scenario of ['additive', 'strict', 'invalid-known-field'] as const) {
  test(`ACP nested update validation handles the ${scenario} case`, async (t) => {
    const diagnoses: unknown[][] = [];
    const handled: unknown[] = [];
    const harness = createAcpTestHarness({
      ...(scenario === 'strict' ? {} : { additiveSessionUpdateVariants: { onAccepted: (...args) => { diagnoses.push(args); } } }),
      notificationHandlers: { 'session/update': ({ params }) => { handled.push(params); } },
    });
    t.after(() => harness.client.dispose());
    const params = { sessionId: 'native-session', update: { sessionUpdate: 'tool_call', toolCallId: 'call-1',
      title: scenario === 'invalid-known-field' ? 55 : 'Valid title', kind: 'future_tool' } };
    harness.send({ jsonrpc: '2.0', method: 'session/update', params });
    if (scenario === 'additive') {
      assert.deepEqual(handled, [params]);
      assert.deepEqual(diagnoses, [[]]);
    } else {
      assert.deepEqual(handled, []);
      assert.deepEqual(diagnoses, []);
      const closed = await withTestDeadline(harness.client.closed, 500);
      assert.equal(closed.kind, 'fatal');
      assert.deepEqual(closed.error && 'reasonCode' in closed.error && closed.error.reasonCode, 'acp_method_payload_invalid');
    }
  });
}
