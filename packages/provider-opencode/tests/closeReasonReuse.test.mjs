// ------------------------------------------------------------------------------------------------
//                closeReasonReuse.test.mjs - A caller aborted with a close reason another session's close issued leaves on its own and keeps its one report, unless its signal is one the runtime builds (item 7, runtime version 6, review 48 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { parseAgentOperationId, parseAgentOperationInvocationId } from '@agen-ai/agent-protocol';
import { isAgentRuntimeSessionCloseReason } from '@agen-ai/agent-runtime';

import { readOpenCodeRecording } from '../src/testing/index.js';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { OPENCODE_TEST_SESSION, openCodeTurn, until } from './support/harness.js';
import { direct, fetchGate, RECORDED, SESSION_PATH } from './support/lifecycleScene.js';

const LATE = 'opencode_write_settled_unawaited';
const LIMITS = { serverStartTimeoutMs: 2800, requestTimeoutMs: 1700, closeTimeoutMs: 5000, disposeTimeoutMs: 6000 };
const TURN = readOpenCodeRecording('native-turn');
const DELIVERED = TURN.findIndex(({ event }) => event.type === 'session.inbox.delivered');
const INTERRUPTED = { ...readOpenCodeRecording('nested-subagents-interrupt')
  .find(({ event }) => event.type === 'session.execution.interrupted' && event.data.sessionID === OPENCODE_TEST_SESSION), gate: 'interrupt' };
const MESSAGES = { messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_turn_one', type: 'user' }] } };
const settled = (work) => Promise.resolve(work).then((value) => value?.status ?? 'resolved', (error) => error?.name);
const revert = (session, signal) => session.operations.invokeOperation({ signal, onOutput: () => undefined, observationTurnId: 'observe-revert',
  invocation: { invocationId: parseAgentOperationInvocationId('revert-reuse'), operationId: parseAgentOperationId('revert-last-turn'),
    expectedRevision: 1, values: [] } });

/** Each call, the scene it needs, the write held once OpenCode answered it, and how its caller starts it. */
const CALLS = {
  selection: {
    scene: RECORDED, path: `${SESSION_PATH}/agent`, operation: 'session.switchAgent',
    start: (session, signal) => session.configuration.applyConfigurationSelection({ signal,
      selection: { key: 'agent', expectedCatalogRevision: 1, expectedFieldRevision: 1, value: { fieldKind: 'single_select', optionId: 'triage' } } }),
  },
  interrupt: {
    scene: { ...RECORDED, events: [[...TURN.slice(1, DELIVERED + 1), INTERRUPTED]], interruptSettleMs: 900 },
    path: `${SESSION_PATH}/interrupt`, operation: 'session.interrupt',
    async start(session, signal, harness) {
      const command = openCodeTurn('Observe');
      const reader = session.startTurn(command).outputs[Symbol.asyncIterator]();
      assert.equal((await reader.next()).done, false);
      await until(() => harness.requests().some(({ kind }) => kind === 'delivered'), 'the prompt delivered');
      return session.interruption.interruptTurn({ turnId: command.turnId, reason: 'user_requested', signal });
    },
  },
  // The registry builds an operation's signal, and gives it another session's reason as an ordinary abort (version 6).
  revert: { scene: { ...RECORDED, ...MESSAGES }, path: '/revert/stage', operation: 'session.revert.stage', start: revert },
};

// The reason session A's close gave its stopped revert, as the application received it.
async function closeReason() {
  const gate = fetchGate((path, method) => method === 'POST' && path.endsWith('/revert/stage'), { answerFirst: true });
  const harness = await createOpenCodeAttachHarness({ ...RECORDED, ...MESSAGES }, { options: { limits: LIMITS, fetch: gate.fetch } });
  try {
    const session = await harness.resumeSession();
    gate.arm();
    const stopped = Promise.resolve(revert(session)).then(() => undefined, (error) => error);
    await gate.entered;
    const closing = session.close({ reason: 'other' });
    const reason = await stopped;
    gate.release();
    await closing;
    assert.equal(isAgentRuntimeSessionCloseReason(reason), true, 'session A\'s close reason');
    return reason;
  } finally {
    gate.release();
    await harness.dispose();
  }
}

const ROWS = [['registry', 'selection'], ['registry', 'interrupt'], ['registry', 'revert'], ['raw', 'selection'], ['raw', 'interrupt']];
for (const [route, call] of ROWS) {
  test(`${route} attached: a ${call} caller aborted with another session's close reason leaves on its own: one report`, { timeout: 25_000 }, async () => {
    const reason = await closeReason();
    const { scene, path, operation, start } = CALLS[call];
    const late = [];
    const gate = fetchGate((pathname, method) => method === 'POST' && pathname.endsWith(path), { answerFirst: true });
    const options = { limits: LIMITS, fetch: gate.fetch, onDiagnostic(row) { if (row.reasonCode === LATE) late.push(row.operation); } };
    const harness = route === 'raw' ? await direct('attached', scene, options) : await createOpenCodeAttachHarness(scene, { options });
    try {
      const session = await harness.resumeSession();
      const caller = new AbortController();
      gate.arm();
      const left = settled(start(session, caller.signal, harness));
      await gate.entered;
      caller.abort(reason);
      await Promise.race([left, delay(1000)]);
      gate.release();
      await until(() => late.includes(operation), `the ${call} caller's report`);
      await delay(500);
      assert.deepEqual(late, [operation]);
    } finally {
      gate.release();
      await harness.dispose();
    }
  });
}
