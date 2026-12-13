// ------------------------------------------------------------------------------------------------
//                closeOverlaps.test.ts - Work close overtakes sends nothing; close restores across a reopen within one deadline (item 7, reviews 25 A and 35 A)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import test from 'node:test';

import type { AgentCleanupOutcome } from '@agen-ai/agent-runtime';
import { createOpenCodeAttachHarness } from './support/attachHarness.js';
import { collectOpenCodeTurn, createOpenCodeHarness, openCodeSelectedConfiguration, openCodeSyntheticTurn, openCodeTurn, OPENCODE_TEST_SESSION,
  until } from './support/harness.js';
import { CHILD, direct, fetchGate, invoke, launches, LIMITS, outcome, RECORDED, selection, SERVERS, SESSION_PATH, writes } from './support/lifecycleScene.js';

const TERRA = openCodeSelectedConfiguration([{ key: 'model', optionId: 'openai/gpt-6.1-terra' }]);
const models = (entries: readonly Readonly<Record<string, any>>[]) => entries.map((entry) => entry.body.model.id);
const SUBAGENT = (after: readonly never[] = []) => [[
  ...openCodeSyntheticTurn([
    { event: { type: 'session.created', data: { sessionID: CHILD, parentID: OPENCODE_TEST_SESSION, title: 'Background survey' } } },
    { event: { type: 'session.execution.started', data: { sessionID: CHILD } } },
    ...after,
  ], 'msg_before_close'),
]];

for (const [kind, create] of SERVERS) {
  test(`close asked from a subagent stop's pre-send callback, on a ${kind} server, abandons the stop as closed`, { timeout: 15_000 }, async () => {
    const stopped = { event: { type: 'session.execution.interrupted', data: { sessionID: CHILD } }, gate: 'interrupt' } as never;
    const harness = await direct(kind, { ...RECORDED, events: SUBAGENT([stopped]) } as never, { limits: LIMITS });
    try {
      const session = await harness.resumeSession();
      assert.ok(session.collaboration.kind === 'supported');
      const { collaboration } = session;
      let stopping: Promise<unknown> | undefined;
      let closing: Promise<AgentCleanupOutcome | void> | undefined;
      try {
        for await (const output of session.startTurn(openCodeTurn('Delegate', 'delegate')).outputs) {
          if (output.kind !== 'event' || output.event.type !== 'collaboration.updated' || stopping || output.event.payload.node.status !== 'running') continue;
          stopping = Promise.resolve(collaboration.controlCollaboration({ control: { action: 'stop', reason: 'user_requested',
            collaborationId: output.event.payload.node.collaborationId }, onProviderExecutionStarted() {
            closing = Promise.resolve(session.close({ reason: 'idle' }));
            closing.catch(() => undefined);
          } })).catch((error: Error) => error);
        }
      } catch (error) {
        if (!closing) throw error;
      }
      assert.ok(stopping, 'the subagent ran');
      const stop = await stopping as { reasonCode?: string };
      await closing;
      assert.equal(stop.reasonCode, 'opencode_provider_session_closed');
      if (kind === 'spawned') assert.deepEqual(writes(harness, new RegExp(`${CHILD}/interrupt$`, 'u')), [], 'the owned server ends its child itself');
    } finally {
      await harness.dispose();
    }
  });

  test(`a revert, keep or undo whose read close overtakes, on a ${kind} server, sends nothing`, { timeout: 30_000 }, async () => {
    for (const operation of ['revert-last-turn', 'keep-revert', 'undo-revert']) {
      const watched = operation === 'revert-last-turn' ? `${SESSION_PATH}/message` : SESSION_PATH;
      const gate = fetchGate((pathname, method) => pathname === watched && method === 'GET', { answerFirst: true });
      const sessions = { [OPENCODE_TEST_SESSION]: { ...RECORDED.sessions[OPENCODE_TEST_SESSION],
        ...(operation === 'revert-last-turn' ? {} : { revert: { messageID: 'msg_revertible' } }) } };
      const harness = await create({ ...RECORDED, sessions, messages: { [OPENCODE_TEST_SESSION]: [{ id: 'msg_revertible', type: 'user' }] } } as never,
        { options: { limits: LIMITS, fetch: gate.fetch } });
      try {
        const session = await harness.resumeSession();
        gate.arm();
        const pending = invoke(session, operation).catch((error: Error) => error);
        await gate.entered;
        const closing = session.close({ reason: 'idle' });
        gate.release();
        const result = await pending;
        await closing;
        assert.ok(result instanceof Error || result.status !== 'completed', operation);
        assert.deepEqual(writes(harness, /\/revert(?:\/stage|\/commit)?$/u), [], operation);
      } finally {
        gate.release();
        await harness.dispose();
      }
    }
  });

  test(`close that overtakes a selection's catalog read, on a ${kind} server, reports the selection not applied`, { timeout: 15_000 }, async () => {
    const gate = fetchGate((pathname) => pathname === '/api/agent', { answerFirst: true });
    const harness = await create(RECORDED as never, { options: { limits: LIMITS, fetch: gate.fetch } });
    try {
      const session = await harness.resumeSession();
      gate.arm();
      const pending = selection(session, 'agent', 'triage');
      await gate.entered;
      const closing = session.close({ reason: 'idle' });
      gate.release();
      const result = await pending;
      await closing;
      assert.deepEqual({ status: result.status, code: result.error?.code, writes: writes(harness, /\/agent$/u) },
        { status: 'failed', code: 'opencode_provider_session_closed', writes: [] });
    } finally {
      gate.release();
      await harness.dispose();
    }
  });

  test(`a selection's write answered after close began, on a ${kind} server, is settled: close puts back what it applied`, { timeout: 15_000 }, async () => {
    const gate = fetchGate((pathname, method) => pathname === `${SESSION_PATH}/agent` && method === 'POST', { answerFirst: true });
    const harness = await create(RECORDED as never, { options: { limits: LIMITS, fetch: gate.fetch } });
    try {
      const session = await harness.resumeSession();
      gate.arm();
      const pending = selection(session, 'agent', 'triage');
      await gate.entered;
      const closing = session.close({ reason: 'idle' });
      gate.release();
      assert.equal((await pending).status, 'completed');
      await closing;
      assert.deepEqual(writes(harness, /\/agent$/u).map((entry) => entry.body.agent), ['triage', 'build']);
    } finally {
      gate.release();
      await harness.dispose();
    }
  });

  test(`a turn's model write answered after close began, on a ${kind} server, sends no prompt and close puts the model back`, { timeout: 15_000 }, async () => {
    const diagnostics: string[] = [];
    const gate = fetchGate((pathname, method) => pathname === `${SESSION_PATH}/model` && method === 'POST', { answerFirst: true });
    const harness = await create(RECORDED as never, { options: { limits: LIMITS, fetch: gate.fetch, onDiagnostic: (item) => diagnostics.push(item.reasonCode) } });
    try {
      const session = await harness.resumeSession(TERRA);
      gate.arm();
      const turn = collectOpenCodeTurn(session, openCodeTurn('Held', 'held')).catch((error: Error) => error);
      await gate.entered;
      const closing = session.close({ reason: 'idle' });
      gate.release();
      await Promise.all([closing, turn]);
      assert.deepEqual({ prompts: writes(harness, /\/prompt$/u).length, models: models(writes(harness, /\/model$/u)),
        notRestored: diagnostics.includes('opencode_settings_not_restored') }, { prompts: 0, models: ['gpt-6.1-terra', 'gpt-6.1-sol'], notRestored: false });
    } finally {
      gate.release();
      await harness.dispose();
    }
  });

  test(`close asked from an unsent compaction's callback, on a ${kind} server, sends no compaction and still restores`, { timeout: 15_000 }, async () => {
    const diagnostics: string[] = [];
    const harness = await direct(kind, RECORDED as never, { limits: LIMITS, onDiagnostic: (item) => diagnostics.push(item.reasonCode) });
    try {
      const session = await harness.resumeSession(TERRA);
      assert.equal(outcome(await collectOpenCodeTurn(session, openCodeTurn('Initial'))), 'completed');
      let closing: Promise<AgentCleanupOutcome | void> | undefined;
      const result = await invoke(session, 'compact-session', () => {
        closing = Promise.resolve(session.close({ reason: 'idle' }));
        closing.catch(() => undefined);
      }).catch((error: Error) => error);
      await closing;
      assert.ok(result instanceof Error || result.status !== 'completed');
      assert.deepEqual({ compactions: writes(harness, /\/compact$/u).length, models: models(writes(harness, /\/model$/u)),
        notRestored: diagnostics.includes('opencode_settings_not_restored') }, { compactions: 0, models: ['gpt-6.1-terra', 'gpt-6.1-sol'], notRestored: false });
    } finally {
      await harness.dispose();
    }
  });

  test(`aborting an unsent compaction, on a ${kind} server, leaves the server and a detached subagent running`, { timeout: 15_000 }, async () => {
    const ended = { event: { type: 'session.execution.succeeded', data: { sessionID: CHILD } } } as never;
    const events = [[...SUBAGENT()[0]!, ...openCodeSyntheticTurn([ended], 'msg_after_compact')]];
    const harness = await direct(kind, { ...RECORDED, events } as never, { limits: LIMITS });
    try {
      const session = await harness.resumeSession();
      assert.equal(outcome(await collectOpenCodeTurn(session, openCodeTurn('Start the child', 'first'))), 'completed');
      const controller = new AbortController();
      const result = await invoke(session, 'compact-session', () => controller.abort(), controller.signal).catch((error: Error) => error);
      assert.ok(result instanceof Error || result.status !== 'completed');
      assert.deepEqual({ compactions: writes(harness, /\/compact$/u).length, interrupts: writes(harness, /\/interrupt$/u).length }, { compactions: 0, interrupts: 0 });
      assert.equal(outcome(await collectOpenCodeTurn(session, openCodeTurn('Observe child', 'second'))), 'completed');
      assert.equal(launches(harness), 1, 'the next turn ran on the same server');
    } finally {
      await harness.dispose();
    }
  });
}

test('close joins an attached server\'s reconnection a turn began, stops the turn, and restores through the replacement', { timeout: 20_000 }, async () => {
  const diagnostics: string[] = [];
  const gate = fetchGate((pathname) => pathname === '/api/info');
  const harness = await createOpenCodeAttachHarness(RECORDED as never, { options: { limits: LIMITS, fetch: gate.fetch,
    onDiagnostic: (item) => diagnostics.push(item.reasonCode) } });
  try {
    const session = await harness.resumeSession(TERRA);
    assert.equal(outcome(await collectOpenCodeTurn(session, openCodeTurn('Initial'))), 'completed');
    await harness.server().stop();
    await until(() => diagnostics.includes('opencode_event_stream_failed'), 'the old event stream failed');
    await harness.restartServer();
    gate.arm();
    const turn = collectOpenCodeTurn(session, openCodeTurn('Restart', 'restart')).catch((error: Error) => error);
    await gate.entered;
    const closing = session.close({ reason: 'idle' });
    gate.release();
    await Promise.all([closing, turn]);
    assert.deepEqual(models(writes(harness, /\/model$/u)), ['gpt-6.1-terra', 'gpt-6.1-sol']);
    assert.ok(!diagnostics.includes('opencode_settings_not_restored'));
  } finally {
    gate.release();
    await harness.dispose();
  }
});

test('the scripted OpenCode exits once idle only as its first launch: the replacement a selection starts stays', { timeout: 15_000 }, async () => {
  const diagnostics: string[] = [];
  const harness = await createOpenCodeHarness({ ...RECORDED, exitWhenIdleMs: 65 } as never, { options: { limits: LIMITS,
    onDiagnostic: (item) => diagnostics.push(item.reasonCode) } });
  try {
    const session = await harness.resumeSession();
    assert.equal(outcome(await collectOpenCodeTurn(session, openCodeTurn('Initial'))), 'completed');
    await until(() => diagnostics.includes('opencode_process_exited'), 'the first server exited');
    assert.equal((await selection(session, 'agent', 'triage')).status, 'completed');
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal((await selection(session, 'agent', 'build')).status, 'completed');
    assert.deepEqual({ launches: launches(harness), exits: diagnostics.filter((code) => code === 'opencode_process_exited').length }, { launches: 2, exits: 1 });
  } finally {
    await harness.dispose();
  }
});

test('a spawned replacement that never reaches its session, its handshake stalled, has close report the setting not restored within its '
  + 'one deadline of two start timeouts, the reopen and put-back together', { timeout: 15_000 }, async () => {
  const diagnostics: string[] = [];
  const serverStartTimeoutMs = 700;
  let [stalled, replacements] = [false, 0];
  const entered = Promise.withResolvers<void>();
  const harness = await createOpenCodeHarness({ ...RECORDED, exitWhenIdleMs: 65 } as never, { options: {
    limits: { serverStartTimeoutMs, requestTimeoutMs: 2500 }, onDiagnostic: (item) => diagnostics.push(item.reasonCode),
    async fetch(url, init) {
      if (!stalled || new URL(String(url)).pathname !== '/api/info') return globalThis.fetch(url, init);
      replacements += 1;
      entered.resolve();
      await new Promise<void>((resolve) => (init?.signal?.aborted ? resolve() : init?.signal?.addEventListener('abort', () => resolve(), { once: true })));
      throw init?.signal?.reason;
    } } });
  try {
    const session = await harness.resumeSession(TERRA);
    assert.equal(outcome(await collectOpenCodeTurn(session, openCodeTurn('Initial'))), 'completed');
    await until(() => diagnostics.includes('opencode_process_exited'), 'the first server exited');
    stalled = true;
    const turn = collectOpenCodeTurn(session, openCodeTurn('Restart', 'restart')).catch((error: Error) => error);
    await entered.promise;
    const requested = performance.now();
    // Returning at its deadline, the replacement still starting, close's cleanup is owed (Codex's review 39 A).
    await Promise.resolve(session.close({ reason: 'idle' })).catch(() => undefined);
    const took = Math.round(performance.now() - requested);
    await turn;
    await until(() => diagnostics.includes('opencode_settings_not_restored'), 'the restore reported not restored');
    assert.ok(took < 2 * serverStartTimeoutMs + 300, `close took ${took} ms with a ${serverStartTimeoutMs} ms start timeout`);
    assert.ok(replacements >= 1);
  } finally {
    await harness.dispose();
  }
});
