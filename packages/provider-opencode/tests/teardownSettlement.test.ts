// ------------------------------------------------------------------------------------------------
//                teardownSettlement.test.ts - An attached session closes only once OpenCode settled it (R3, D47)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { OpenCodeRecordedEvent } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { openCodeResumableSession, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION, until } from './support/harness.js';

const sessionID = OPENCODE_TEST_SESSION;
const asked = (id: string): OpenCodeRecordedEvent => ({ event: { type: 'permission.asked', data: { id, sessionID, action: 'shell', resources: ['ls'], save: [] } } });
const calls = (requests: readonly Readonly<Record<string, any>>[], pattern: RegExp) =>
  requests.filter((entry) => entry.kind === 'request' && entry.method === 'POST' && pattern.test(entry.path)).map((entry) => entry.body?.decision ?? 'interrupt');

// The turn's own refusal and teardown's each count as one reply; close tries each again until OpenCode takes it (item 7).
for (const { label, failures, rejects, interrupts } of [
  { label: 'the reject, sent twice', failures: { replyFailures: { per_close_pending: 2 } }, rejects: 3, interrupts: 1 },
  { label: 'the interrupt', failures: { interruptFailures: 1 }, rejects: 1, interrupts: 2 },
  { label: 'the reject and the interrupt', failures: { replyFailures: { per_close_pending: 1 }, interruptFailures: 1 }, rejects: 2, interrupts: 2 },
]) {
  test(`a close OpenCode does not take ${label} from at first tries it again, and resolves once the session settled`, async () => {
    const harness = await createOpenCodeAttachHarness({ events: [[...openCodeSyntheticTurn([asked('per_close_pending'),
      { gate: 'permission:per_close_pending', event: { type: 'permission.replied', data: { requestID: 'per_close_pending', sessionID } } }]).slice(0, -1),
    { gate: 'interrupt', event: { type: 'session.execution.interrupted', data: { sessionID } } }]],
    ...failures });
    try {
      const session = await harness.createSession();
      const outputs = session.startTurn(openCodeTurn('Ask')).outputs[Symbol.asyncIterator]();
      for (let next = await outputs.next(); !next.done; next = await outputs.next()) {
        if (next.value.kind === 'event' && next.value.event.type === 'request.opened') break;
      }
      await session.close({ reason: 'shutdown' });
      assert.equal(calls(harness.requests(), /\/permission\/per_close_pending\/reply$/u).length, rejects, 'the last reject was taken');
      assert.equal(calls(harness.requests(), /\/interrupt$/u).length, interrupts);
      void outputs.return?.();
    } finally {
      await harness.dispose();
    }
  });
}

test('a request OpenCode already held when the provider attached gets its native reject at close', async () => {
  const harness = await createOpenCodeAttachHarness({ events: ['native-turn'], sessions: openCodeResumableSession(),
    pendingRequests: [{ kind: 'permission', id: 'per_before_attach', sessionID }] });
  try {
    const session = await harness.resumeSession();
    await session.close({ reason: 'shutdown' });
    await until(() => calls(harness.requests(), /\/permission\/per_before_attach\/reply$/u).length > 0, 'the reject');
    assert.deepEqual(calls(harness.requests(), /\/permission\/per_before_attach\/reply$/u), ['reject']);
  } finally {
    await harness.dispose();
  }
});
