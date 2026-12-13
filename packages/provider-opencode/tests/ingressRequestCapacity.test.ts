// ------------------------------------------------------------------------------------------------
//                ingressRequestCapacity.test.ts - Native approvals survive ingress pressure
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeHarness, ofType, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

test('more than 4,096 pending approvals produce no provider reply before native retirement', { timeout: 60_000 }, async () => {
  const sessionID = OPENCODE_TEST_SESSION;
  const asks = Array.from({ length: 4_098 }, (_, index) => `per_ingress_${index}`);
  const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn([
    ...asks.map((id) => ({ event: { type: 'permission.asked', data: { id, sessionID, action: 'shell', resources: ['ls'], save: [] } } })),
    // OpenCode holds every approval a while, so any reply the provider sent on its own reaches it before it retires them.
    { pauseMs: 1_000 } as never,
    // Keep the first approval active until every waiting approval retires in OpenCode.
    ...asks.toReversed().map((requestID) => ({ event: { type: 'permission.replied', data: { requestID, sessionID, reply: 'once' } } })),
  ])] });
  try {
    const events = await runOpenCodeTurn(await harness.createSession(), openCodeTurn('Work'));
    assert.deepEqual(ofType(events, 'turn.completed').map((event) => event.payload.outcome), ['completed']);
    assert.deepEqual(ofType(events, 'request.opened').map((event) => [event.providerRefs?.requestId, event.payload.request.requestKind]),
      [['per_ingress_0', 'approval']]);
    const replies = harness.requests().filter((entry) => /\/permission\/[^/]+\/reply$/u.test(entry.path ?? ''));
    assert.equal(replies.length, 0, `provider wrote ${replies.length} replies without an application answer`);
  } finally {
    await harness.dispose();
  }
});
