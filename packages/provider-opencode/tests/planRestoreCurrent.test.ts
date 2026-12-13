// ------------------------------------------------------------------------------------------------
//                planRestoreCurrent.test.ts - After a plan turn a session goes back to OpenCode's default as it is then (items 6, 7)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import { createOpenCodeHarness, type OpenCodeHarness, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, runOpenCodeTurn } from './support/harness.js';

const writes = (harness: OpenCodeHarness) => harness.requests()
  .filter((entry) => entry.kind === 'request' && entry.method === 'POST' && /\/(agent|prompt)$/u.test(String(entry.path)))
  .map((entry) => [String(entry.path).replace(`/api/session/${OPENCODE_TEST_SESSION}/`, ''), entry.body?.agent ?? null]);

test('a plan turn started while the read after the turn before is still pending puts back OpenCode\'s default as it is when the '
  + 'turn ends, `review`, not the `build` read before the change', { timeout: 30_000 }, async () => {
  const harness = await createOpenCodeHarness({
    events: [[...openCodeSyntheticTurn([], 'msg_restore_default'), ...openCodeSyntheticTurn([], 'msg_restore_plan')]],
    extraAgents: [{ id: 'review', name: 'Review', mode: 'primary' }],
    // The opening's reads, then OpenCode's default changes to `review`; the agent list read after the first turn is held.
    configChange: { fromRead: 2, documents: [{ type: 'document', info: { default_agent: 'review' } }] },
    catalogReads: { '/api/agent': [{}, { delayMs: 600_000 }] },
  } as never, { options: { limits: { requestTimeoutMs: 10_000, serverStartTimeoutMs: 10_000 } } });
  try {
    const session = await harness.createSession();
    await runOpenCodeTurn(session, openCodeTurn('Look around', '1'));
    await runOpenCodeTurn(session, openCodeTurn('Plan it', '2', 'plan'));
    assert.deepEqual(writes(harness), [['prompt', null], ['agent', 'plan'], ['prompt', null], ['agent', 'review']]);
  } finally {
    await harness.dispose();
  }
});
